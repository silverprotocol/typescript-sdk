/**
 * Rule-by-rule tests for `@silverprotocol/pi`. The natives have the shapes the
 * Pi 1.11.0 `Agent` emits, written by hand so that provider quirks its fake
 * provider cannot produce are covered too. recorded.test.ts replays real runs.
 */
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { AgEvent, INVALID_REQUEST_TEXT, REQUEST_FAILED, RESULT_UNKNOWN, TOOL_FAILED, UnsupportedOptionError, reduce } from "@silverprotocol/core";
import { PI_HOST_ASK, PI_HOST_ASK_END, PI_HOST_CANCELLED, PI_HOST_COMPLETE, PI_HOST_STARTED, PI_HOST_DENIED, PI_HOST_ERROR, PI_HOST_INPUT_REPORT, createPiNormalizer } from "./index.js";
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
/** For the tests of what a notice holds when the app asks for the original. */
const ORIGINAL: PiNormalizerOptions = { carryOriginal: true };
/** The notices of a run, as unit, reason and name. */
const notices = (r: { of: (type: string) => Ev[] }) => r.of("ext.silverprotocol.unparsed").map((e) => [e["unit"], e["reason"], e["name"]]);
const LATE_END = ["event", "unplaced", "tool_execution_end"];
const LATE_MESSAGE = ["part", "unplaced", "toolResult"];
/** For the tests of values that stay out by default. */
const ALL: PiNormalizerOptions = { carryErrorText: true, carryCost: true, carrySessionSettings: true, carryDiagnostics: true };
/** One model reply that streamed nothing but its start. */
const reply = (m: Obj): Obj[] => [start(), end(m), turnEnd(m)];
const textReply = (t = "ok"): Obj[] => [start(), upd("text_start", 0, [text("")]), upd("text_delta", 0, [text(t)], { delta: t }), upd("text_end", 0, [text(t)], { content: t }), end(msg([text(t)])), turnEnd(msg([text(t)]))];
const toolEnd = (id: string, more: Obj = {}, result: Obj = {}): Obj => ({ type: "tool_execution_end", toolCallId: id, toolName: "t", isError: false, durationMs: 4, result: { content: [text("r")], details: {}, ...result }, ...more });
const toolMsg = (id: string, more: Obj = {}): Obj => end({ role: "toolResult", toolCallId: id, toolName: "t", content: [text("r")], details: {}, isError: false, timestamp: 2, ...more });
const callReply = (...calls: Obj[]): Obj[] => { const m = msg(calls, { stopReason: "toolUse" }); return [start(), end(m)]; };
const CALL_END = turnEnd(msg([call("c1")], { stopReason: "toolUse" }));

/** Normalizes one list of natives, and checks what must hold for every one. */
/** The reports of the app that could not be read. */
const badReports = (r: { out: Ev[] }) => r.out.flatMap((e) => (e.type === "error" && e["code"] === "malformed_host_report" ? [/__\w+__/.exec(e["message"] as string)![0]] : []));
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
  // A call without its arguments is one whose reply was cut off.
  const whole = new Set(out.flatMap((e) => (e.type === "tool.args.assembled" ? [e["toolCallId"]] : [])));
  const cut = new Set(out.flatMap((e) => (e.type === "turn.error" || e.type === "turn.abort" || (e.type === "turn.done" && e["outcome"].type === "error") ? [e["turnId"]] : [])));
  for (const e of out) if (e.type === "message.metadata" && /error|aborted/.test(e["metadata"].stopReason)) cut.add(e["messageId"]);
  for (const e of out) if (e.type === "tool.start" && !whole.has(e["toolCallId"]) && !withdrawn.has(e["messageId"])) expect(cut.has(e["turnId"]) || cut.has(e["messageId"]), `${e["toolCallId"]} has no arguments`).toBe(true);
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
    const firsts = [{ type: "agent_start" }, { type: "turn_start" }, start(), upd("text_start", 0, [text("")]), turnEnd(msg([])), CLOSE];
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
    const pending = { type: PI_HOST_ASK, ask: { askId: "old", kind: "approval", duringRun: true } };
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

  describe("a reasoning item of OpenAI", () => {
    const api = { api: "openai-responses", provider: "openai" };
    const item = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "one" }, { type: "summary_text", text: "two" }], content: [], encrypted_content: "ENC" };
    const words = "one\n\ntwo";
    const streamed = (signature: string) => {
      const c = [thinking(words, { thinkingSignature: signature })];
      return [...OPEN, start(api), upd("thinking_start", 0, [thinking("")], {}, api), upd("thinking_delta", 0, [thinking("one")], { delta: "one" }, api), upd("thinking_end", 0, c, { content: words }, api)];
    };
    const whole = (signature: string) => [...streamed(signature), end(msg([thinking(words, { thinkingSignature: signature })], api)), CLOSE];

    it("goes out in its parts, each once", () => {
      for (const more of [{}, { status: "completed" }, { status: null, content: null }]) {
        const signature = JSON.stringify({ ...item, ...more });
        for (const natives of [whole(signature), [...OPEN, start(api), end(msg([thinking(words, { thinkingSignature: signature })], api)), CLOSE]]) {
          const r = run(natives);
          expect(blocks(r)[0]).toEqual({ type: "reasoning", text: words, opaque: { kind: "encrypted", value: "ENC", provider: "openai" }, itemId: "rs_1" });
          expect(JSON.stringify(r.out).match(/ENC/g)).toHaveLength(1);
          expect(JSON.stringify(r.out).match(/two/g)).toHaveLength(1);
        }
      }
    });
    it("has its sealed part and its id also if the reply breaks off after the thinking", () => {
      expect(run(streamed(JSON.stringify(item))).of("reasoning.opaque")).toMatchObject([{ value: "ENC", itemId: "rs_1" }]);
    });
    it("goes out whole if its parts don't say all of it", () => {
      const others = [{ encrypted_content: null }, { encrypted_content: "" }, { content: [{ type: "reasoning_text", text: "raw" }] }, { status: "incomplete" }, { new_member: 1 }, { id: "" }, { id: 5 }, { type: "other" }, { summary: "one" }, { summary: [{ type: "summary_text", text: "else" }] }, { summary: [...item.summary.slice(0, 1), { type: "new_part", text: "two" }] }, { summary: [item.summary[0], { ...item.summary[1], more: 1 }] }];
      for (const more of others) {
        const signature = JSON.stringify({ ...item, ...more });
        const block = blocks(run(whole(signature)))[0]!;
        expect(block, signature).toMatchObject({ text: words, providerMetadata: { thinkingSignature: signature } });
        expect(block).not.toHaveProperty("itemId");
        expect((block["opaque"] as Obj | undefined)?.["value"]).toBe("encrypted_content" in more ? (more.encrypted_content ?? undefined) : "ENC");
      }
    });
    it("stays whole if its sealed part came after the thinking had ended", () => {
      const late = JSON.stringify(item);
      const r = run([...streamed(JSON.stringify({ ...item, encrypted_content: undefined })), end(msg([thinking(words, { thinkingSignature: late })], api)), CLOSE]);
      expect(blocks(r)[0]).toEqual({ type: "reasoning", text: words, opaque: { kind: "encrypted", value: "ENC", provider: "openai" }, providerMetadata: { thinkingSignature: late } });
    });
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
    expect(notices(r)).toEqual([LATE_END]);
  });

  it("names the results of calls that share an id when no message tells them apart", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
    for (const last of [[CLOSE], [{ type: PI_HOST_ERROR, message: "x" }], []]) {
      const r = run([...OPEN, ...callReply(call("c"), call("c")), begin, begin, { type: "tool_execution_update", toolCallId: "c", toolName: "t", args: {}, partialResult: {} }, toolEnd("c"), CALL_END, ...last]);
      expect(r.of("tool.done")).toHaveLength(0);
      expect(notices(r)).toEqual([["event", "unplaced", "tool_execution_update"], LATE_END]);
    }
  });

  it("names the results of calls that share an id when the run is cancelled before their messages come", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c", toolName: "t", args: {} };
    const batch = [...OPEN, ...callReply(call("c"), call("c")), begin, begin, toolEnd("c")];
    const fail = report("aborted", { stopReason: "aborted" });
    for (const natives of [batch, [...batch, CLOSE], [...batch, ...whole(fail), turnEnd(fail), CLOSE]]) {
      const r = run(natives, {}, true);
      expect(r.turns.map((t) => t.outcome?.type)).toEqual(["aborted"]);
      expect(r.of("tool.done")).toHaveLength(0);
      expect(notices(r)).toEqual([LATE_END]);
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

  it("maps images, and carries a broken one and a part of a new kind whole", () => {
    const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { content: [{ type: "image", data: "AA==", mimeType: "image/png" }, { type: "new", v: 1 }, { type: "image", data: 1, mimeType: "image/png" }, { type: "image", data: "AA==" }, text("s", { textSignature: "S" })] }), CALL_END, CLOSE]);
    expect(blocks(r)[1]!["content"]).toMatchObject([{ type: "image", source: { type: "base64", mediaType: "image/png", data: "AA==" } }, { type: "provider-raw", raw: { type: "new", v: 1 } }, { type: "provider-raw", raw: { type: "image", data: 1, mimeType: "image/png" } }, { type: "provider-raw", raw: { type: "image", data: "AA==" } }, { type: "text", text: "s", providerMetadata: { textSignature: "S" } }]);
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
    expect(notices(again)).toEqual([LATE_MESSAGE]);
    expect(again.of("tool.start")).toMatchObject([{ toolCallId: "old~2" }]);
  });

  it("lands a result whose end event was hidden, once", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} };
    for (const first of [[begin], []]) {
      const r = run([...OPEN, ...callReply(call("c1")), ...first, toolMsg("c1"), toolMsg("c1"), CALL_END, CLOSE]);
      expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c1" }]);
      expect(notices(r)).toEqual([LATE_MESSAGE]);
    }
  });

  it("names a tool event that arrives after the close, once with its message, and never lands it", () => {
    const update = { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { content: [text("p")] } };
    for (const tail of [[toolEnd("c1")], [toolEnd("c1"), { ...toolMsg("c1"), type: "message_start" }, toolMsg("c1")]]) {
      const r = run([...OPEN, ...callReply(call("c1")), CALL_END, CLOSE, ...tail]);
      expect(r.of("tool.done")).toHaveLength(0);
      expect(notices(r)).toEqual([LATE_END]);
      expect(JSON.stringify(r.of("ext.silverprotocol.unparsed"))).not.toContain("content");
    }
    expect(notices(run([...OPEN, ...callReply(call("c1")), CALL_END, CLOSE, update, update, toolEnd("c1")]))).toEqual([["event", "unplaced", "tool_execution_update"], LATE_END]);
  });

  it("names a tool end for a call this run never opened", () => {
    const r = run([...OPEN, toolEnd("stray"), ...textReply(), CLOSE]);
    expect(r.of("tool.done")).toHaveLength(0);
    expect(notices(r)).toEqual([LATE_END]);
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
      const landed = /^(the result|progress|a result the host supplied)$/.test(name);
      for (const options of [{}, ORIGINAL]) {
        const r = run(natives, options);
        const wire = JSON.stringify(r.out);
        expect(wire, name).not.toMatch(/secret|path|"details"/);
        if (landed) expect(wire.match(/"detailsOmitted":true/g), name).toHaveLength(1);
        else expect(r.of("ext.silverprotocol.unparsed").map((e) => e["partial"]), name).toEqual([options === ORIGINAL && name !== "a malformed host ask" ? true : undefined]);
      }
    }
  });

  it("names a result message that comes a second time, and lands nothing twice", () => {
    const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1"), toolMsg("c1"), toolMsg("c1", { content: [text("again")] }), CALL_END, CLOSE]);
    expect(r.of("tool.done")).toHaveLength(1);
    expect(notices(r)).toEqual([LATE_MESSAGE]);
  });

  it("never emits the calls a tool made to other tools, and marks that there were some", () => {
    const nestedCalls = { calls: [{ id: "n1", name: "read", arguments: { path: "/secret" }, status: "ok" }], complete: true };
    const one = [...OPEN, ...callReply(call("c1"))];
    const mark = { nestedCallsOmitted: true };
    const repeated = run([...one, toolEnd("c1"), toolMsg("c1", { nestedCalls }), CALL_END, CLOSE]);
    expect(repeated.of("tool.done")).toHaveLength(1);
    const landed = run([...one, toolMsg("c1", { nestedCalls }), CALL_END, CLOSE]);
    expect(landed.of("tool.done")).toMatchObject([{ _meta: { "silverprotocol/piToolRun": mark } }]);
    const unknown = run([...OPEN, { type: "batch_new", results: [{ toolCallId: "c1", nestedCalls }] }, CLOSE], ORIGINAL);
    expect(unknown.of("ext.silverprotocol.unparsed")).toMatchObject([{ name: "batch_new", partial: true, native: { results: [{ toolCallId: "c1" }] } }]);
    for (const r of [repeated, landed, unknown]) expect(JSON.stringify(r.out)).not.toMatch(/secret|"nestedCalls"/);
    expect(JSON.stringify(landed.out).match(/"nestedCallsOmitted":true/g)).toHaveLength(1);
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
    for (const n of natives) expect(JSON.stringify(run([...OPEN, ...n, CLOSE], ALL).out)).not.toMatch(/Omitted":/);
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
    const r = run([...OPEN, ...callReply(call("c1", { details: "arg" })), toolEnd("c1", {}, { structuredContent: { details: "typed" } }), { type: "new_event", details: "kept" }, end({ role: "app_note", details: "mine" }), CLOSE], ORIGINAL);
    expect(JSON.stringify(r.out)).not.toContain("kept"); // nothing says whose record it is
    for (const kept of ["arg", "typed", "mine"]) expect(JSON.stringify(r.out)).toContain(`"details":"${kept}"`);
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
      if (_label !== "a message after the run") expect(all(REASON)).toContain(_label === "a parked call" ? "request to [removed] failed" : "h.test/a failed"); // the reason is there; from a question the whole address goes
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
      expect(blocks(r)[0]).toMatchObject({ toolMetadata: { argumentsError: REQUEST_FAILED } });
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

    it("an error inside the original of an event this package does not know, and nothing else of it", () => {
      const event = { type: "later", a: 1, error: { message: WORDS, code: "e_1", other: WORDS }, list: [{ errorMessage: WORDS, note: "kept" }, { error: WORDS }], call: { toolCallId: "z", isError: true, result: { ...failure, n: 1 } } };
      const frame = (options: PiNormalizerOptions) => run([{ type: "agent_start" }, event, CLOSE], { ...ORIGINAL, ...options }).of("ext.silverprotocol.unparsed")[0]!["native"];
      expect(frame({})).toEqual({ type: "later", a: 1, error: { code: "e_1" }, list: [{ note: "kept" }, {}], call: { toolCallId: "z", isError: true, result: { content: [{ type: "text" }], n: 1 } } });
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
        expect(out.filter((e) => e.type === "ext.silverprotocol.unparsed")).toHaveLength(1);
        expect(JSON.stringify(out)).not.toMatch(/the reason|__/);
      }
    });

    it("an error in something that is no event at all", () => {
      const native = (options: PiNormalizerOptions) => run([{ error: { message: WORDS } }], { ...ORIGINAL, ...options }).of("ext.silverprotocol.unparsed")[0]!["native"];
      expect(native({})).toEqual({ error: {} });
      expect(native(REASON)).toEqual({ error: { message: WORDS } });
    });

    it("an error under another name in such an event", () => {
      const KEY = "sk-FAKEKEY7731abcdef0123";
      const thrown = () => Object.assign(new Error(WORDS), { code: "e_1", headers: { authorization: KEY } });
      const event = { type: "later", finalError: WORDS, lastError: { message: WORDS, code: "e_1" }, errors: [{ message: WORDS }, WORDS], err: thrown(), reason: thrown(), list: [thrown()], stderr: "kept", isError: 1, note: `a ${KEY}` };
      const all = (native: unknown, options: PiNormalizerOptions) => JSON.stringify(run([{ type: "agent_start" }, native, CLOSE], { ...ORIGINAL, ...options }).out);
      for (const native of [event, thrown()]) {
        expect(all(native, {})).not.toContain(WORDS);
        expect(all(native, {})).toContain("e_1");
        expect(all(native, REASON)).toContain(WORDS);
        for (const options of [{}, REASON]) expect(all(native, options)).not.toContain("FAKEKEY");
      }
      expect(all(event, {})).toContain('"stderr":"kept","isError":1}');
    });

    it("leaves a member named for a credential out of such an event, and of nothing it knows", () => {
      const members = { apiKey: "zebra-lantern", headers: { authorization: "zebra-lantern", accept: "json" }, password: null, note: "kept" };
      const all = (native: unknown, options: PiNormalizerOptions = {}) => run([{ type: "agent_start" }, native, CLOSE], { ...ORIGINAL, ...options }).out.find((e) => e.type.startsWith("ext."))!;
      for (const options of [{}, REASON]) {
        expect(all({ type: "later", ...members }, options)["native"]).toEqual({ type: "later", headers: { accept: "json" }, password: null, note: "kept" });
        expect(all(members, options)["native"]).toEqual({ headers: { accept: "json" }, password: null, note: "kept" });
      }
      const r = run([...OPEN, ...callReply(call("c1", members)), toolEnd("c1", {}, { structuredContent: members }), end({ role: "note", ...members }), CLOSE]);
      expect(r.of("tool.args.assembled")[0]!["input"]).toEqual(members);
      expect(r.of("tool.done")[0]!["structuredContent"]).toEqual(members);
      expect(r.of("ext.silverprotocol.frame")[0]!["frame"]).toEqual({ role: "note", ...members });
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

    describe("a message type that the app named", () => {
      const plan = { role: "plan", title: "Trip", steps: [1, { a: null }], secret: "S", inner: { secret: "S" } };
      const named = { savedMessages: { plan: ["title", "steps", "missing"] } };
      const block = { type: "data", name: "plan", data: { title: "Trip", steps: [1, { a: null }] } };
      const go = (options: PiNormalizerOptions, ...natives: unknown[]) => {
        const n = createPiNormalizer({ invokeId: "i", threadId: "T", ...options });
        return [...natives.flatMap((e) => n.push(e)), ...n.flush()] as Ev[];
      };
      const said = (m: object) => [start(m as never), end(m as never)];
      const answer = msg([text("ok")]);
      const all = { ...named, carryOriginal: true, carryErrorText: true };

      it.each([
        ["before the first reply", [...said(plan), ...said(answer)]],
        ["after a reply", [...said(answer), { type: "turn_end", message: answer, toolResults: [] }, { type: "turn_start" }, ...said(plan), ...said(answer)]],
        ["while a reply is open", [start(msg([], { stopReason: "pending" } as never)), ...said(plan), ...said(answer)]],
      ])("is saved %s, with the members that it named and no other", (_, natives) => {
        const events = [...OPEN, ...natives, { type: "agent_end", messages: [plan] }];
        for (const options of [named, all]) {
          const out = go(options, ...events);
          for (const e of out) AgEvent.parse(e);
          const at = out.findIndex((e) => e["role"] === "notice");
          const id = out[at]!["id"];
          expect(out.slice(at, at + 3).map(({ seq: _seq, ...e }) => e)).toEqual([
            { type: "message.start", id, turnId: out[0]!["turnId"], threadId: "T", role: "notice", noticeSource: "framework" },
            { type: "content.block", messageId: id, turnId: out[0]!["turnId"], block },
            { type: "message.end", id },
          ]);
          const { result, needsResync } = reduce(out as never);
          expect(needsResync).toBe(false);
          expect(result.messages.filter((m) => m.role === "notice").map((m) => [m.noticeSource, m.content])).toEqual([["framework", [block]]]);
          expect(JSON.stringify(out)).not.toContain("secret");
          expect(out.map((e) => e.type).filter((t) => t.startsWith("ext."))).toEqual([]);
          const again = reduce([{ type: "messages.snapshot", seq: 0, threadId: "T", messages: result.messages, turns: result.turns }] as never);
          expect(again.result.messages).toEqual(result.messages);
          // The rest of the run is what it was.
          const rest = (o: Ev[]) => o.filter((e) => /^(step\.done|turn\.|message\.end)/.test(e.type)).map((e) => [e.type, e["usage"]]).filter(([t, u]) => t !== "message.end" || u !== undefined);
          expect(rest(out)).toEqual(rest(go({}, ...events)));
        }
      });
      it("gives only a sign if it comes before the run", () => {
        for (const options of [named, all]) {
          const out = go(options, ...said(plan), ...OPEN, ...said(answer), CLOSE);
          expect(out.slice(0, 2)).toEqual([{ type: "ext.silverprotocol.unparsed", seq: 0, unit: "event", reason: "unplaced", name: "plan" }, expect.objectContaining({ type: "turn.start" })]);
          expect(out.filter((e) => e.type === "turn.start")).toHaveLength(1);
          expect(JSON.stringify(out)).not.toMatch(/Trip|secret/);
        }
      });
      it("comes with nothing else: not in an event that nobody knows, and not inside another type of the app's own", () => {
        for (const options of [named, all]) {
          const out = go(options, ...OPEN, { type: "later_event", messages: [plan] }, end({ role: "bundle", messages: [plan], own: 1 }), end(answer), CLOSE);
          expect(JSON.stringify(out)).not.toMatch(/Trip|secret/);
          expect(out.find((e) => e.type === "ext.silverprotocol.frame")).toMatchObject({ frame: { role: "bundle" } });
        }
      });
      it.each([["before flush()", false], ["after flush()", true]])("gives only a sign if the app hands it over after the run, %s", (_, flushed) => {
        for (const options of [named, all]) {
          const n = createPiNormalizer({ invokeId: "i", ...options });
          const run = [...[...OPEN, end(answer), CLOSE].flatMap((e) => n.push(e)), ...(flushed ? n.flush() : [])] as Ev[];
          const after = [...said(plan).flatMap((e) => n.push(e)), ...(flushed ? [] : n.flush())] as Ev[];
          expect(after.map(({ seq: _seq, ...e }) => e)).toEqual([{ type: "ext.silverprotocol.unparsed", unit: "event", reason: "unplaced", name: "plan" }]);
          expect(reduce([...run, ...after] as never).result.turns).toHaveLength(1);
        }
      });
      describe("and a type that it doesn't name", () => {
        const other = { ...plan, role: "Plan" }; // one capital letter
        const sign = { type: "ext.agjson.left-out", names: ["savedMessages"] };
        const frame = { type: "ext.silverprotocol.frame", kind: "Plan", frame: { role: "Plan" } };
        const bare = (out: Ev[]) => out.map(({ seq: _seq, ...e }) => e);
        const ext = (out: Ev[]) => bare(out).filter((e) => (e["type"] as string).startsWith("ext."));

        it("goes out as its name alone, with a sign right behind it, and changes nothing else", () => {
          const natives = [...OPEN, ...said(other), ...said(answer), { type: "agent_end", messages: [other] }];
          for (const options of [named, all, { savedMessages: {} }]) {
            const out = go(options, ...natives);
            for (const e of out) AgEvent.parse(e);
            const at = out.findIndex((e) => e.type === frame.type);
            expect(bare(out).slice(at, at + 2)).toEqual([frame, sign]);
            expect(ext(out)).toHaveLength(2);
            expect(JSON.stringify(out)).not.toMatch(/Trip|secret/);
            const rest = (o: Ev[]) => bare(o).filter((e) => !(e["type"] as string).startsWith("ext."));
            expect(rest(out)).toEqual(rest(go({ ...options, savedMessages: undefined } as never, ...natives)));
            expect(reduce(out as never).needsResync).toBe(false);
          }
        });
        it("goes out whole and with no sign, if the option isn't used", () => {
          expect(ext(go({}, ...OPEN, ...said(other), ...said(answer), CLOSE))).toEqual([{ ...frame, frame: other }]);
        });
        it("gets the same sign whatever was left out, and none if there was nothing", () => {
          const of = (m: object) => ext(go(named, ...OPEN, end(m as never), CLOSE));
          expect(of({ role: "Plan", x: 1 })).toEqual(of({ ...other, more: ["a", "b"] }));
          expect(of({ role: "Plan" })).toEqual([frame]);
          expect(of({ role: "", x: "secret" })).toEqual([{ ...frame, kind: "", frame: { role: "" } }, sign]);
        });
        it.each([["before the run", "first"], ["after its end", "last"], ["after flush()", "flushed"]])("gives no more if it comes %s", (_, when) => {
          const n = createPiNormalizer({ invokeId: "i", ...all });
          const push = (...es: unknown[]) => es.flatMap((e) => n.push(e)) as Ev[];
          const natives = [...OPEN, ...said(answer), CLOSE];
          const out = when === "first" ? [...push(...said(other), ...natives), ...n.flush()] : when === "last" ? [...push(...natives, ...said(other)), ...n.flush()] : [...push(...natives), ...n.flush(), ...push(...said(other))];
          expect(ext(out as Ev[])).toEqual([frame, sign]);
        });
        it("is left out of an original, too, and the sign comes right behind that", () => {
          const out = go(all, ...OPEN, { type: "later_event", messages: [other, { role: "user", content: "hi" }] }, end(answer), CLOSE);
          expect(ext(out)).toEqual([
            { type: "ext.silverprotocol.unparsed", unit: "event", reason: "unknown", name: "later_event", native: { type: "later_event", messages: [{ role: "Plan" }, { role: "user", content: "hi" }] } },
            sign,
          ]);
          // Of a type that is named, the app chose what goes out: no sign.
          expect(ext(go(all, ...OPEN, { type: "later_event", messages: [plan] }, end(answer), CLOSE)).map((e) => e["type"])).toEqual(["ext.silverprotocol.unparsed"]);
          // Without the original there is nothing to leave out.
          expect(ext(go(named, ...OPEN, { type: "later_event", messages: [other] }, end(answer), CLOSE)).map((e) => e["type"])).toEqual(["ext.silverprotocol.unparsed"]);
        });
        describe("in a record of Pi's that goes out as a whole, right behind the event", () => {
          const usage = { ...(msg([])["usage"] as Obj) };
          const cost = { ...(usage["cost"] as Obj), later: other };
          const meta = (m: Obj) => [...OPEN, ...said(msg([text("ok")], m)), CLOSE];
          const deferred = { provider: "p", modelId: "m", api: "a", id: "i" };
          it.each<[string, string, Obj[]]>([
            ["the cost of a reply", "message.metadata", meta({ usage: { ...usage, cost } })],
            ["a deferred reply", "message.metadata", meta({ deferred: { ...deferred, later: other } })],
            ["a name in a deferred reply", "message.metadata", meta({ deferred: { ...deferred, api: other } })],
            ["a diagnostic", "message.metadata", meta({ diagnostics: [{ type: "t", timestamp: 1, later: other }] })],
            ["a name in a reply", "message.metadata", meta({ responseModel: other })],
            ["a picture", "content.block", [...OPEN, ...said(msg([{ type: "image", data: "QUJD", mimeType: "image/png", later: other }, text("ok")])), CLOSE]],
            ["the cost of a tool", "tool.done", [...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { usage: { ...usage, cost } }), CALL_END, CLOSE]],
            ["the cost of a tool so far", "tool.done", [...OPEN, ...callReply(call("c1")), { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { content: [], details: {}, usage: { ...usage, cost } } }, toolEnd("c1"), CALL_END, CLOSE]],
          ])("%s", (_, type, natives) => {
            const options = { ...ALL, ...all };
            const out = go(options, ...natives);
            for (const e of out) AgEvent.parse(e);
            const at = out.findIndex((e) => e.type === "ext.agjson.left-out");
            expect(bare(out)[at]).toEqual(sign);
            expect(out[at - 1]!.type).toBe(type);
            expect(JSON.stringify(out[at - 1])).toContain('{"role":"Plan"}');
            expect(JSON.stringify(out)).not.toMatch(/Trip|secret|__left_out__/);
            expect(out.filter((e) => e.type === "ext.agjson.left-out")).toHaveLength(1);
            // One that is named needs none, and without the option it goes out whole.
            const listed = go({ ...options, savedMessages: { Plan: [] } }, ...natives);
            expect(listed.map((e) => e.type)).not.toContain("ext.agjson.left-out");
            expect(JSON.stringify(listed)).not.toMatch(/Trip|secret|__left_out__/);
            expect(JSON.stringify(go({ ...options, savedMessages: undefined } as never, ...natives))).toContain("Trip");
          });
          it.each<[string, string, Obj]>([
            ["a reply's usage", "usage", { usage: { ...other, input: "secret", later: "secret" } }],
            ["a part of a reply", "", { content: [{ type: "text", text: "ok", ...other }] }],
          ])("in the place of %s it is told of once, with its name alone", (_, at, m) => {
            const natives = [...OPEN, ...said(msg([text("ok")], m)), CLOSE];
            const name = at === "" ? "role" : `${at}.role`;
            const notice = { type: "ext.silverprotocol.unparsed", unit: "member", reason: "unknown", name };
            expect(ext(go(all, ...natives))).toEqual([{ ...notice, native: { role: "Plan" } }, sign]);
            expect(JSON.stringify(go(all, ...natives))).not.toMatch(/Trip|secret|__left_out__/);
            expect(ext(go(named, ...natives))).toEqual([notice]);
            expect(ext(go({ ...all, savedMessages: { Plan: ["title"] } }, ...natives))).toEqual([{ ...notice, native: { role: "Plan" } }]);
            expect(JSON.stringify(go({ carryOriginal: true }, ...natives))).toContain("secret"); // without the option, as before
          });
          it("but not where it goes nowhere", () => {
            for (const m of [{ model: other }, { thinkingLevel: other }]) {
              const out = go({ ...all, carrySessionSettings: false }, ...meta(m));
              expect(out.map((e) => e.type)).not.toContain("ext.agjson.left-out");
              expect(JSON.stringify(out)).not.toMatch(/Trip|secret|__left_out__/);
            }
          });
        });
        it("the same in a part of a reply that nobody knows", () => {
          const out = go(all, ...OPEN, ...said(msg([{ type: "later_part", holds: other }, text("ok")])), CLOSE);
          const at = out.findIndex((e) => e.type === "content.block");
          expect(out[at]).toMatchObject({ block: { raw: { type: "later_part", holds: { role: "Plan" } } } });
          expect(bare(out)[at + 1]).toEqual(sign);
          expect(JSON.stringify(out)).not.toMatch(/Trip|secret/);
        });
      });
      it("can be one of a name that every object has", () => {
        const out = go({ savedMessages: { constructor: [] } }, ...OPEN, end({ role: "constructor", x: 1 }), end({ role: "toString", x: 2 }), CLOSE);
        expect(out.find((e) => e.type === "content.block")).toMatchObject({ block: { type: "data", name: "constructor", data: {} } });
        expect(out.filter((e) => e.type === "ext.silverprotocol.frame").map((e) => e["kind"])).toEqual(["toString"]);
      });
      it("keeps to the list that it was made with", () => {
        const members = ["title"];
        const n = createPiNormalizer({ invokeId: "i", savedMessages: { plan: members } });
        members.push("secret");
        expect(JSON.stringify([...OPEN, end(plan)].flatMap((e) => n.push(e)))).not.toContain("secret");
      });
      it("is refused if the list can't be read, or names a type of Pi's", () => {
        for (const savedMessages of [null, "plan", ["plan"], { plan: "title" }, { plan: [1] }, { "": [] }, { user: [] }, { assistant: [] }, { toolResult: [] }, { system: [] }]) {
          expect(() => createPiNormalizer({ savedMessages } as never), JSON.stringify(savedMessages)).toThrow(TypeError);
        }
      });
      const list = { plan: ["title"] };
      it.each<[string, object]>([
        ["a Map", new Map(Object.entries(list))],
        ["a Set", new Set(["plan"])],
        ["an object that inherits its entries", Object.create(list)],
        ["the same, from one with no prototype", Object.create(Object.assign(Object.create(null), list))],
        ["an object of a class", new (class { plan = ["title"]; })()],
        ["an object whose role is written as `__proto__`", { __proto__: ["title"] }],
        ["a role that is a symbol", { [Symbol("plan")]: ["title"] }],
      ])("is refused as %s", (_, savedMessages) => {
        expect(() => createPiNormalizer({ savedMessages } as never)).toThrow(TypeError);
      });
      it.each<[string, object]>([
        ["with no prototype", Object.assign(Object.create(null), list)],
        ["with a role that isn't enumerable", Object.defineProperty({}, "plan", { value: ["title"] })],
        ["from another realm", runInNewContext("({ plan: [\"title\"] })")],
      ])("is read from an object %s", (_, savedMessages) => {
        const out = go({ savedMessages } as never, ...OPEN, end(plan), CLOSE);
        expect(out.find((e) => e.type === "content.block")).toMatchObject({ block: { name: "plan", data: { title: "Trip" } } });
        expect(JSON.stringify(out)).not.toContain("secret");
      });
    });
    it("a message of the app's own that it hands over after the run opens no turn", () => {
      const n = createPiNormalizer({ invokeId: "i" });
      const note = { role: "note", text: "x" };
      const out = [...[...OPEN, ...textReply(), CLOSE, start(note as never), end(note)].flatMap((e) => n.push(e)), ...n.flush()] as Ev[];
      expect(out.filter((e) => /^turn\./.test(e.type)).map((e) => e.type)).toEqual(["turn.start", "turn.done"]);
      expect(out.at(-1)).toMatchObject({ type: "ext.silverprotocol.frame", kind: "note", frame: note });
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
      const listed = (c: unknown) => run([...OPEN, ...reply(msg([text("a")], { diagnostics: [{ type: "d", error: { code: c } }] })), CLOSE], ALL).messages[0]!.metadata!["diagnostics"];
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
    expect(out.at(-1) as Ev).toMatchObject({ type: "ext.silverprotocol.unparsed", unit: "event", reason: "unplaced", name: "tool_execution_end" });
    const late = msg([text("LATE")]);
    const tail = [start(), upd("text_delta", 0, [text("LATE")], { delta: "LATE" }), end(late), end({ role: "user", content: "LATE" }), turnEnd(late), CLOSE, { type: "new_event", v: "LATE" }, end({ role: "note", v: 1 })].flatMap((e) => n.push(e)) as Ev[];
    expect(tail.map((e) => [e.type, e["name"] ?? e["kind"], e["reason"]])).toEqual([
      ["ext.silverprotocol.unparsed", "assistant", "unplaced"], // one for the whole message
      ["ext.silverprotocol.unparsed", "turn_end", "unplaced"],
      ["ext.silverprotocol.unparsed", "agent_end", "unplaced"],
      ["ext.silverprotocol.unparsed", "new_event", "unknown"],
      ["ext.silverprotocol.frame", "note", undefined],
    ]);
    expect(JSON.stringify(tail)).not.toContain("LATE");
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
      expect(notices(r)).toEqual([LATE_END]);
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
    // Another call's result stays what it was, and a refusal nothing answers is named, not lost.
    const other = run([refused, ...OPEN, toolMsg("c2", { isError: true }), ...textReply(), CLOSE]);
    expect(other.of("tool.done")).toMatchObject([{ toolCallId: "c2", outcome: "error" }]);
    expect(notices(other)).toEqual([["event", "unplaced", PI_HOST_DENIED]]);
    // A new call that happens to have the id is not refused.
    const reused = run([refused, ...OPEN, ...callReply(call("c1")), blocked(false), toolMsg("c1"), CALL_END, CLOSE]);
    expect(reused.of("tool.done")).toMatchObject([{ outcome: "error" }]);
    expect(notices(reused)).toEqual([["event", "unplaced", PI_HOST_DENIED]]);
    // A result that ran was not refused.
    expect(run([refused, ...OPEN, toolMsg("c1", { durationMs: 3 }), CLOSE]).of("tool.done")).toMatchObject([{ outcome: "ok" }]);
  });

  it("does not hold a late refusal against the next call with that id", () => {
    const late = { type: PI_HOST_DENIED, toolCallId: "c1" };
    const r = run([...OPEN, ...callReply(call("c1")), blocked(false), late, toolMsg("c1"), CALL_END, { type: "turn_start" }, ...callReply(call("c1")), blocked(false), CALL_END, CLOSE]);
    expect(r.of("tool.done").map((e) => e["outcome"])).toEqual(["error", "error"]);
    expect(notices(r)).toEqual([["event", "unplaced", PI_HOST_DENIED]]);
  });

  it("closes with one error when the hook was still waiting", () => {
    const waits = { type: PI_HOST_ASK, ask: { ...(ask["ask"] as Obj), duringRun: true } };
    const failures: [string, Obj[]][] = [["the app's report", [{ type: PI_HOST_ERROR, message: "x" }]], ["the stream's own", [...reply(msg([], { stopReason: "error", errorMessage: "x" })), CLOSE]]];
    for (const [name, failure] of failures) {
      const ends = (question: Obj) => run([...OPEN, ...callReply(call("c1")), question, ...failure]).turns.map((t) => (t.outcome?.type === "paused" ? t.outcome.asks.map((x) => x.askId) : t.outcome?.type));
      for (const question of [waits, ask]) expect(ends(question), name).toEqual(["error"]);
    }
    // A call that fails in a run that goes on is no failure of the run.
    expect(run([...OPEN, ...callReply(call("c1")), { type: PI_HOST_ASK, ask: { askId: "q", kind: "text" } }, toolEnd("c1", { isError: true }), toolMsg("c1", { isError: true }), CALL_END, ...textReply(), CLOSE]).turns.map((t) => t.outcome?.type)).toEqual(["paused"]);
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

  describe("when the app says that an ask was answered", () => {
    const inner = { type: PI_HOST_ASK, ask: { askId: "in", kind: "approval", toolCallId: "own-id-of-the-tool", message: "Pay Bob?" } };
    const answered = { type: PI_HOST_ASK_END, askId: "in" };
    const outer = [...OPEN, ...callReply(call("c1")), { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} }];
    const after = [toolEnd("c1"), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...textReply(), CLOSE];

    it("a run whose tool asked about a call of its own ends as it ended", () => {
      expect(run([...outer, inner, ...after]).turn.outcome).toMatchObject({ type: "paused" }); // without the report
      const r = run([...outer, inner, answered, ...after]);
      expect(r.turn).toMatchObject({ outcome: { type: "success" }, finishReason: "stop" });
      expect(r.of("hitl.ask")).toMatchObject([{ askId: "in", toolCallId: "own-id-of-the-tool" }]);
    });

    it("only that ask is over", () => {
      const other = { type: PI_HOST_ASK, ask: { askId: "q", kind: "text" } };
      expect(run([...outer, inner, other, answered, ...after]).turn.outcome).toMatchObject({ type: "paused", asks: [{ askId: "q" }] });
    });

    it("gives one sign for a report it cannot use, and one that ends nothing changes nothing", () => {
      const wrong = [{}, { askId: 1 }, { askId: null, words: "secret" }, { get askId() { throw new Error("secret"); } }].map((more) => Object.defineProperties({ type: PI_HOST_ASK_END }, Object.getOwnPropertyDescriptors(more)));
      const signsOf = (r: ReturnType<typeof run>): unknown[] => r.of("ext.silverprotocol.unparsed").map(({ seq: _, ...sign }) => sign);
      for (const report of wrong) for (const options of [{}, { carryOriginal: true }]) {
        const waits = { type: PI_HOST_ASK, ask: { askId: "q", kind: "text" } };
        const r = run([...outer, waits, report, ...after], options);
        expect(signsOf(r)).toEqual([{ type: "ext.silverprotocol.unparsed", unit: "event", reason: "malformed", name: PI_HOST_ASK_END }]);
        expect(r.of("error")).toEqual([]);
        expect(JSON.stringify(r.out)).not.toContain("secret");
        expect(r.turn.outcome).toMatchObject({ type: "paused", asks: [{ askId: "q" }] }); // nobody knows which question it meant
      }
      const plain = [...outer, ...after];
      for (const nothing of [answered, { ...answered, askId: "" }]) expect(run([...outer, nothing, ...after], { invokeId: "x" }).out).toEqual(run(plain, { invokeId: "x" }).out);
    });
  });

  describe("when a result's message says which call it is for", () => {
    const said = (t: string, resultFor?: unknown) => toolMsg("c1", { content: [text(t)], ...(resultFor !== undefined ? { resultFor } : {}) });
    const ids = (natives: Obj[]) => run(natives).of("tool.done").map((e) => [e["toolCallId"], e["content"][0].text]);

    it("the result lands on that call, not on the first with Pi's id", () => {
      expect(ids([...OPEN, said("Bob"), ...textReply(), CLOSE])).toEqual([["c1", "Bob"]]); // without the member
      expect(ids([...OPEN, said("Bob", "c1~2"), ...textReply(), CLOSE])).toEqual([["c1~2", "Bob"]]);
      // Several results with one id, in any order; the one without the member is the first call's.
      expect(ids([...OPEN, said("C", "c1~3"), said("A"), said("B", "c1~2"), ...textReply(), CLOSE])).toEqual([["c1~3", "C"], ["c1", "A"], ["c1~2", "B"]]);
      // A call of this run with the same id keeps its own result.
      expect(ids([...OPEN, ...callReply(call("c1")), said("own", "c1~2"), CALL_END, CLOSE])).toEqual([["c1", "own"]]);
      // No event has the member.
      expect(JSON.stringify(run([...OPEN, said("Bob", "c1~2"), ...textReply(), CLOSE], { carryOriginal: true }).out)).not.toContain("resultFor");
    });

    it("a refusal of such a call is recorded on it", () => {
      const r = run([{ type: PI_HOST_DENIED, toolCallId: "c1" }, ...OPEN, toolMsg("c1", { isError: true, resultFor: "c1~2" }), ...textReply(), CLOSE]);
      expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c1~2", outcome: "denied" }]);
    });

    it("one that names a wrong call puts no result on it", () => {
      // Another id than this package makes from Pi's: said by a notice, and the result lands as without the member.
      for (const other of ["c2", "c1~", "c1~x", "c1~02", "xc1", "", 5, null]) {
        const r = run([...OPEN, said("Bob", other), ...textReply(), CLOSE]);
        expect(notices(r), String(other)).toEqual([["member", "malformed", "resultFor"]]);
        expect(r.of("tool.done")).toMatchObject([{ toolCallId: "c1" }]);
      }
      // A call of this run that is over: its own result stays the only one, unchanged.
      const over = run([...OPEN, ...callReply(call("c1")), said("own"), said("Bob", "c1"), CALL_END, CLOSE]);
      expect(over.of("tool.done").map((e) => [e["toolCallId"], e["content"][0].text])).toEqual([["c1", "own"]]);
      expect(notices(over)).toEqual([["part", "unplaced", "toolResult"]]);
    });
  });

  describe("a turn that waits says why the last reply ended, if that says more", () => {
    const q = { type: PI_HOST_ASK, ask: { askId: "q", kind: "text", message: "?" } };
    const closed = (m: Obj, o: PiNormalizerOptions = {}, extra: Obj[] = []) => run([...OPEN, start(), end(msg([text("a")], m)), ...extra, turnEnd(msg([text("a")], m)), CLOSE, ...(o.hostCompletion === true ? [q] : [])], o).turn;
    it.each([
      [{ stopReason: "length" }, { finishReason: "token_limit" }],
      [{ stopReason: "stop", api: "anthropic-messages", rawStopReason: "refusal" }, { finishReason: "refusal" }],
      [{ stopReason: "stop", api: "google-generative-ai", rawStopReason: "SAFETY" }, { finishReason: "safety_blocked" }],
      [{ stopReason: "new_one" }, { finishReason: "unknown", finishReasonRaw: "new_one" }],
      [{ stopReason: "stop" }, { finishReason: "paused" }],
      [{ stopReason: "toolUse" }, { finishReason: "paused" }],
    ])("%j", (m, want) => {
      for (const turn of [closed(m, {}, [q]), closed(m, { hostCompletion: true })]) {
        expect(turn).toMatchObject({ outcome: { type: "paused", asks: [{ askId: "q" }] }, ...want });
        if (!("finishReasonRaw" in want)) expect(turn).not.toHaveProperty("finishReasonRaw");
      }
    });
  });

  it("a run stopped by its signal closes as cancelled, also when Pi's own end never comes", () => {
    const stop = { aborted: false };
    const go = (natives: Obj[], options: PiNormalizerOptions = {}) => {
      stop.aborted = false;
      const n = createPiNormalizer({ invokeId: "x", ...options });
      const out = natives.flatMap((e) => n.push(e, stop));
      stop.aborted = true;
      return [...out, ...n.flush(), ...n.flush()].filter((e) => e.type.startsWith("turn.")).slice(1);
    };
    expect(go([...OPEN, start(), upd("text_start", 0, [text("")])])).toMatchObject([{ type: "turn.abort", reason: "cancelled" }]);
    expect(go([...OPEN, ...callReply(call("c1"))])).toMatchObject([{ type: "turn.abort", reason: "cancelled" }]);
    // A run that had finished stays finished.
    expect(go([...OPEN, ...textReply(), CLOSE])).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(go([...OPEN, ...textReply(), CLOSE], { hostCompletion: true })).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(go([])).toEqual([]);
    // A flush lands no result, so a parked call's block is told and not recorded. The app's own report closes alike.
    const parkedRun = [...OPEN, ...callReply(call("c1")), { type: PI_HOST_ASK, ask: { askId: "a", kind: "approval", toolCallId: "c1" } }, toolEnd("c1", { isError: true, durationMs: undefined }, { terminate: true }), toolMsg("c1", { isError: true, durationMs: undefined })];
    for (const [natives, aborted] of [[parkedRun, true], [[...parkedRun, { type: PI_HOST_CANCELLED }], false]] as const) {
      const n = createPiNormalizer();
      stop.aborted = false;
      for (const e of natives) n.push(e, stop);
      stop.aborted = aborted;
      const flushed = n.flush();
      expect(flushed.filter((e) => e.type === "tool.done")).toEqual([]);
      expect(flushed.map((e) => e.type).slice(-2)).toEqual(["step.done", "turn.abort"]);
      expect(flushed).toContainEqual(expect.objectContaining({ unit: "event", reason: "unplaced", name: "tool_execution_end" }));
    }
  });

  it("a part that is no object leaves a notice, and MCP's own parts of a result go out whole", () => {
    const raws = (r: ReturnType<typeof run>) => (r.messages as Obj[]).flatMap((m): Obj[] => (m["content"] as Obj[]).flatMap((b: Obj) => (b["type"] === "tool-result" ? (b["content"] as Obj[]) : [b]))).filter((b: Obj) => b["type"] === "provider-raw").map(({ raw, partial }: Obj) => [raw, partial]);
    for (const part of ["LEAF", 5, null, true, ["LEAF"]]) {
      const r = run([...OPEN, start(), end(msg([part as never])), CLOSE]);
      expect(raws(r)).toEqual([[{ unit: "part", reason: "unknown" }, true]]);
      expect(JSON.stringify(r.out)).not.toContain("LEAF");
    }
    const link = { type: "resource_link", uri: "file:///a", name: "a", icons: [1] };
    const resource = { type: "resource", resource: { uri: "file:///a", text: "T" }, odd: 1 };
    expect(raws(run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { content: [link, resource] }), toolMsg("c1", { content: [link, resource] }), CALL_END, CLOSE]))).toEqual([[{ icons: [1] }, undefined], [resource, undefined]]);
    // In a reply only what Pi declares goes out.
    expect(raws(run([...OPEN, start(), end(msg([resource as never])), CLOSE]))).toEqual([[{ unit: "part", reason: "unknown", name: "resource" }, true]]);
  });

  describe("a `resource_link` in a tool's result", () => {
    const full = { uri: "https://a.test/f?X-Signature=abc", name: "f", title: "F", description: "d", mimeType: "text/plain", size: 3, annotations: { audience: ["user"], priority: 1 }, _meta: { a: { b: 1 } } };
    const contentOf = (parts: unknown[], result: Obj = {}, options: PiNormalizerOptions = {}) => {
      const content = parts as Obj[];
      const failed = result["isError"] === true ? { isError: true } : {};
      const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", failed, { content }), toolMsg("c1", { content, ...failed }), CALL_END, CLOSE], options);
      return r.of("tool.done").at(-1)!["content"] as Obj[];
    };
    it("is one `resource-link` block, with each member as it came and none that it lacks", () => {
      expect(contentOf([{ type: "resource_link", ...full }])).toEqual([{ type: "resource-link", ...full }]);
      expect(contentOf([{ type: "resource_link", uri: "a:b" }])).toEqual([{ type: "resource-link", uri: "a:b" }]);
    });
    it("has what doesn't fit right behind it, and the other parts keep their places", () => {
      const odd = { size: 1.5, title: 5, icons: [{ src: "x" }], annotations: { audience: ["user"], later: 1 } };
      expect(contentOf([text("1"), { type: "resource_link", uri: "a:b", name: "n", ...odd }, text("2")])).toEqual([
        text("1"), { type: "resource-link", uri: "a:b", name: "n" }, { type: "provider-raw", vendor: "silverprotocol", raw: odd }, text("2"),
      ]);
    });
    it("goes out whole as before if it has no text as its `uri`", () => {
      for (const part of [{ type: "resource_link", name: "n" }, { type: "resource_link", uri: 5 }, { type: "resource_link", uri: null }]) {
        expect(contentOf([part])).toEqual([{ type: "provider-raw", vendor: "silverprotocol", raw: part }]);
      }
    });
    it("is the same in progress, in a result that comes alone, and in the record", () => {
      const link = { type: "resource_link", ...full };
      const alone = run([...OPEN, toolMsg("c9", { content: [link] }), ...textReply(), CLOSE]);
      expect(alone.of("tool.done")[0]!["content"]).toEqual([{ type: "resource-link", ...full }]);
      const r = run([...OPEN, ...callReply(call("c1")), { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { content: [link], details: {} } }, toolEnd("c1", {}, { content: [link] }), toolMsg("c1", { content: [link] }), CALL_END, CLOSE]);
      expect(r.of("tool.done").map((e) => e["content"])).toEqual([[{ type: "resource-link", ...full }], [{ type: "resource-link", ...full }]]);
      expect(JSON.stringify(reduce(r.out as never).result.messages)).toContain('"type":"resource-link"');
    });
    it("of a failed call has known forms of keys taken out, as the whole result", () => {
      const key = `sk-proj-${"MADEUP00".repeat(4)}`;
      const part = { type: "resource_link", uri: `https://a.test/?q=${key}`, name: key, icons: [key] };
      for (const options of [{}, REASON]) {
        const content = contentOf([part], { isError: true }, options);
        expect(JSON.stringify(content)).not.toContain("MADEUP00");
      }
      expect(contentOf([part])[0]).toMatchObject({ uri: part.uri }); // one that worked goes out as the tool gave it
    });
  });

  describe("when the app says how the run ended", () => {
    const RUN = [...OPEN, ...textReply()];
    const DONE = { type: PI_HOST_COMPLETE, result: { city: "Turin", toolCallId: "x", details: 1 } };
    const STOPPED = { type: PI_HOST_CANCELLED };

    it("a stopped run closes as cancelled, whatever Pi said last, and an ask of it is over", () => {
      const parkedRun = [...OPEN, ...callReply(call("c1")), ask, blocked(true), CALL_END];
      for (const natives of [[...RUN, STOPPED, CLOSE], [...RUN, STOPPED], [...parkedRun, STOPPED, CLOSE], [...parkedRun, STOPPED]]) {
        const r = run(natives);
        expect(r.of("turn.abort")).toMatchObject([{ reason: "cancelled" }]);
        expect(r.of("turn.done")).toEqual([]);
      }
      expect(run([...RUN, CLOSE, STOPPED]).out).toEqual(run([...RUN, CLOSE]).out); // it had ended
    });

    it("the checked answer goes with the close, when the turn waits for it", () => {
      const r = run([...RUN, CLOSE, DONE], { hostCompletion: true });
      expect(r.turn).toMatchObject({ outcome: { type: "success", result: DONE.result }, finishReason: "stop" });
      expect(run([...RUN, DONE, CLOSE], { hostCompletion: true }).turn).toEqual(r.turn);
      for (const natives of [[...RUN, CLOSE, DONE, DONE], [...RUN, CLOSE, CLOSE, DONE], [...RUN, CLOSE, DONE, STOPPED]]) expect(run(natives, { hostCompletion: true }).out).toEqual(r.out);
      // Without an answer, at flush() and when the next run starts.
      const plain = run([...RUN, CLOSE]).turn;
      for (const natives of [[...RUN, CLOSE], [...RUN, CLOSE, { type: PI_HOST_COMPLETE }], [...RUN, CLOSE, ...OPEN]]) expect(run(natives, { hostCompletion: true }).turn).toEqual(plain);
    });

    it("changes nothing without the option", () => {
      for (const natives of [[...RUN, DONE, CLOSE], [...RUN, CLOSE, DONE]]) expect(run(natives).out).toEqual(run([...RUN, CLOSE]).out);
    });

    it("a stop or a failure wins over the finished run", () => {
      expect(run([...RUN, CLOSE, STOPPED, DONE], { hostCompletion: true }).turn["outcome"]).toMatchObject({ type: "aborted" });
      expect(run([...RUN, CLOSE, { type: PI_HOST_ERROR, message: "The answer doesn't fit" }, DONE], { hostCompletion: true }).turn["outcome"]).toMatchObject({ type: "error", message: "The answer doesn't fit" });
    });

    it("a paused or failed run doesn't wait", () => {
      const r = run([...OPEN, ...callReply(call("c1")), ask, blocked(true), CALL_END, CLOSE, DONE], { hostCompletion: true });
      expect(r.turn["outcome"]).toMatchObject({ type: "paused", asks: [{ askId: "a1" }] });
      expect(r.of("turn.done")).toHaveLength(1);
    });
  });

  describe("a field that hasn't the form that its name promises", () => {
    // Made up. No real key has this form.
    const KEY = `sk-proj-${"MADEUP00".repeat(4)}`;
    const SAID = `see ${KEY} here`;
    const meta = (m: Obj): Obj => (run([...OPEN, ...reply(m), CLOSE], ALL).of("message.metadata")[0]!["metadata"] as Obj);
    const NUMBERS = { input: SAID, output: SAID, cacheRead: SAID, cacheWrite: SAID, cacheWrite1h: SAID, imageOutput: SAID, reasoning: SAID, totalTokens: SAID };

    it("a text where Pi declares a number or a yes or no isn't sent", () => {
      const m = msg([text("hi")], { timestamp: SAID, durationMs: SAID, endTurn: SAID, usage: { ...NUMBERS, input: 1, cost: { input: SAID, output: SAID, cacheRead: SAID, cacheWrite: SAID, total: 0.5, totalFromProvider: SAID } }, deferred: { id: "i", expiresAt: SAID, pollAfterMs: SAID } });
      expect(JSON.stringify(run([...OPEN, ...reply(m), CLOSE], ALL).out)).not.toContain(KEY);
      expect(meta(m)["cost"]).toEqual({ total: 0.5 });
      const natives = [...OPEN, ...callReply(call("c1")), toolEnd("c1", { durationMs: SAID }, { terminate: SAID, usage: { ...NUMBERS, output: 2 } }), CALL_END, ...textReply(), CLOSE];
      const [done] = run(natives, ALL).of("tool.done");
      expect(JSON.stringify(run(natives, ALL).out)).not.toContain(KEY);
      expect(JSON.stringify(done!["_meta"])).toContain('"usage":{"output":2}');
    });

    it("a call with a duration of another form still counts as one that ran", () => {
      const ended = (durationMs: unknown) => run([...OPEN, ...callReply(call("c1")), { type: PI_HOST_DENIED, toolCallId: "c1" }, toolEnd("c1", { isError: true, durationMs }), CALL_END, CLOSE]).of("tool.done").map((e) => e["outcome"]);
      expect([ended("4"), ended(4), ended(undefined)]).toEqual([["error"], ["error"], ["denied"]]);
    });

    it("a name, an id or a stop reason of one word goes out without known forms of keys, and otherwise as it came", () => {
      const names = ["model", "provider", "api", "responseModel", "responseId", "stopReason", "rawStopReason"];
      const SECRET = "MADEUP00".repeat(4);
      const forms = [KEY, `sk-ant-api03-${SECRET}`, `ghp_${SECRET}0000`, `Bearer:${KEY}`, `password=${SECRET}`, `api_key=${SECRET}`, `https://me:${SECRET}@a.example/x`, `postgres://me:${SECRET}@db.internal:5432/x`];
      const ids = ["resp_68af4030baa48193b0b43b4c2a176a1a0e6967589f080e78", "chatcmpl-B9MBs8CjcvOU2jLn4n570S5qMJKcT", "msg_01XFDUDYJgAACzvnptvVoYEL", "gen-1734567890-AbCdEfGhIjKlMnOpQrSt", "6f1c9a52-1111-4222-8333-0123456789ab",
        "us.anthropic.claude-haiku-5-5-20261001-v1:0", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-x", "openai/gpt-4o:free", "@cf/meta/llama-3.1-8b-instruct", "http://localhost:11434/v1", "claude-opus-5-6[1m]", "incomplete.max_output_tokens", "token-count-model"];
      for (const name of names) for (const options of [{}, ALL, { ...ALL, ...ORIGINAL }]) {
        const sent = (v: string) => run([...OPEN, start({ [name]: v }), ...reply(msg([text("hi")], { [name]: v })).slice(1), CLOSE], options).out;
        for (const form of forms) {
          expect(JSON.stringify(sent(form)), `${name} ${form}`).not.toContain("MADEUP00");
          // An id with a piece replaced would look like one, so it is left out.
          expect(JSON.stringify(sent(form)).includes("[removed]"), `${name} ${form}`).toBe(name !== "responseId");
        }
        for (const id of ids) expect(JSON.stringify(sent(id)), `${name} ${id}`).toContain(JSON.stringify(id));
      }
    });

    it("a text of several words under such a name is read, and an object isn't sent", () => {
      const fields = ["responseModel", "provider"];
      for (const field of fields) {
        expect(meta(msg([text("hi")], { [field]: SAID }))[field]).toBe("see [removed] here");
        expect(meta(msg([text("hi")], { [field]: "My own provider" }))[field]).toBe("My own provider");
        expect(JSON.stringify(meta(msg([text("hi")], { [field]: { note: SAID } })))).not.toContain(KEY);
      }
      expect(meta(msg([text("hi")], { deferred: { id: "d-1", provider: SAID } }))["deferred"]).toEqual({ id: "d-1", provider: "see [removed] here" });
      for (const id of [KEY, SAID]) {
        expect(meta(msg([text("hi")], { deferred: { id, provider: "p" } }))["deferred"]).toEqual({ provider: "p" });
        expect(meta(msg([text("hi")], { responseId: id }))).not.toHaveProperty("responseId");
      }
      expect(meta(msg([text("hi")], { responseId: "My own id" }))["responseId"]).toBe("My own id");
      expect(meta(msg([text("hi")], { diagnostics: [{ type: SAID }] }))["diagnostics"]).toEqual([{ type: "see [removed] here" }]);
    });

    it("an object where a name stands isn't sent, and a notice tells which; with the originals it stays, without keys", () => {
      const inner = { said: SAID, deep: { a: 1 } };
      const names = ["api", "provider", "responseModel", "responseId", "thinkingLevel", "stopReason", "rawStopReason"];
      const natives = (v: unknown) => [...OPEN, ...reply(msg([text("hi")], { ...Object.fromEntries(names.map((k) => [k, v])), timestamp: v, usage: { ...USAGE, input: v, cost: { total: v } }, deferred: { id: v, provider: "p", expiresAt: v }, diagnostics: [{ type: v }] })), CLOSE];
      const told = [...names, "timestamp", "usage.input", "usage.cost.total", "deferred.id", "deferred.expiresAt", "diagnostics.type"];
      for (const v of [inner, [inner], ["a", inner]]) {
        const r = run(natives(v), ALL);
        expect(JSON.stringify(r.out)).not.toMatch(/"said"|"deep"/);
        const said = notices(r);
        expect(said.every(([unit, reason]) => unit === "member" && reason === "malformed")).toBe(true);
        expect(said.map(([, , name]) => name).sort()).toEqual([...told].sort());
        const kept = run(natives(v), { ...ALL, ...ORIGINAL }).of("message.metadata")[0]!["metadata"] as Obj;
        expect(JSON.stringify(kept["responseId"])).toContain('"said":"see [removed] here"');
        expect(JSON.stringify(kept["deferred"])).toContain('"said":"see [removed] here"');
      }
      // Without the options, nothing is told of what they keep out.
      expect(notices(run(natives(inner))).map(([, , name]) => name).sort()).toEqual(told.filter((k) => !/hinkingLevel$|cost|diagnostics/.test(k)).sort());
      // A list of texts is no object.
      expect(meta(msg([text("hi")], { responseModel: ["a", SAID, 1] }))["responseModel"]).toEqual(["a", "see [removed] here", 1]);
    });

    it("a signature stays byte for byte, also with spaces: Pi keeps a whole record of OpenAI in one", () => {
      const signature = JSON.stringify({ type: "reasoning", id: "rs_1", summary: [{ text: `it said ${KEY}` }], encrypted_content: "gAAA/bbb==" });
      const out = run([...OPEN, start({ api: "openai-responses" }), end(msg([thinking("h", { thinkingSignature: signature }), text("hi", { textSignature: signature })], { api: "openai-responses" })), CLOSE]).out;
      const found = out.flatMap((e) => Object.entries((e["providerMetadata"] ?? {}) as Obj).filter(([k]) => /Signature$/.test(k)));
      expect(new Set(found.map(([k]) => k))).toEqual(new Set(["thinkingSignature", "textSignature"]));
      expect(new Set(found.map(([, v]) => v))).toEqual(new Set([signature]));
    });

    it("a picture in a reply has its bytes and its type, or neither", () => {
      const raws = (more: Obj) => run([...OPEN, ...reply(msg([{ type: "image", ...more }])), CLOSE]).of("content.block").map((e) => (e["block"] as Obj)["raw"]);
      expect(raws({ data: "QUJD\nQUJD", mimeType: "image/png" })).toEqual([{ type: "image", data: "QUJD\nQUJD", mimeType: "image/png" }]);
      expect(raws({ data: SAID, mimeType: SAID })).toEqual([{ type: "image" }]);
      expect(raws({ data: { a: KEY }, mimeType: [KEY] })).toEqual([{ type: "image" }]);
    });
  });

  describe("a member that no type of Pi declares", () => {
    const told = (out: Obj[]) => out.flatMap((e) => (e["type"] === "ext.silverprotocol.unparsed" ? [e["name"]] : []));
    const planted = { newthing: "PLANTED" };
    const go = (m: Obj, options: PiNormalizerOptions = {}) => run([...OPEN, ...reply(m), CLOSE], options).out as Obj[];
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 1, ...planted }, ...planted };

    it("in Pi's own records: its name is told, its value isn't", () => {
      const m = msg([text("hi")], { usage, deferred: { provider: "p", modelId: "m", api: "a", id: "i", data: { ...planted }, ...planted }, diagnostics: [{ type: "d", timestamp: 1, ...planted }] });
      expect(told(go(m))).toEqual(["usage.newthing", "deferred.newthing"]);
      const all = go(m, { carryCost: true, carryDiagnostics: true });
      expect(told(all)).toEqual(["usage.newthing", "usage.cost.newthing", "deferred.newthing", "diagnostics.newthing"]);
      expect(JSON.stringify(all)).not.toContain("PLANTED");
    });

    it("with the originals: all pieces of one event share the limit for long texts, and the next event has its own", () => {
      const long = { type: "audio", u: `data:text/plain,${"a b=c&d ".repeat(30_000)}` };
      const kept = (n: number) => (go(msg(Array.from({ length: n }, () => long)), ORIGINAL)).filter((e) => e["type"] === "content.block" && JSON.stringify(e["block"]).length > 100_000).length;
      expect([kept(1), kept(2), kept(8)]).toEqual([1, 2, 0]);
      const twice = run([...OPEN, ...reply(msg([long, long])), ...reply(msg([long, long])), CLOSE], ORIGINAL).out as Obj[];
      expect(twice.filter((e) => e["type"] === "content.block" && JSON.stringify(e["block"]).length > 100_000)).toHaveLength(4);
    });

    it("with the originals, each value goes out, also of two in one reply; without them, the name once", () => {
      const m = (...values: string[]) => reply(msg(values.map((v) => text("hi", { newthing: v }))));
      const natives = [...OPEN, ...m("one", "two"), ...m("three"), ...m("three"), ...m("one"), CLOSE];
      const values = (options: PiNormalizerOptions) => (run(natives, options).out as Obj[]).flatMap((e) => (e["type"] === "ext.silverprotocol.unparsed" ? [[e["name"], e["native"]]] : []));
      expect(values(ORIGINAL)).toEqual([["newthing", "one"], ["newthing", "two"], ["newthing", "three"], ["newthing", "one"]]);
      expect(values({})).toEqual([["newthing", undefined]]);
    });

    it("with the originals, a member of a record stays in its place each time, and the notice tells its name alone, once", () => {
      const KEY = `sk-proj-${"MADEUP00".repeat(4)}`; // made up
      const m = (value: string) => reply(msg([{ type: "image", data: "QQ==", mimeType: "image/png", newthing: value }], { usage: { ...usage, cost: { total: 1, newthing: value } }, deferred: { id: "i", newthing: value }, diagnostics: [{ type: "d", newthing: value }] }));
      const { out, of } = run([...OPEN, ...m("one"), ...m("one"), ...m(`see ${KEY}`), CLOSE], { ...ALL, ...ORIGINAL });
      const values = ["one", "one", "see [removed]"];
      const metas = of("message.metadata").map((e) => e["metadata"] as Obj);
      expect(metas.map((x) => x["cost"])).toEqual(values.map((newthing) => ({ total: 1, newthing })));
      expect(metas.map((x) => x["deferred"])).toEqual(values.map((newthing) => ({ id: "i", newthing })));
      expect(metas.map((x) => x["diagnostics"])).toEqual(values.map((newthing) => [{ type: "d", newthing }]));
      expect(of("content.block").map((e) => (e["block"] as Obj)["raw"])).toEqual(values.map((newthing) => ({ type: "image", data: "QQ==", mimeType: "image/png", newthing })));
      const notices_ = (out as Obj[]).filter((e) => e["type"] === "ext.silverprotocol.unparsed" && e["name"] !== "usage.newthing");
      expect(notices_.map((e) => [e["name"], "native" in e])).toEqual([["usage.cost.newthing", false], ["deferred.newthing", false], ["diagnostics.newthing", false], ["newthing", false]]);
    });

    it("in a picture of a reply too; what a tool put into its result stays whole", () => {
      const odd = { type: "image", data: "QQ==", mimeType: "image/png", ...planted };
      const out = go(msg([odd]));
      expect(told(out)).toEqual(["newthing"]);
      expect(out.flatMap((e) => (e["type"] === "content.block" ? [(e["block"] as Obj)["raw"]] : []))).toEqual([{ type: "image", data: "QQ==", mimeType: "image/png" }]);
      const own = run([...OPEN, toolMsg("c1", { content: [{ type: "image", url: "https://e.org/a.png", ...planted }], structuredContent: planted }), ...textReply(), CLOSE]).out as Obj[];
      expect(told(own)).toEqual([]);
      expect(own.find((e) => e["type"] === "tool.done")).toMatchObject({ structuredContent: planted, content: [{ raw: planted }] });
    });
  });

  describe("the view that the app names for a tool", () => {
    const toolView = vi.fn((name: string) => (name === call("c1")["name"] ? { resourceUri: "ui://x/card" } : undefined));
    const views = (natives: Obj[]) => run(natives, { toolView }).out.flatMap((e) => (e["type"] === "tool.start" || e["type"] === "tool.done" ? [[e["type"], (e["toolMetadata"] as Obj | undefined)?.["agjson/view"]]] : []));

    it("goes out with the call, and with a result that comes alone in a later run", () => {
      expect(views([...OPEN, ...callReply(call("c1")), toolMsg("c1", { content: [text("done")] }), ...textReply(), CLOSE])).toEqual([["tool.start", { resourceUri: "ui://x/card" }], ["tool.done", { resourceUri: "ui://x/card" }]]);
      expect(toolView).toHaveBeenCalledTimes(1);
      expect(views([...OPEN, toolMsg("c1", { content: [text("done")] }), ...textReply(), CLOSE])).toEqual([["tool.done", { resourceUri: "ui://x/card" }]]);
    });

    it("finds the result's data in uiData, and only a call with a view has it there", () => {
      const data = { degrees: 21 };
      const result = toolMsg("c1", { content: [text("done")], structuredContent: data });
      const dones = (natives: Obj[], options: PiNormalizerOptions) => run(natives, options).out.flatMap((e) => (e["type"] === "tool.done" ? [[e["structuredContent"], e["uiData"]]] : []));
      for (const natives of [[...OPEN, ...callReply(call("c1")), result, ...textReply(), CLOSE], [...OPEN, result, ...textReply(), CLOSE]]) {
        expect(dones(natives, { toolView })).toEqual([[data, data]]);
        for (const without of [{}, { toolView: () => undefined }]) expect(dones(natives, without)).toEqual([[data, undefined]]);
      }
    });
  });

  describe("when the app says that a parked call may have run", () => {
    const report = { type: PI_HOST_STARTED, toolCallId: "c1" };
    const said = (id = "c1", more: Obj = {}) => toolMsg(id, { isError: true, content: [text("for the model")], ...more });
    const results = (natives: Obj[], options: PiNormalizerOptions = {}) => run(natives, options).of("tool.done").map((e) => [e["toolCallId"], e["outcome"], e["content"][0].text]);
    const rest = [...textReply(), CLOSE];

    it("its card says that it isn't known, whatever the options", () => {
      expect(results([...OPEN, said(), ...rest])).toEqual([["c1", "error", TOOL_FAILED]]);
      for (const options of [{}, { carryErrorText: true }]) for (const natives of [[report, ...OPEN], [...OPEN, report]]) expect(results([...natives, said(), ...rest], options)).toEqual([["c1", "error", RESULT_UNKNOWN]]);
    });

    it("only that call, only once, and only if its result is an error", () => {
      expect(results([report, ...OPEN, said("other"), said(), ...rest])).toEqual([["other", "error", TOOL_FAILED], ["c1", "error", RESULT_UNKNOWN]]);
      expect(results([report, ...OPEN, toolMsg("c1", { content: [text("paid")] }), ...rest])).toEqual([["c1", "ok", "paid"]]);
      expect(results([report, ...OPEN, ...callReply(call("c1")), said(), CALL_END, CLOSE])).toEqual([["c1", "error", TOOL_FAILED]]); // a call of this run
      const late = run([...OPEN, said(), ...rest]).out;
      expect(run([...OPEN, said(), ...rest, report]).out).toEqual(late);
      expect(badReports(run([...OPEN, { type: PI_HOST_STARTED }, ...rest]))).toEqual([PI_HOST_STARTED]);
    });
  });

  /** The signs of the questions that nobody was asked. Each holds only why. */
  const notAsked = (out: readonly unknown[]) => (out as Obj[]).filter((e) => e["type"] === "ext.silverprotocol.unparsed" && e["name"] === PI_HOST_ASK).map((e) => {
    expect(Object.keys(e).sort()).toEqual(["name", "reason", "seq", ...("turnId" in e ? ["turnId"] : []), "type", "unit"]);
    return e["reason"];
  });

  it("gives one sign for a question that nobody is asked, and nothing of it", () => {
    const q = (askId: string, message: string) => ({ type: PI_HOST_ASK, ask: { askId, kind: "text", message, reason: "WORDS" } });
    const failed = reply(msg([], { stopReason: "error", errorMessage: "x" }));
    // Two open questions: which of them was not asked, and may it come again under its id?
    const { out } = run([q("one", "first"), q("two", "second"), q("two", "WORDS"), ...OPEN, ...failed, CLOSE, q("three", "WORDS"), q("one", "WORDS")]);
    expect(notAsked(out)).toEqual(["unplaced", "unplaced", "unplaced"]);
    expect(JSON.stringify(out.filter((e) => /^(?:error|ext)/.test(e["type"] as string)))).not.toContain("WORDS");
    // The one that came too early is asked under the same id once a run goes.
    expect(run([...OPEN, ...failed, CLOSE, q("three", "again?"), ...OPEN, q("three", "again?")]).of("hitl.ask").map((e) => e["askId"])).toEqual(["three"]);
    // Not with the original either.
    const late = run([...OPEN, ...failed, CLOSE, q("three", "WORDS"), { type: PI_HOST_ASK, ask: { askId: "four", kind: "WORDS" } }], ORIGINAL);
    expect(notAsked(late.out)).toEqual(["unplaced", "malformed"]);
    expect(JSON.stringify(late.out)).not.toContain("WORDS");
  });

  describe("a question that comes at an odd time", () => {
    const q = (askId: string, more: Obj = {}) => ({ type: PI_HOST_ASK, ask: { askId, kind: "text", message: "?", ...more } });
    const RUN = [...OPEN, ...textReply(), CLOSE];
    const ends = (turns: ReturnType<typeof run>["turns"]) => turns.map((t) => (t.outcome?.type === "paused" ? t.outcome.asks.map((x) => x.askId) : t.outcome?.type));
    /** With a `flush()` at each "flush". */
    const go = (natives: (Obj | "flush")[], options: Parameters<typeof createPiNormalizer>[0] = {}) => {
      const n = createPiNormalizer({ invokeId: "i", ...options });
      const out = natives.flatMap((e) => (e === "flush" ? n.flush() : n.push(e)));
      expect(out.map((e) => e.seq)).toEqual(out.map((_, i) => i));
      const { result, needsResync } = reduce(out);
      expect(needsResync).toBe(false);
      return { out: out as Obj[], ends: ends(result.turns), result };
    };

    it("while the turn is held open for the app's result: the turn waits for the answer, and keeps the result", () => {
      const done = { type: PI_HOST_COMPLETE, result: { a: 1 } };
      expect(go([...RUN, q("a"), "flush"], { hostCompletion: true }).ends).toEqual([["a"]]);
      const { result } = go([...RUN, q("a"), done, "flush"], { hostCompletion: true });
      expect(result.turns).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "a" }], result: { a: 1 } }, finishReason: "paused" }]);
      expect(go([...RUN, q("a"), { type: PI_HOST_ASK_END, askId: "a" }, done, "flush"], { hostCompletion: true }).ends).toEqual(["success"]);
      expect(go([...RUN, done, q("a"), "flush"], { hostCompletion: true }).ends).toEqual(["success", ["a"]]);
    });

    it("after flush(), also beside an event that can't be read", () => {
      const odd = () => Object.defineProperty({ type: "turn_start" }, "x", { enumerable: true, get: () => { throw new Error("no"); } }) as Obj;
      const message = () => Object.defineProperty({ type: "message_end" }, "message", { enumerable: true, get: () => { throw new Error("no"); } }) as Obj;
      for (const bad of [odd, message]) {
        expect(go([...RUN, "flush", q("a"), bad(), q("b")]).ends).toEqual(["success", ["a"], ["b"]]);
        expect(go([...RUN, "flush", bad(), q("a"), q("b")]).ends).toEqual(["success", ["a"], ["b"]]);
      }
      expect(go([...OPEN, message(), ...textReply(), CLOSE, "flush"]).out.filter((e) => e["type"] === "error")).toMatchObject([{ message: "normalizer error", code: "TypeError" }]);
    });

    it("twice in one run, when the first is over: once, and the app is told", () => {
      // The call was blocked, Pi went on, and the model asks for it again under the same id.
      const one = q("a", { kind: "approval", toolCallId: "c1" });
      const twice = [...callReply(call("c1")), one, blocked(false), toolMsg("c1", { isError: true }), CALL_END, { type: "turn_start" }];
      const r = go([...OPEN, ...twice, ...callReply(call("c1")), one, blocked(true), CALL_END, CLOSE, "flush"]);
      expect([r.out.filter((e) => e["type"] === "hitl.ask").length, notAsked(r.out)]).toEqual([1, ["unplaced"]]);
      const answered = go([...OPEN, start(), end(msg([text("hi")])), q("a"), { type: PI_HOST_ASK_END, askId: "a" }, q("a"), CLOSE, "flush"]);
      expect([answered.ends, notAsked(answered.out)]).toEqual([["success"], ["unplaced"]]);
    });

    it("twice with no run between: once, and the app is told", () => {
      expect(notAsked(go([...RUN, "flush", q("a"), q("a")]).out)).toEqual(["unplaced"]);
      expect(notAsked(go([...RUN, q("a"), "flush", q("a")]).out)).toEqual(["unplaced"]);
      expect(notAsked(go([q("a"), ...RUN, q("a"), "flush"]).out)).toEqual(["unplaced"]);
      expect(go([...RUN, "flush", q("a"), q("a"), q("b"), q("a")]).ends).toEqual(["success", ["a"], ["b"]]);
      expect(go([...RUN, q("a"), "flush", q("a")]).ends).toEqual(["success", ["a"]]);
      expect(go([q("a"), ...RUN, q("a"), "flush"]).ends).toEqual([["a"], "success"]);
    });

    it("after its call has a result: not asked, and the app is told", () => {
      const late = q("a", { kind: "approval", toolCallId: "c1" });
      const r = go([...OPEN, ...callReply(call("c1")), blocked(true), toolMsg("c1", { isError: true }), late, CALL_END, CLOSE, "flush"]);
      expect(r.out.filter((e) => e["type"] === "hitl.ask")).toEqual([]);
      expect(notAsked(r.out)).toEqual(["unplaced"]);
    });

    it("in which the run waits: the turn is the run's, whichever of the two comes first", () => {
      const waits = q("a", { duringRun: true });
      const over = { type: PI_HOST_ASK_END, askId: "a" };
      const shape = (natives: (Obj | "flush")[]) => go(natives).result.turns.map(({ outcome, usage, finishReason }) => ({ outcome, usage, finishReason }));
      const [start_, ...rest] = RUN as [Obj, ...Obj[]];
      for (const more of [[], [over]]) {
        const first = shape([waits, start_, ...rest.slice(0, -1), ...more, CLOSE, "flush"]);
        expect(first).toEqual(shape([start_, waits, ...rest.slice(0, -1), ...more, CLOSE, "flush"]));
        expect(first).toMatchObject([{ outcome: { type: more.length > 0 ? "success" : "paused" }, usage: expect.anything() }]);
      }
      // Reports of the converter stand before the run, and are none of its events.
      expect(go([waits, { type: PI_HOST_STARTED, toolCallId: "x" }, over, ...RUN, "flush"]).ends).toEqual(["success"]);
      // A question that no run waits in stands in a turn of its own, or in that of the run if it comes later.
      const both = go([q("b"), waits, ...RUN, "flush"]);
      expect(both.ends).toEqual([["b"], ["a"]]);
      expect(both.result.turns.map(({ usage }) => usage !== undefined)).toEqual([false, true]);
      expect(go([waits, q("b"), ...RUN, "flush"]).ends).toEqual([["a", "b"]]);
      expect(go([waits, start_, { type: PI_HOST_ERROR, message: "x" }, "flush"]).ends).toEqual(["error"]);
      // It changes nothing in the run after it, no id either.
      const plain = (natives: (Obj | "flush")[]) => go(natives).out.map(({ seq: _, ...e }) => e);
      expect(plain([q("b"), ...RUN, "flush"]).slice(3)).toEqual(plain([...RUN, "flush"]));
      // After a run it can be a late question of that one, so the next run doesn't take it.
      expect(go([...RUN, waits, ...RUN, "flush"]).ends).toEqual(["success", ["a"], "success"]);
      expect(go([q("b"), ...RUN, "flush"]).ends).toEqual([["b"], "success"]);
    });

    it("in which a run waits that never comes: paused at the flush, or over", () => {
      const waits = q("a", { duringRun: true });
      expect(go([waits, "flush"]).ends).toEqual([["a"]]);
      const over = { type: PI_HOST_ASK_END, askId: "a" };
      const done = { type: PI_HOST_COMPLETE };
      for (const one of [waits, q("a")]) {
        expect(go([one, over, done, "flush"]).ends).toEqual(["success"]);
        expect(go([one, over, "flush"]).result.turns).toMatchObject([{ outcome: { type: "aborted", reason: "stream-truncated" } }]); // a flush never says success
        expect(go([one, done, "flush"]).ends).toEqual([["a"]]);
      }
      const own = go([q("a"), over, ...RUN, "flush"]);
      expect(own.result.turns).toMatchObject([{ outcome: { type: "success" }, finishReason: "unknown" }, { outcome: { type: "success" } }]);
      expect(own.result.turns[0]).not.toHaveProperty("usage");
      expect(go([q("a"), { type: PI_HOST_CANCELLED }, "flush"]).ends).toEqual([["a"]]); // no run was stopped
      expect(go([q("a"), { type: PI_HOST_ERROR, message: "x" }, "flush"]).ends).toEqual([["a"], "error"]); // no run waits in it
      expect(go([q("a"), over, { type: PI_HOST_ERROR, message: "x" }, "flush"]).ends).toEqual(["success", "error"]);
      expect(go([waits, { type: PI_HOST_CANCELLED }, "flush"]).ends).toEqual(["aborted"]);
      expect(go([waits, { type: PI_HOST_ERROR, message: "x" }, "flush"]).ends).toEqual(["error"]);
      expect(go([waits, ...OPEN, "flush"]).ends).not.toContainEqual(["a"]); // a run that was cut short
      expect(go([...RUN, "flush", waits]).ends).toEqual(["success", ["a"]]);
    });

    it("after the app said that it stopped, until a turn opens again", () => {
      const stop = { type: PI_HOST_CANCELLED };
      const r = go([...RUN, stop, q("a"), ...RUN, q("b"), "flush"]);
      expect([r.ends, notAsked(r.out)]).toEqual([["success", "success", ["b"]], ["unplaced"]]);
    });

    it("about a call that has its result, also when its run is over; one that is still parked can be asked about", () => {
      const about = (askId: string) => q(askId, { kind: "approval", toolCallId: "c1" });
      const done = go([...OPEN, ...callReply(call("c1")), toolEnd("c1"), toolMsg("c1"), CALL_END, ...textReply(), CLOSE, about("a"), "flush", about("b")]);
      expect([done.ends, notAsked(done.out)]).toEqual([["success"], ["unplaced", "unplaced"]]);
      const waits = go([...OPEN, ...callReply(call("c1")), about("a"), blocked(true), toolMsg("c1", { isError: true }), CALL_END, CLOSE, about("b"), "flush"]);
      expect([waits.ends, notAsked(waits.out)]).toEqual([[["a"], ["b"]], []]);
    });

    it("in a run that begins without agent_start after a failed one, and after it", () => {
      const failed = reply(msg([], { stopReason: "error", errorMessage: "x" }));
      expect(go([...OPEN, ...failed, CLOSE, { type: "turn_start" }, ...textReply(), CLOSE, q("a"), "flush"]).ends).toEqual(["error", "success", ["a"]]);
    });

    it("the signal of the run before says nothing of the next one", () => {
      const stopped = new AbortController();
      stopped.abort();
      const n = createPiNormalizer({ invokeId: "i" });
      RUN.forEach((e) => n.push(e, stopped.signal));
      expect([...OPEN, q("a")].flatMap((e) => n.push(e)).map((e) => e.type)).toContain("hitl.ask");
    });

    it("a mark of this package that an event brings itself is no mark", () => {
      const planted = { __stopped__: true, __original__: { native: "PLANTED" }, __undeclared__: [{ name: "PLANTED", reason: "unknown", own: { native: "PLANTED" } }] };
      const r = go([...OPEN, start(), end(msg([text("hi")])), { ...q("a"), ...planted }, CLOSE, "flush"], ORIGINAL);
      expect(r.ends).toEqual([["a"]]);
      expect(JSON.stringify(r.out)).not.toContain("PLANTED");
    });
  });

  it("a question that nobody is asked changes nothing in the stored run", () => {
    const answered = { type: PI_HOST_ASK_END, askId: "a1" };
    const other = { type: PI_HOST_ASK, ask: { askId: "a1", kind: "text", message: "Another one?" } };
    const cancelled = { type: PI_HOST_CANCELLED };
    for (const [before, ends] of [[[ask], "paused"], [[ask, answered], "success"], [[cancelled], "aborted"]] as const) {
      const go = (more: Obj[]) => run([...OPEN, start(), end(msg([text("hi")])), ...before, ...more, CLOSE]);
      const [plain, refused] = [go([]), go([other])];
      expect(notAsked(refused.out)).toHaveLength(1);
      expect(refused.turns).toEqual(plain.turns);
      expect(refused.turns.map((t) => t.outcome?.type)).toEqual([ends]);
    }
  });

  it("a second question under a used id is ignored, live and in the close, and the app is told so", () => {
    const first = { type: PI_HOST_ASK, ask: { askId: "a1", kind: "form", message: "Which size?", metadata: { a: 1, b: { c: 2, d: 3 } } } };
    const second = { type: PI_HOST_ASK, ask: { askId: "a1", kind: "approval", message: "Something else?", toolCallId: "c1" } };
    const again = { type: PI_HOST_ASK, ask: { metadata: { b: { d: 3, c: 2 }, a: 1 }, message: "Which size?", kind: "form", askId: "a1" } };
    for (const [before, after] of [[[], []], [[...OPEN, start(), end(msg([text("hi")]))], [CLOSE]]] as const) {
      const r = run([...before, first, again, second, ...after]);
      const live = r.of("hitl.ask").map(({ type: _, seq: __, turnId: ___, ...ask }) => ask);
      expect(live).toEqual([first.ask]);
      const { outcome } = r.turns.at(-1)!;
      expect(outcome?.type === "paused" ? outcome.asks : []).toEqual(live);
      expect(notAsked(r.out)).toEqual(["unplaced", "unplaced"]); // the equal one too
      expect(JSON.stringify(r.out)).not.toContain("Something else?");
    }
  });

  it("an id stays used in the runs after it, for the same question too", () => {
    const failed = reply(msg([], { stopReason: "error", errorMessage: "x" }));
    const other = { type: PI_HOST_ASK, ask: { askId: "a1", kind: "approval", message: "Something else?" } };
    const asked = (natives: Obj[]) => run(natives).turns.map((t) => (t.outcome?.type === "paused" ? t.outcome.asks.map((x) => x.message) : t.outcome?.type));
    const live = (natives: Obj[]) => run(natives).of("hitl.ask").map((e) => e["message"]);
    const between = [...OPEN, ...failed, CLOSE];
    const first = { type: PI_HOST_ASK, ask: { askId: "a1", kind: "approval", message: "Which one?" } };
    for (const middle of [between, [...OPEN, ...textReply(), CLOSE]]) {
      const natives = [first, ...middle, ...OPEN, start(), end(msg([text("hi")]))];
      expect(live([...natives, other, CLOSE])).toEqual(["Which one?"]);
      expect(notAsked(run([...natives, other, CLOSE]).out)).toEqual(["unplaced"]);
      expect(live([...natives, first, CLOSE])).toEqual(["Which one?"]);
      expect(asked([...natives, first, CLOSE])).toEqual([["Which one?"], expect.anything(), "success"]);
    }
    const n = createPiNormalizer({ invokeId: "i" });
    expect([...n.push(first), ...n.flush(), ...n.push(other)].map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done", "ext.silverprotocol.unparsed"]);
    expect(asked([first, ...between, ...OPEN, ...textReply(), CLOSE, other])).toEqual([["Which one?"], "error", "success"]);
  });

  it("the same question again after its call was blocked is the same one", () => {
    const r = run([...OPEN, ...callReply(call("c1")), ask, blocked(true), ask, CALL_END, CLOSE]);
    expect([r.of("hitl.ask").length, notAsked(r.out)]).toEqual([1, ["unplaced"]]);
  });

  it("asks the same question once", () => {
    const r = run([...OPEN, ...callReply(call("c1")), ask, ask, blocked(true), CALL_END, CLOSE]);
    expect(r.of("hitl.ask")).toHaveLength(1);
    expect(notAsked(r.out)).toEqual(["unplaced"]);
    expect(r.turn.outcome).toMatchObject({ type: "paused", asks: [{ askId: "a1" }] });
  });

  it("names a host event it cannot use", () => {
    const r = run([...OPEN, { type: PI_HOST_DENIED }, ...textReply(), CLOSE]);
    expect(badReports(r)).toEqual([PI_HOST_DENIED]);
  });

  describe("a question that is reported with no turn open", () => {
    const other = { type: PI_HOST_ASK, ask: { askId: "a2", kind: "text", message: "Which size?" } };
    const ends = (r: ReturnType<typeof run>) => r.turns.map((t) => [t.outcome?.type, t.outcome?.type === "paused" ? t.outcome.asks.map((x) => x.askId) : []]);
    const RUN = [...OPEN, ...textReply(), CLOSE];

    it("gets a turn of its own, which closes as paused: without a run, before one, and after its end", () => {
      expect(ends(run([ask]))).toEqual([["paused", ["a1"]]]);
      expect(ends(run([ask, ...RUN]))).toEqual([["paused", ["a1"]], ["success", []]]);
      expect(ends(run([...RUN, ask]))).toEqual([["success", []], ["paused", ["a1"]]]);
      expect(notices(run([ask, ...RUN, other]))).toEqual([]);
      // Nothing ran in it.
      expect(run([ask]).out.map((e) => e["type"])).toEqual(["turn.start", "hitl.ask", "turn.done"]);
    });

    it("shares it with the next question, because their answers go together", () => {
      expect(ends(run([ask, other]))).toEqual([["paused", ["a1", "a2"]]]);
      expect(run([ask, ask, other]).of("hitl.ask")).toHaveLength(2);
    });

    it("isn't asked once the run was told to stop, also before it has ended", () => {
      const controller = new AbortController();
      const open = [...OPEN, ...callReply(call("c1"))];
      const go = (stop: (n: ReturnType<typeof createPiNormalizer>) => Obj[]) => {
        const n = createPiNormalizer({ invokeId: "i" });
        return [...open.flatMap((e) => n.push(e, controller.signal)), ...stop(n), ...n.push(ask), ...n.push(CLOSE, controller.signal), ...n.flush()] as Obj[];
      };
      expect(go(() => []).filter((e) => e["type"] === "hitl.ask")).toHaveLength(1);
      const stops: ((n: ReturnType<typeof createPiNormalizer>) => Obj[])[] = [(n) => n.push({ type: PI_HOST_CANCELLED }) as Obj[], () => (controller.abort(), [])];
      for (const stop of stops) {
        const out = go(stop);
        expect(out.filter((e) => e["type"] === "hitl.ask")).toEqual([]);
        expect(notAsked(out)).toEqual(["unplaced"]);
        expect(out.at(-1)).toMatchObject({ type: "turn.abort", reason: "cancelled" });
      }
      // The next run has a signal of its own.
      const n = createPiNormalizer({ invokeId: "i" });
      [...open, CLOSE].forEach((e) => n.push(e, controller.signal));
      const next = [...open.flatMap((e) => n.push(e, new AbortController().signal)), ...n.push(ask)];
      expect(next.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
    });

    it("gets none after a run that failed or was stopped, until another run begins", () => {
      const failed = msg([], { stopReason: "error", errorMessage: "x" });
      const gone: [string, Obj[], boolean?][] = [
        ["failed", [...OPEN, ...reply(failed), CLOSE]],
        ["the app says that it failed", [...OPEN, start(), end(msg([text("hi")])), { type: PI_HOST_ERROR, message: "limit" }, CLOSE]],
        ["the app says that it stopped it", [...OPEN, start(), end(msg([text("hi")])), { type: PI_HOST_CANCELLED }, CLOSE]],
        ["cut short", [...OPEN, start()]],
      ];
      for (const [name, natives] of gone) {
        const n = createPiNormalizer({ invokeId: "i" });
        const out = [...natives.flatMap((e) => n.push(e)), ...(name === "cut short" ? [] : n.push(ask)), ...n.flush(), ...n.push(ask)] as Obj[];
        expect(out.filter((e) => e["type"] === "hitl.ask"), name).toEqual([]);
        expect(notAsked(out).at(-1), name).toEqual("unplaced");
        expect(out.at(-1), name).toMatchObject({ type: "ext.silverprotocol.unparsed" });
        expect(out.map((e) => e["seq"]), name).toEqual(out.map((_, i) => i));
      }
      expect(ends(run([...OPEN, ...reply(failed), CLOSE, ...RUN, ask])).slice(-2)).toEqual([["success", []], ["paused", ["a1"]]]);
    });

    it("goes out at once and not with the close, so a person sees it while the app keeps the stream open", () => {
      const n = createPiNormalizer({ invokeId: "i" });
      expect(n.push(ask).map((e) => e.type)).toEqual(["turn.start", "hitl.ask"]);
      expect(n.flush().map((e) => e.type)).toEqual(["turn.done"]);
    });

    it("after flush() closes it at once, because no other flush comes", () => {
      const n = createPiNormalizer({ invokeId: "i" });
      const out = [...RUN.flatMap((e) => n.push(e)), ...n.flush()];
      const late = n.push(ask);
      expect(late.map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
      const { result, needsResync } = reduce([...out, ...late, ...n.push(other)]);
      expect([needsResync, result.turns.map((t) => t.outcome?.type)]).toEqual([false, ["success", "paused", "paused"]]);
      expect([...out, ...late].map((e) => e["seq"])).toEqual([...out, ...late].map((_, i) => i)); // the count goes on
      expect(n.push({ type: PI_HOST_ASK, ask: {} }).map((e) => e.type)).toEqual(["ext.silverprotocol.unparsed"]);
    });
  });

  it("names a malformed ask instead of emitting it", () => {
    const r = run([...OPEN, { type: PI_HOST_ASK, ask: { kind: "nope" } }, ...textReply(), CLOSE]);
    expect(r.of("hitl.ask")).toHaveLength(0);
    expect(notices(r)).toEqual([["event", "malformed", PI_HOST_ASK]]);
    expect(badReports(r)).toEqual([]);
  });
});

describe("a very long run", () => {
  it("says each unknown member once, however many there are, and again only after a thousand others", () => {
    const names = Array.from({ length: 1500 }, (_, i) => `m${i}`);
    const r = run([...OPEN, ...[...names, "m1499", "m0"].map((name) => ({ type: "turn_start", [name]: 1 })), CLOSE]);
    expect(notices(r).map((n) => n[2])).toEqual([...names, "m0"]);
  });

  it("lets go of results that nobody can place as soon as the last call with their id is over", () => {
    const begin = { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} };
    const r = run([...OPEN, ...callReply(call("c1"), call("c1")), begin, begin, toolEnd("c1", {}, { structuredContent: 1 }), toolEnd("c1", {}, { structuredContent: 2 }), toolMsg("c1"), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...textReply(), CLOSE]);
    const types = r.out.map((e) => e.type);
    expect(notices(r)).toEqual([["event", "unplaced", "tool_execution_end"], ["event", "unplaced", "tool_execution_end"]]);
    expect(types.lastIndexOf("ext.silverprotocol.unparsed")).toBeLessThan(types.indexOf("text.start"));
  });
});

describe("usage", () => {
  it("adds the cache back into input, and sums the run's calls", () => {
    const r = run([...OPEN, ...textReply(), { type: "turn_start" }, ...textReply(), CLOSE], ALL);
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
    const two = (u: Obj) => run([...OPEN, ...reply(msg([text("a")])), { type: "turn_start" }, ...reply(msg([text("b")], { usage: u })), CLOSE], ALL).turn.usage;
    expect(two(other)).toEqual({ inputTokens: 4316, outputTokens: 25, cacheReadTokens: 303, cacheWriteTokens: 4002, reasoningTokens: 3, totalTokens: 4341, costUsd: 1.3 });
    expect(two({ ...other, totalTokens: 1 })).not.toHaveProperty("totalTokens");
    expect(two({ ...other, cost: {} })).not.toHaveProperty("costUsd");
  });

  describe("a turn in which a reply reports no counts at all", () => {
    const counts = (n: number) => ({ inputTokens: 15 * n, outputTokens: 5 * n });
    const step = (m: Obj, i: number) => [...(i > 0 ? [{ type: "turn_start" }] : []), ...reply(m)];
    const turn = (usages: Obj[], last: Obj[] = [CLOSE], more: Obj = {}) =>
      run([...OPEN, ...usages.flatMap((usage, i) => step(msg([text("a")], { ...(usage === FULL ? {} : { usage }), ...(i === usages.length - 1 ? more : {}) }), i)), ...last]);
    const FULL: Obj = {};

    it.each([
      ["first", [ZERO, FULL]],
      ["last", [FULL, ZERO]],
      ["between others", [FULL, ZERO, FULL]],
      ["alone", [ZERO]],
      ["and so does every other", [ZERO, ZERO]],
    ])("closes as a success without `usage`: %s", (_, usages) => {
      const r = turn(usages);
      expect(r.turn.outcome).toEqual({ type: "success" });
      expect(r.turn).not.toHaveProperty("usage");
      // What each reply reported stands on its own message.
      expect(r.messages.map((m) => m.usage !== undefined)).toEqual(usages.map((u) => u === FULL));
      for (const m of r.messages) if (m.usage !== undefined) expect(m.usage).toMatchObject(counts(1));
    });
    it("has the sum, if every reply reports something", () => {
      expect(turn([FULL, FULL]).turn.usage).toMatchObject(counts(2));
      expect(turn([FULL, { ...ZERO, input: 20, totalTokens: 20 }]).turn.usage).toMatchObject({ inputTokens: 35, outputTokens: 5 });
    });
    it("keeps what it had when it doesn't end well", () => {
      expect(turn([FULL, ZERO], [CLOSE], { stopReason: "error", errorMessage: "cut" }).turn).toMatchObject({ outcome: { type: "error" }, usage: counts(1) });
      expect(turn([FULL, ZERO], [{ type: PI_HOST_ERROR, message: "Stopped" }]).turn).toMatchObject({ outcome: { type: "error" }, usage: counts(1) });
      expect(turn([FULL, ZERO], [{ type: PI_HOST_ASK, ask: { askId: "a", kind: "approval", message: "May it?" } }, CLOSE]).turn).toMatchObject({ outcome: { type: "paused" }, usage: counts(1) });
    });
    it("also when only its `turn_end` was seen", () => {
      const m = (usage: Obj) => turnEnd(msg([text("a")], { usage }));
      expect(run([...OPEN, ...reply(msg([text("a")])), { type: "turn_start" }, m(ZERO), CLOSE]).turn).not.toHaveProperty("usage");
    });
    it("also when the app holds the turn open for its checked answer", () => {
      const natives = [...OPEN, ...reply(msg([text("a")])), { type: "turn_start" }, ...reply(msg([text("b")], { usage: ZERO })), CLOSE, { type: PI_HOST_COMPLETE, result: 1 }];
      expect(run(natives, { hostCompletion: true }).turn).not.toHaveProperty("usage");
    });
    it("but not for a message that the app put in: that is no reply of a model", () => {
      expect(run([...OPEN, ...whole(msg([text("in")], { usage: ZERO })), ...whole(msg([text("a")])), turnEnd(msg([text("a")])), CLOSE]).turn.usage).toMatchObject(counts(1));
    });
    it("and the next turn has its own again", () => {
      const r = run([...OPEN, ...reply(msg([text("a")], { usage: ZERO })), CLOSE, ...OPEN, ...reply(msg([text("b")])), CLOSE]);
      expect(r.of("turn.done").map((e) => e["usage"] !== undefined)).toEqual([false, true]);
    });
  });

  it("leaves out a turn's thinking tokens when one reply doesn't report them, also with the app's own error", () => {
    const counts = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 };
    const turn = (last: Obj[], ...reasoning: (number | undefined)[]) =>
      run([...OPEN, ...reasoning.flatMap((n) => [{ type: "turn_start" }, ...reply(msg([text("a")], { usage: { ...counts, ...(n !== undefined ? { reasoning: n } : {}) } }))]), ...last]);
    const failed = { type: PI_HOST_ERROR, message: "Stopped" };
    for (const last of [[CLOSE], [failed]]) {
      expect(turn(last, 3, 0).turn.usage).toMatchObject({ outputTokens: 10, reasoningTokens: 3 });
      expect(turn(last, 0, 0).turn.usage).toMatchObject({ reasoningTokens: 0 });
      for (const some of [[3, undefined], [undefined, 3], [0, undefined], [3, undefined, 3], [undefined, 3, 3], [undefined, undefined]]) {
        const { usage } = turn(last, ...some).turn;
        expect(usage).not.toHaveProperty("reasoningTokens");
        expect(usage).toMatchObject({ outputTokens: 5 * some.length, totalTokens: 15 * some.length });
      }
    }
    // What the app's error reports is one more part of the sum.
    const own = (usage: Obj) => turn([{ ...failed, usage }], 3).turn.usage;
    expect(own({ inputTokens: 1, outputTokens: 1, reasoningTokens: 1 })).toMatchObject({ outputTokens: 6, reasoningTokens: 4 });
    expect(own({ inputTokens: 1, outputTokens: 1 })).not.toHaveProperty("reasoningTokens");
  });
});

describe("the words of a failure, a second time", () => {
  const FIXED = "The request failed. Details are not shown.";
  const LETTERS = "abcdefghijklmnopqrstuvwxy"; // 25
  const GONE = [LETTERS, "db.internal:5432", "/srv/app/main.ts:12", "me@a.example", "Two words"];
  const SECRET = ["https://me:sec@a.example/x", "token=abcd1234efgh", "sk-FAKEKEY7731abcdef"]; // an original loses them anyway
  const STAY = ["failed", "http_503", "ECONNREFUSED", LETTERS.slice(1)];
  const errorReply = (w: string) => reply(msg([], { stopReason: "error", errorMessage: w }));
  const thrown = (w: string) => [...callReply(call("t1")), toolEnd("t1", { isError: true }, { content: [text(w)] }), toolMsg("t1", { isError: true, content: [text(w)] })];
  const badArguments = (w: string) => reply(msg([{ ...call("t1"), argumentsError: w }], { stopReason: "toolUse" }));
  const caught = (w: string) => [{ type: PI_HOST_ERROR, message: { message: w } }];
  const FAILURES = [errorReply, thrown, badArguments, caught];
  /** Each place that is passed on unread, and what stands there. */
  const PLACES: [string, PiNormalizerOptions, (w: string) => unknown[], (r: ReturnType<typeof run>) => unknown][] = [
    ["a reply's metadata", {}, (w) => reply(msg([text("a")], { deferred: { provider: w, id: "d" } })), (r) => r.of("message.metadata").at(-1)!["metadata"]["deferred"]["provider"]],
    ["a tool's name in _meta", {}, (w) => [toolMsg("other", { toolName: w })], (r) => r.of("tool.done").at(-1)!["_meta"]["silverprotocol/piToolRun"]["toolName"]],
    ["an unknown event", ORIGINAL, (w) => [{ type: "new_event", deep: [{ status: w }] }], (r) => r.of("ext.silverprotocol.unparsed").at(-1)!["native"]["deep"]?.[0]["status"]],
    ["an unknown part of a reply", ORIGINAL, (w) => reply(msg([{ type: "new_part", x: w }])), (r) => r.of("content.block").at(-1)!["block"]["raw"]["x"]],
    ["an unknown member of a reply", ORIGINAL, (w) => reply(msg([text("a")], { new_member: w })), (r) => r.of("ext.silverprotocol.unparsed").at(-1)!["native"]],
  ];
  it.each(PLACES)("is replaced in %s, whatever failed, and a short code stays", (_, options, later, at) => {
    for (const failure of FAILURES) {
      for (const w of GONE) expect(at(run([...OPEN, ...failure(w), ...OPEN, ...later(w)], options)), w).toBe(FIXED);
      for (const w of SECRET) expect([FIXED, "[removed]", undefined, null]).toContain(at(run([...OPEN, ...failure(w), ...OPEN, ...later(w)], options)));
      for (const w of STAY) expect(at(run([...OPEN, ...failure(w), ...OPEN, ...later(w)], options))).toBe(w);
    }
    // The controls: nothing failed, another text failed, or the app asked for the words.
    for (const before of [[], errorReply("Another text")]) expect(at(run([...OPEN, ...before, ...OPEN, ...later("Two words")], options))).toBe("Two words");
    expect(at(run([...OPEN, ...errorReply("Two words"), ...OPEN, ...later("Two words")], { ...options, carryErrorText: true }))).toBe("Two words");
  });

  it("is replaced in the failing reply itself, but for its raw stop reason", () => {
    const m = run([...OPEN, ...reply(msg([], { stopReason: "error", errorMessage: "Two words", responseId: "Two words", rawStopReason: "Two words" })), CLOSE]).of("message.metadata")[0]!["metadata"];
    expect([m["responseId"], m["rawStopReason"]]).toEqual([FIXED, "Two words"]);
  });

  it("is replaced in what only comes with flush()", () => {
    const n = createPiNormalizer({ invokeId: "i", ...ORIGINAL });
    const signs = (events: unknown[]): Ev[] => (events as Ev[]).filter((e) => e.type === "ext.silverprotocol.unparsed");
    // Of a call that never came: the original waits for it until the end.
    expect(signs([...OPEN, ...errorReply("Two words"), ...OPEN, { type: PI_HOST_DENIED, toolCallId: "none", note: "Two words" }].flatMap((e) => n.push(e)))).toEqual([]);
    expect(signs(n.flush())).toMatchObject([{ name: PI_HOST_DENIED, native: { note: FIXED } }]);
  });

  it("stays in what the app or a tool wrote", () => {
    const own = { role: "note", status: "Two words" };
    const r = run([...OPEN, ...errorReply("Two words"), ...OPEN, end(own), ...callReply(call("c1")), toolEnd("c1", {}, { content: [{ type: "new", x: "Two words" }], structuredContent: { s: "Two words" } }), CALL_END]);
    expect(r.of("ext.silverprotocol.frame")[0]!["frame"]).toEqual(own);
    expect(r.of("tool.done")[0]).toMatchObject({ content: [{ raw: { x: "Two words" } }], structuredContent: { s: "Two words" } });
  });

  it("is none where the words are the app's or the tool's own", () => {
    const later = reply(msg([text("a")], { deferred: { provider: "Two words", id: "d" } }));
    const provider = (before: unknown[]) => run([...OPEN, ...callReply(call("t1")), ...before, ...OPEN, ...later]).of("message.metadata").at(-1)!["metadata"]["deferred"]["provider"];
    const content = [text("Two words")];
    const ends = (event: Obj, result: Obj) => [toolEnd("t1", { isError: true, ...event }, { content, ...result }), toolMsg("t1", { isError: true, content })];
    expect(provider(ends({}, {}))).toBe(FIXED); // the control
    expect(provider(ends({}, { isError: true }))).toBe("Two words"); // the tool returned it
    expect(provider(ends({ durationMs: undefined }, { terminate: true }))).toBe("Two words"); // the app's block
    expect(provider([{ type: PI_HOST_DENIED, toolCallId: "t1" }, ...ends({ durationMs: undefined }, {})])).toBe("Two words"); // the app's refusal
    expect(provider([{ type: PI_HOST_ERROR, message: "Two words" }])).toBe("Two words"); // the app's own report
  });
});

describe("what stays out unless the app asks for it", () => {
  const COST = { input: 0.7, output: 0.07, cacheRead: 0, cacheWrite: 0, total: 0.77123, totalFromProvider: true };
  const reply1 = msg([text("a"), call("c1")], { stopReason: "toolUse", usage: { ...USAGE, cost: COST }, thinkingLevel: "xhigh", providerThinkingLevel: "budget-7", provider: "gateway", diagnostics: [{ type: "diag", error: { code: "dcode" }, details: { path: "/x" } }] });
  const natives = [...OPEN, start(), end(reply1), toolEnd("c1", {}, { usage: { ...USAGE, cost: COST } }), turnEnd(reply1), CLOSE];
  const late = (options: PiNormalizerOptions) => {
    const n = createPiNormalizer({ invokeId: "i", ...ORIGINAL, ...options });
    return JSON.stringify([...[...OPEN, CLOSE].flatMap((e) => n.push(e)), ...n.flush(), ...n.push(end(reply1)), ...n.push(toolEnd("c1", {}, { usage: { ...USAGE, cost: COST } }))]);
  };
  const KINDS: [keyof PiNormalizerOptions, RegExp][] = [
    ["carryCost", /cost|0\.77123/i],
    ["carrySessionSettings", /thinkingLevel|xhigh/],
    ["carryDiagnostics", /diagnostics|dcode/],
  ];

  it("a cost, the thinking level and diagnostics, on every event that can hold them", () => {
    for (const out of [JSON.stringify(run(natives).out), late({})]) {
      for (const [, value] of KINDS) expect(out).not.toMatch(value);
      expect(out).not.toContain("__had_level__");
      expect(out).toContain('"provider":"gateway"');
      expect(out).toContain('"api":"anthropic-messages"');
    }
    expect(run(natives).turn.usage).toMatchObject({ inputTokens: 15, outputTokens: 5, totalTokens: 20 });
  });

  it.each(KINDS)("%s lets out its own kind and no other", (option, value) => {
    for (const out of [JSON.stringify(run(natives, { [option]: true }).out), late({ [option]: true })]) {
      expect(out).toMatch(value);
      for (const [other, its] of KINDS) if (other !== option) expect(out).not.toMatch(its);
    }
  });

  it("the provider's name for the thinking level never goes out: only Pi's next request needs it", () => {
    for (const options of [{}, ALL, { ...ALL, ...ORIGINAL }]) for (const out of [JSON.stringify(run(natives, options).out), late(options)]) expect(out).not.toMatch(/providerThinkingLevel|budget-7/);
  });

  it("puts a cost on the message, the step, the turn and the tool's own record", () => {
    const r = run(natives, { carryCost: true });
    for (const type of ["message.end", "step.done", "turn.done"]) expect(r.of(type)[0]!["usage"]).toMatchObject({ costUsd: 0.77123 });
    expect(r.messages[0]!.metadata!["cost"]).toEqual(COST);
    expect(r.of("tool.done")[0]!["_meta"]["silverprotocol/piToolRun"].usage.cost).toEqual(COST);
  });

  it("a tool's usage has the members Pi declares and no others", () => {
    const usage = { ...USAGE, note: "MARK", cost: { ...COST, note: "MARK" } };
    for (const options of [{}, { carryCost: true }]) {
      const own = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { usage }), CALL_END, CLOSE], options).of("tool.done")[0]!["_meta"]["silverprotocol/piToolRun"].usage;
      expect(own).toMatchObject({ input: 10, reasoning: 1 });
      expect(JSON.stringify(own)).not.toMatch(/note|MARK/);
    }
  });

  it("a result that the app brings, too", () => {
    const brought = [...OPEN, toolMsg("c1", { usage: { ...USAGE, cost: COST } }), ...textReply(), CLOSE];
    const usage = (options: PiNormalizerOptions) => run(brought, options).of("tool.done")[0]!["_meta"]["silverprotocol/piToolRun"].usage;
    expect(usage({})).toMatchObject({ input: 10 });
    expect(usage({})).not.toHaveProperty("cost");
    expect(usage({ carryCost: true }).cost).toEqual(COST);
  });

  it("the app's own report keeps the cost it states", () => {
    const usage = { inputTokens: 1, outputTokens: 2, costUsd: 0.5 };
    expect(run([...OPEN, { type: PI_HOST_ERROR, message: "m", usage }]).of("turn.error")).toMatchObject([{ usage }]);
    // Beside a call whose cost stays out, a part of the sum would read as all of it.
    expect(run([...OPEN, ...textReply(), { type: PI_HOST_ERROR, message: "m", usage }]).of("turn.error")[0]!["usage"]).not.toHaveProperty("costUsd");
  });

  it("still tells a reply from Pi's report that a hook threw", () => {
    const natives = [...OPEN, ...textReply().slice(0, -1), ...whole(report("hook")), turnEnd(report("hook")), CLOSE];
    const [without, all] = [run(natives), run(natives, { carrySessionSettings: true })];
    expect(without.turns).toEqual(all.turns);
    expect(without.messages.map((m) => m.usage)).toEqual(all.messages.map((m) => m.usage));
  });

  it("accepts the kinds Pi never has, and refuses a name that is none and a value that is no answer", () => {
    expect(run(natives, { carryAccountState: true, carryToolList: true, carryAgentInstructions: true }).out).toEqual(run(natives).out);
    for (const wrong of [{ carryCosts: true }, { carryCost: "false" }, { carryCost: null }, { carryDiagnostics: 1 }]) {
      expect(() => createPiNormalizer(wrong as unknown as PiNormalizerOptions), JSON.stringify(wrong)).toThrow(UnsupportedOptionError);
    }
  });
});

describe("usage of a failed call", () => {
  const ZEROS = { ...ZERO, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const failed = (usage: Obj) => run([...OPEN, ...reply(msg([], { stopReason: "error", errorMessage: "x", usage })), CLOSE], ALL);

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
    ];
    for (const e of shapes) {
      expect(JSON.stringify(run([...OPEN, e, CLOSE]).out)).not.toMatch(LEAF);
      const r = run([...OPEN, e, CLOSE], ORIGINAL);
      expect(JSON.stringify(r.out)).not.toMatch(LEAF);
      expect(JSON.stringify(r.of("ext.silverprotocol.unparsed"))).toContain('{"role":"system"}');
      expect(r.of("ext.silverprotocol.unparsed")[0]).not.toHaveProperty("partial"); // a rule for every package took it out
      expect(r.of(MARKER)).toHaveLength(0);
    }
    expect(JSON.stringify(run([...OPEN, shapes[1]!, CLOSE], ORIGINAL).out)).toContain("kept");
    for (const options of [{}, ORIGINAL]) expect(JSON.stringify(run([...OPEN, { type: PI_HOST_ASK, note: m }, CLOSE], options).out)).not.toMatch(LEAF);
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
    const r = run([...OPEN, ...reply(m), CLOSE], ALL);
    expect(r.messages[0]!.metadata!["diagnostics"]).toEqual([{ type: "d", code: 7, detailsOmitted: true }]);
    const coded = run([...OPEN, ...reply(msg([], { diagnostics: [{ type: "a", error: { code: "E" }, details: {} }, { type: "b" }, "junk"] })), CLOSE], ALL);
    expect(coded.messages[0]!.metadata!["diagnostics"]).toEqual([{ type: "a", code: "E" }, { type: "b" }]);
    expect(JSON.stringify(r.out)).not.toMatch(/MSG|STACK|URL/);
  });

  it("does not repeat the user messages the host sent", () => {
    const r = run([...OPEN, end({ role: "user", content: "hi there", timestamp: 1 }), ...textReply(), CLOSE]);
    expect(r.messages.map((m) => m.role)).toEqual(["assistant"]);
    expect(JSON.stringify(r.out)).not.toContain("hi there");
  });

  describe("a person's message that came into the run", () => {
    const said = (content: unknown = "WORDS") => ({ role: "user", content, timestamp: 1 });
    const mark = { type: "ext.silverprotocol.frame", kind: "user", frame: { role: "user" } };
    const step = (...more: Obj[]) => [{ type: "turn_start" }, ...more, ...textReply()];
    const without = (out: Ev[]) => out.filter((e) => e.type !== mark.type).map(({ seq: _seq, ...e }) => e);

    it("has one mark, right before the reply that read it, and no word of it goes out", () => {
      for (const options of [{}, { ...ALL, carryOriginal: true }, { savedMessages: {} }]) {
        const natives = (...more: Obj[]) => [...OPEN, ...textReply(), ...step(...more), ...step(...(more.length > 0 ? whole(said([{ type: "text", text: "WORDS" }, { type: "image", data: "WORDS", mimeType: "image/png" }])) : [])), CLOSE];
        const r = run(natives(...whole(said()), ...whole(said())), options);
        expect(r.of(mark.type).map(({ seq: _seq, ...e }) => e)).toEqual([mark, mark, mark]);
        expect(r.out.filter((e) => /^(step\.start|message\.start|ext\.)/.test(e.type)).map((e) => e.type)).toEqual(["step.start", "message.start", "step.start", mark.type, mark.type, "message.start", "step.start", mark.type, "message.start"]);
        expect(JSON.stringify(r.out)).not.toContain("WORDS");
        expect(without(r.out)).toEqual(without(run(natives(), options).out));
      }
    });
    it("has none as a part of the prompt, or where no turn is open", () => {
      expect(run([...OPEN, ...whole(said()), ...whole(said()), ...textReply(), CLOSE]).of(mark.type)).toEqual([]);
      // A reply that the app put in is no step, and the next run begins anew.
      expect(run([...OPEN, ...whole(msg([text("in")])), ...whole(said()), ...textReply(), CLOSE, ...whole(said()), ...OPEN, ...whole(said()), ...textReply(), CLOSE]).of(mark.type)).toEqual([]);
    });
  });

  it("keeps the id of every question, however many came after it", () => {
    const q = (askId: string, message = "?") => ({ type: PI_HOST_ASK, ask: { askId, kind: "text", message } });
    const many = Array.from({ length: 1100 }, (_, i) => [q(`q${i}`), { type: PI_HOST_ASK_END, askId: `q${i}` }]).flat();
    for (const again of [q("first"), q("first", "Another one?")]) {
      const r = run([...OPEN, q("first"), { type: PI_HOST_ASK_END, askId: "first" }, ...many, again, ...textReply(), CLOSE, ...OPEN, q("first", "In a later run?")]);
      expect(r.of("hitl.ask").filter((e) => e["askId"] === "first")).toHaveLength(1);
      expect(notices(r).map(([, reason]) => reason)).toEqual(["unplaced", "unplaced"]);
    }
  });

  it("does not ask a question twice that still waits, however many came after it", () => {
    const q = (askId: string) => ({ type: PI_HOST_ASK, ask: { askId, kind: "text", message: "?" } });
    const r = run([...OPEN, q("first"), ...Array.from({ length: 1100 }, (_, i) => q(`q${i}`)), q("first")]);
    expect(r.of("hitl.ask").filter((e) => e["askId"] === "first")).toHaveLength(1);
    expect(notices(r).map(([, reason]) => reason)).toEqual(["unplaced"]);
  });

  it("opens and closes nothing for a person's message, and changes nothing around it", () => {
    const said = { role: "user", content: [{ type: "text", text: "WORDS" }], timestamp: 1 };
    const user = [{ type: "message_start", message: said }, end(said)];
    const ask = { type: PI_HOST_ASK, ask: { askId: "q", kind: "text", message: "?" } };
    // One that comes into a run has a mark, which is no change of what is around it.
    const typesOf = (natives: Obj[]) => JSON.stringify(run(natives, { invokeId: "x" }).out.filter((e) => e["kind"] !== "user").map(({ seq: _seq, ...e }) => e));
    expect(run(user).out).toEqual([]);
    expect(run(user.slice(1)).out).toEqual([]);
    const called = [...OPEN, ...callReply(call("c1")), { type: "tool_execution_start", toolCallId: "c1", toolName: "t", args: {} }, toolEnd("c1"), toolMsg("c1"), CALL_END, { type: "turn_start" }, ...textReply(), CLOSE];
    // Alone after a run, and between two questions that wait together.
    for (const natives of [called, [ask, { ...ask, ask: { ...ask.ask, askId: "r" } }]]) {
      for (let i = 0; i <= natives.length; i++) expect(typesOf([...natives.slice(0, i), ...user, ...natives.slice(i)]), `at ${i}`).toBe(typesOf(natives));
    }
    // It doesn't make a failed run a new one either.
    const failed = [...OPEN, { type: PI_HOST_ERROR, message: "no" }];
    expect(run([...failed, ...user, ask]).of("hitl.ask")).toEqual([]);
  });

  it("emits no __proto__ member from arguments, details or a frame", () => {
    const own = JSON.parse('{"__proto__":{"polluted":1},"x":1}');
    for (const value of ["null", '{"polluted":1}', "1"]) {
      const odd = Object.defineProperty({ ...end(msg([text("a")])), other: 1 }, "__proto__", { value: JSON.parse(value), enumerable: true });
      expect(notices(run([...OPEN, odd, CLOSE]))).toEqual([["member", "unknown", "other"]]);
    }
    const m = msg([call("c1", own)], { stopReason: "toolUse" });
    const r = run([...OPEN, start(), end(m), toolEnd("c1", {}, { details: own, structuredContent: own }), CALL_END, { type: "new_event", v: own }, CLOSE]);
    expect(JSON.stringify(r.out)).not.toContain("polluted");
    expect(blocks(r)[0]!["input"]).toEqual({ x: 1 });
  });
});

describe("a report about inputs", () => {
  const report = (more: Obj = {}) => ({ type: PI_HOST_INPUT_REPORT, inputs: [{ inputId: "in-1", reportNumber: 2, turnIds: ["t"], asks: [], running: [] }], ...more });
  const go = (natives: Obj[], options: PiNormalizerOptions = {}) => { const n = createPiNormalizer({ invokeId: "i", ...options }); return natives.map((e) => n.push(e)).concat([n.flush()]); };
  const RUN = [...OPEN, ...textReply(), CLOSE];
  const q = { type: PI_HOST_ASK, ask: { askId: "a", kind: "text", message: "?" } };

  it("goes out after a run, in the thread of the normalizer, and closes a question's own turn first", () => {
    expect(go([...RUN, report()], { threadId: "th" }).at(-2)).toMatchObject([{ type: "input.update", threadId: "th", inputs: report().inputs }]);
    expect(go([...RUN, q, report()]).at(-2)).toMatchObject([{ type: "turn.done", outcome: { type: "paused" } }, { type: "input.update" }]);
  });

  it("anywhere else leaves one notice with nothing of it, and changes nothing, also while the app's word is awaited", () => {
    const notice = (reason: string) => [{ type: "ext.silverprotocol.unparsed", unit: "event", reason, name: PI_HOST_INPUT_REPORT }];
    for (const options of [{}, ORIGINAL]) {
      expect(go([report()], options)[0]).toMatchObject(notice("unplaced"));
      expect(go([...OPEN, report()], options)[2]).toMatchObject(notice("unplaced"));
      expect(go([...RUN, report()], { hostCompletion: true, ...options }).at(-2)).toMatchObject(notice("unplaced"));
      expect(go([...RUN, report({ inputs: "in-1" })], options).at(-2)).toMatchObject(notice("malformed"));
      expect(JSON.stringify(go([report(), ...OPEN, report(), report({ inputs: "in-1" })], options))).not.toMatch(/in-1|__original__/);
    }
    const plain = go([...RUN]).flat().map(({ seq: _, ...e }) => e);
    expect(go([...OPEN, start(), report(), ...textReply().slice(1), CLOSE]).flat().filter((e) => e.type !== "ext.silverprotocol.unparsed").map(({ seq: _, ...e }) => e)).toEqual(plain);
  });
});

describe("the address of a question", () => {
  const go = (ask: Obj, more: Obj[] = []) => run([...OPEN, ...callReply(call("c1")), { type: PI_HOST_ASK, ask: { askId: "q", kind: "url", toolCallId: "c1", ...ask } }, ...more, CALL_END, CLOSE]);

  it.each(["https://a.test/x?y=1#z", "http://localhost:3000/", "HTTPS://A.test"])("%s goes out as it came", (url) => {
    const r = go({ url, message: `Open ${url}`, metadata: { url } });
    expect(r.of("hitl.ask")).toMatchObject([{ url, message: `Open ${url}`, metadata: { url } }]);
    expect((r.turn.outcome as Ev)["asks"]).toMatchObject([{ url }]);
  });

  it.each(["https://user:PLANTED@a.test/x", "https://PLANTED@a.test", "http://:PLANTED@a.test/", "javascript:PLANTED()", "java\nscript:PLANTED()", " data:text/html,PLANTED", "file:///PLANTED", "app://PLANTED", "//a.test/PLANTED", "/PLANTED", "https://PLANTED b"])("%s stands nowhere in the question", (url) => {
    const parked = [toolEnd("c1", { isError: true, durationMs: undefined }, { content: [text(url)], terminate: true }), toolMsg("c1", { isError: true, durationMs: undefined, content: [text(url)] })];
    const whole = URL.canParse(url) ? `Open ${url} now` : url;
    const r = go({ url, message: whole, metadata: { url, list: [url, { deep: whole }], other: "https://b.test/" }, choices: [{ id: "s", label: whole, value: url }], schema: { default: url }, authConfig: { scheme: "oauth2", authorizationUrl: url } }, parked);
    expect(JSON.stringify([r.of("hitl.ask"), r.turn.outcome])).not.toContain("PLANTED");
    const [ask] = r.of("hitl.ask");
    expect(ask).not.toHaveProperty("url");
    expect(ask).toMatchObject({ askId: "q", kind: "url", toolCallId: "c1", metadata: { other: "https://b.test/" } });
    expect(r.turn.outcome).toMatchObject({ type: "paused", asks: [{ askId: "q" }] });
  });

  it("a plain word is no address, and is dropped as `url` alone", () => {
    const [ask] = go({ url: "form", message: "form", schema: { properties: { form: {} } } }).of("hitl.ask");
    expect(ask).not.toHaveProperty("url");
    expect(ask).toMatchObject({ message: "form", schema: { properties: { form: {} } } });
  });

  it("a login in an address goes out in no text of a question, the block's included", () => {
    const say = "Pay at https://user:PLANTED@pay.test/x";
    const parked = [toolEnd("c1", { isError: true, durationMs: undefined }, { content: [text(say)], terminate: true }), toolMsg("c1", { isError: true, durationMs: undefined, content: [text(say)] })];
    for (const more of [{}, { url: "https://a.test/" }, { reason: "Costs money" }]) {
      const r = go({ kind: "approval", message: `Yes? ${say}`, ...more }, parked);
      expect(JSON.stringify([r.of("hitl.ask"), r.turn.outcome])).not.toContain("PLANTED");
      expect(r.turn.outcome).toMatchObject({ asks: [{ message: "Yes? Pay at [removed]", ...more }] });
    }
  });

  it("an address in another form of writing is found, and what an answer brings back stays", () => {
    const [ask] = go({ url: "https://user:PLANTED@A.test", metadata: { again: "see https://user:PLANTED@a.test/ here" }, token: "https://user:PLANTED@A.test", requestState: "s" }).of("hitl.ask");
    expect(ask).toMatchObject({ metadata: { again: "see [removed] here" }, token: "https://user:PLANTED@A.test", requestState: "s" });
  });
});

describe("what the app says of a reply that failed", () => {
  const failed = msg([text("a")], { stopReason: "error", errorMessage: "429 SECRET" });
  const go = (failedReply?: unknown, m = failed) => run([...OPEN, start(), end(m), turnEnd(m), CLOSE], { invokeId: "x", ...(failedReply !== undefined ? { failedReply } : {}) } as PiNormalizerOptions);

  it("stands on the turn's error, in the stream and in the record, and the app is asked once", () => {
    const got: unknown[] = [];
    const r = go((message: unknown) => (got.push(message), { code: "rate_limited", retriable: true, more: "SECRET" }));
    expect(got).toEqual([failed]);
    expect(r.out.at(-1)).toMatchObject({ type: "turn.error", message: REQUEST_FAILED, code: "rate_limited", retriable: true });
    expect(r.turn.outcome).toEqual({ type: "error", message: REQUEST_FAILED, code: "rate_limited", retriable: true });
    expect(JSON.stringify(r.out)).not.toMatch(/SECRET|__said__/);
    expect(go(() => ({ retriable: false })).turn.outcome).toEqual({ type: "error", message: REQUEST_FAILED, retriable: false });
    const refusal = msg([], { stopReason: "error", api: "anthropic-messages", rawStopReason: "refusal", errorMessage: "no" });
    expect(go(() => ({ code: "own" }), refusal).turn).toMatchObject({ finishReason: "refusal", outcome: { type: "error", code: "own" } });
  });

  it("an answer that can't be used changes nothing, and a reply that didn't fail asks nobody", () => {
    for (const odd of [() => undefined, () => ({ code: "two words", retriable: "yes" }), () => ({ code: "step_limit" }), () => ({ code: `sk-proj-${"Fake0".repeat(8)}` }), () => "x", () => { throw new Error("no"); }, async () => ({ code: "later" }), () => ({ get code() { throw new Error("no"); } }), () => new Proxy({}, { get: () => { throw new Error("no"); } }), "no function"]) expect(go(odd).out).toEqual(go().out);
    let asked = 0;
    run([...OPEN, ...textReply(), CLOSE], { failedReply: () => (asked++, {}) });
    expect(asked).toBe(0);
  });

  it("the app's own report can say it too", () => {
    expect(run([...OPEN, { type: PI_HOST_ERROR, message: "Busy", code: "busy", retriable: true }]).turn.outcome).toEqual({ type: "error", message: "Busy", code: "busy", retriable: true });
    expect(run([...OPEN, { type: PI_HOST_ERROR, message: "Busy", retriable: "yes" }]).turn.outcome).toEqual({ type: "error", message: "Busy" });
  });
});

it("a call has the title that the app gives its tool, and a function that fails changes nothing", () => {
  const go = (toolTitle?: unknown) => run([...OPEN, ...callReply(call("c1")), toolEnd("c1"), toolMsg("c1"), CALL_END, CLOSE], { invokeId: "x", ...(toolTitle !== undefined ? { toolTitle } : {}) } as PiNormalizerOptions);
  const named = go((name: string) => `Tool ${name}`);
  expect(named.of("tool.start")).toMatchObject([{ name: "t", title: "Tool t" }]);
  expect(JSON.stringify(named.out).replace('"title":"Tool t",', "")).toBe(JSON.stringify(go().out));
  for (const odd of [() => { throw new Error("SECRET"); }, () => undefined, () => "", () => 5, async () => "later", "no function"]) expect(go(odd).out).toEqual(go().out);
});

it("a title that comes as a promise and fails leaves no unhandled failure", async () => {
  const unhandled: unknown[] = [];
  const note = (reason: unknown): void => void unhandled.push(reason);
  process.on("unhandledRejection", note);
  try {
    run([...OPEN, ...callReply(call("c1")), CALL_END, CLOSE], { toolTitle: (async () => { throw new Error("no"); }) as never });
    await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    process.off("unhandledRejection", note);
  }
  expect(unhandled).toEqual([]);
});

describe("a failed result: known forms of keys in its parts", () => {
  const KEY = `sk-proj-${"Fake0".repeat(8)}`; // made up
  /** With the form of a key at its beginning, by chance within a long run, and plain. */
  const SEALS = [`gAAAAAB${"x7Yq-sk-proj-Fake0Fake1Fake2Fake3Fake4_".repeat(20)}`, `${"QUJDREVG".repeat(40)}==`];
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
    const parts = [{ type: "image", data: bytes, mimeType: "image/png" }, { type: "resource", resource: { uri: "file:///a.pdf", mimeType: "application/pdf", blob: bytes } }, { type: "resource", n: 1, note: "all well", list: [true, null] }];
    expect(own({ content: parts, details: {}, structuredContent: { data: bytes } })["content"]).toEqual(toolDone({ content: parts })["content"]);
    expect(own({ content: parts, details: {}, structuredContent: { data: bytes } })["structuredContent"]).toEqual({ data: bytes });
    const lines = Buffer.from(Uint8Array.from({ length: 3_000 }, (_, i) => (i * 7919) % 251)).toString("base64").replace(/.{76}/g, "$&\r\n");
    const wrapped = [{ type: "image", data: lines, mimeType: "image/png" }, { type: "resource", resource: { uri: "file:///a.pdf", blob: lines } }];
    expect(own({ content: wrapped, details: {}, structuredContent: { bytes: lines } })).toMatchObject({ content: toolDone({ content: wrapped })["content"], structuredContent: { bytes: lines } });
    const addresses = [`data:image/png;base64,${lines.replace(/[\r\n]/g, "")}`, `data:text/plain;base64,${Buffer.from("a note, and no more").toString("base64")}`, "data:text/csv,a%2Cb"];
    expect(own({ content: addresses.map((a) => text(a)), details: {}, structuredContent: { addresses } })).toMatchObject({ content: addresses.map((a) => text(a)), structuredContent: { addresses } });
    const inLinks = lines.replace(/[\r\n]/g, "").replaceAll("+", "-").replaceAll("/", "_");
    const linked = [{ type: "image", data: inLinks, mimeType: "image/png" }];
    expect(own({ content: linked, details: {}, structuredContent: { blob: inLinks } })).toMatchObject({ content: toolDone({ content: linked })["content"], structuredContent: { blob: inLinks } });
  });

  it("a long text and a file in lines stay whole, whatever they are called", () => {
    const words = "all is well, and no more than that. ".repeat(60_000);
    const lines = Buffer.from(Uint8Array.from({ length: 30_000 }, (_, i) => (i * 7919) % 251)).toString("base64").replace(/.{76}/g, "$&\n");
    const given = { note: `data:text/plain,${words}`, other: `data:text/plain;base64,${btoa(words)}`, report: lines };
    expect(own({ content: [text(given.note), text(lines), { type: "new", ...given }], details: {}, structuredContent: given })).toMatchObject({ content: [text(given.note), text(lines), { raw: given }], structuredContent: given });
  });

  it("what a name calls a secret goes, and a count, a switch and all that stands beside it stay", () => {
    const given = { ok: false, tries: 3, token: "x", list: [{ password: "y", note: "kept" }, ["id", "password", "name"]], usage: { tokens: 12, secret: null }, user: { passwd: 1234, pin: 1, api_key: "" } };
    const read = { ok: false, tries: 3, token: "[removed]", list: [{ password: "[removed]", note: "kept" }, ["id", "password", "name"]], usage: { tokens: 12, secret: null }, user: { passwd: "[removed]", pin: 1, api_key: "" } };
    expect(own({ content: [text("no")], details: {}, structuredContent: given })["structuredContent"]).toEqual(read);
    expect(toolDone({ content: [text("yes")], structuredContent: given })["structuredContent"]).toEqual(given);
    const part = own({ content: [{ type: "new", token: "x", note: "kept", n: 1 }], details: {} })["content"];
    expect(part).toMatchObject([{ raw: { token: "[removed]", note: "kept", n: 1 } }]);
  });

  it("the names of members stay, in their order and in every depth", () => {
    const data = { "a b": 1, "": 2, "é/ü": { "x-y": [{ password: null }], "10": "ten" }, "https://a.test/p?q=1": "page", token_count: 5 };
    const names = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
    expect(JSON.stringify(own({ content: [{ type: "text", text: "no" }], details: {}, structuredContent: data })["structuredContent"])).toBe(JSON.stringify(names(data)));
  });

  it("what a provider signed or sealed stays byte for byte, by its name", () => {
    const names = ["signature", "thoughtSignature", "thought_signature", "textSignature", "thinkingSignature", "encrypted_content", "encryptedContent", "encrypted_stdout", "encryptedIndex"];
    for (const seal of SEALS) {
      const sealed = Object.fromEntries(names.map((name) => [name, seal]));
      const part = { type: "resource", ...sealed, error: { message: "no", ...sealed }, list: [sealed], note: `see ${KEY}` };
      for (const options of OPTIONS) {
        const done = own({ content: [part], details: {}, structuredContent: { ...sealed, list: [sealed], note: `see ${KEY}` } }, options);
        expect(done["content"]).toMatchObject([{ raw: { ...sealed, error: sealed, list: [sealed], note: "see [removed]" } }]);
        expect(done["structuredContent"]).toEqual({ ...sealed, list: [sealed], note: "see [removed]" });
        const signed = own({ content: [{ type: "text", text: `see ${KEY}`, textSignature: seal }], details: {} }, options);
        expect(signed["content"]).toEqual([{ type: "text", text: "see [removed]", providerMetadata: { textSignature: seal } }]);
      }
      // A name that only looks like one is none.
      for (const name of ["encrypted", "encryptedly", "my_encrypted_content", "signatures"]) {
        expect(JSON.stringify(own({ content: [{ type: "resource", [name]: KEY }], details: {}, structuredContent: { [name]: KEY } }))).not.toContain("Fake0");
      }
    }
  });

  it("the name of a member isn't enough: its value has to look sealed, too", () => {
    const names = ["signature", "thoughtSignature", "thought_signature", "textSignature", "thinkingSignature", "encrypted_content", "encryptedContent", "encrypted_stdout", "encryptedIndex"];
    const everything: PiNormalizerOptions[] = [...OPTIONS, { carryOriginal: true }, { carryOriginal: true, carryErrorText: true }];
    for (const name of names) {
      for (const value of [KEY, `${KEY}==`, `refused for ${KEY}`]) {
        const member = { [name]: value };
        for (const parts of [{ content: [], structuredContent: { list: [member] } }, { content: [text("x")].map((t) => ({ ...t, ...member })) }, { content: [{ type: "new_part", inner: member }] }, { content: [{ type: "resource", resource: { uri: "file:///a", text: "t", ...member } }] }]) {
          for (const options of everything) for (const failure of failures({ details: {}, ...parts })) expect(JSON.stringify(go(failure, options).out), name).not.toContain("Fake0");
        }
      }
    }
    // The control: what looks sealed stays.
    for (const name of names) for (const seal of SEALS) expect(own({ content: [], details: {}, structuredContent: { [name]: seal } })["structuredContent"]).toEqual({ [name]: seal });
  });

  /** The result of a call that worked. */
  const toolDone = (result: Obj) => go(toolEnd("c1", {}, result)).of("tool.done")[0]!;
  it("control: a result that worked is the tool's own and goes out as it came", () => {
    for (const [, part] of PARTS) {
      const [block] = toolDone({ content: [part], structuredContent: { part } })["content"];
      if (block["partial"] === true) continue; // of an unknown kind: a notice, whether it worked or not
      expect(JSON.stringify(block)).toContain(KEY);
      expect(toolDone({ content: [part], structuredContent: { part } })["structuredContent"]).toEqual({ part });
      if (block["type"] === "provider-raw") expect(block["raw"]).toEqual(part);
    }
  });
});

describe("push never throws", () => {
  describe("a notice for what it cannot map", () => {
    const PLANTED = "zebra-lantern";
    const natives = [...OPEN, { type: "new_event", v: PLANTED }, end({ role: "note", text: "x" }), null, 7, "s", { v: PLANTED }, { type: "not a name!", v: PLANTED }, { type: "x".repeat(65) }, { type: "message_end", message: PLANTED }, { type: "message_start", message: { v: PLANTED } }, { type: "message_update" }, { type: "tool_execution_end", result: PLANTED }, ...textReply(), CLOSE];
    const NONE = ["event", "unknown", undefined];
    const SIGNS = [["event", "unknown", "new_event"], NONE, NONE, NONE, NONE, NONE, NONE, ["event", "malformed", "message_end"], ["event", "malformed", "message_start"], ["event", "malformed", "message_update"], ["event", "malformed", "tool_execution_end"]];

    it("says what kind of thing it was, and holds nothing of it", () => {
      const r = run(natives);
      expect(notices(r)).toEqual(SIGNS);
      for (const e of r.of("ext.silverprotocol.unparsed")) expect(Object.keys(e).filter((k) => !["type", "seq", "unit", "reason", "name", "turnId"].includes(k))).toEqual([]);
      expect(JSON.stringify(r.out)).not.toContain(PLANTED);
      expect(r.of("ext.silverprotocol.frame")).toMatchObject([{ kind: "note", frame: { role: "note", text: "x" } }]); // the app's own message
    });

    it("adds the original when the app asks for it, and changes nothing else", () => {
      const [plain, original] = [run(natives), run(natives, ORIGINAL)];
      expect(original.out.map(({ native: _native, ...e }) => e)).toEqual(plain.out);
      expect(original.of("ext.silverprotocol.unparsed").map((e) => e["native"])).toEqual(natives.filter((e) => !OPEN.includes(e as Obj) && e !== CLOSE && !textReply().some((t) => JSON.stringify(t) === JSON.stringify(e)) && (e as Obj | null)?.["type"] !== "message_end" || ((e as Obj | null)?.["message"] === PLANTED)));
    });

    it("leaves out of the original what stays out everywhere", () => {
      const usage = { ...USAGE, cost: { total: 0.77123 } };
      const event = { type: "new_event", usage, thinkingLevel: "xhigh", diagnostics: ["d"], apiKey: PLANTED, note: "kept" };
      const native = (options: PiNormalizerOptions) => run([...OPEN, event, CLOSE], { ...ORIGINAL, ...options }).of("ext.silverprotocol.unparsed")[0]!;
      const { cost: _cost, ...tokens } = usage;
      expect(native({})).toMatchObject({ native: { type: "new_event", usage: tokens, note: "kept" } });
      expect(JSON.stringify(native({}))).not.toMatch(/0\.77123|xhigh|diagnostics|zebra/);
      expect(native({})).toHaveProperty("partial", true); // for the member named for a credential
      expect(run([...OPEN, { type: "new_event", usage, thinkingLevel: "xhigh" }, CLOSE], ORIGINAL).of("ext.silverprotocol.unparsed")[0]).not.toHaveProperty("partial");
      expect(JSON.stringify(native({ carryCost: true, carrySessionSettings: true, carryDiagnostics: true }))).toMatch(/0\.77123.*xhigh.*diagnostics/);
    });

    it("signs a part of the model of a kind Pi does not declare in its place, and carries a tool's parts whole", () => {
      const parts = [{ type: "video", v: PLANTED }, "loose", { v: PLANTED }, { type: "image", url: "x" }, { text: "no type" }];
      const signed = [{ unit: "part", reason: "unknown", name: "video" }, { unit: "part", reason: "unknown" }, { unit: "part", reason: "unknown" }];
      const blocksOf = (options: PiNormalizerOptions) => {
        const r = run([...OPEN, ...callReply(call("c1")), toolEnd("c1", {}, { content: parts }), CALL_END, { type: "turn_start" }, ...reply(msg(parts.filter((p) => typeof p === "object") as Obj[])), CLOSE], options);
        return [r.of("tool.done")[0]!["content"], r.messages.at(-1)!.content] as Obj[][];
      };
      for (const [i, list] of blocksOf({}).entries()) {
        const [odd, known] = [list.filter((b) => b["partial"] === true), list.filter((b) => b["partial"] === undefined)];
        if (i === 0) {
          expect(list.map((b) => b["raw"])).toEqual(parts); // the tool wrote it, or a server that the app connected
          expect(odd).toEqual([]);
          continue;
        }
        expect(odd.map((b) => b["raw"])).toEqual([signed[0], signed[2]]);
        expect(known.map((b) => b["raw"])).toEqual([{ type: "image" }, { text: "no type" }]);
        expect(JSON.stringify(list)).not.toContain(PLANTED);
      }
      for (const list of blocksOf(ORIGINAL)) {
        expect(list.some((b) => "partial" in b)).toBe(false);
        expect(list[0]!["raw"]).toEqual({ type: "video", v: PLANTED });
      }
    });

    it("signs an update of an unknown kind once in a turn, and nothing for the kinds that repeat a message", () => {
      const odd = (kind: string, more: Obj = {}) => upd(kind, 0, [text("")], { v: PLANTED, ...more });
      const r = run([...OPEN, start(), odd("new_kind"), odd("new_kind"), odd("text_delta", { contentIndex: undefined }), odd("done", { contentIndex: undefined }), odd("start", { contentIndex: undefined }), end(msg([text("a")])), turnEnd(msg([text("a")])), CLOSE]);
      expect(notices(r)).toEqual([["part", "unknown", "new_kind"], ["part", "malformed", "text_delta"]]);
      expect(JSON.stringify(r.out)).not.toContain(PLANTED);
      const own = run([...OPEN, start(), odd("new_kind"), end(msg([text("a")])), CLOSE], ORIGINAL).of("ext.silverprotocol.unparsed")[0]!;
      expect(own).toMatchObject({ partial: true, native: { type: "message_update", assistantMessageEvent: { type: "new_kind", v: PLANTED } } });
    });

    it("names a member that Pi does not declare once in a turn, on an event, a message or a part", () => {
      const m = msg([{ ...text("a"), later1: PLANTED }], { later2: PLANTED });
      const step = [{ ...start(), later3: PLANTED }, { ...end(m), later3: PLANTED }, turnEnd(m)];
      const r = run([...OPEN, ...step, { type: "turn_start" }, ...step, CLOSE, ...OPEN, ...step, CLOSE]);
      const each = ["later3", "later2", "later1"].map((name) => ["member", "unknown", name]);
      expect(notices(r)).toEqual([...each, ...each]); // two turns
      expect(JSON.stringify(r.out)).not.toContain(PLANTED);
      expect(run([...OPEN, ...step, CLOSE], ORIGINAL).of("ext.silverprotocol.unparsed").map((e) => e["native"])).toEqual([PLANTED, PLANTED, PLANTED]);
    });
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
  }, 120_000);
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

describe("a signed download link in what a tool gives", () => {
  const signature = "0123456789abcdef".repeat(4);
  const link = `https://b.s3.amazonaws.com/k.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${signature}`;
  const parts: Obj[] = [text(`see ${link}`), { type: "resource_link", uri: link, name: "n" }, { type: "resource", resource: { uri: link, mimeType: "application/pdf", text: "t" } }, { type: "new_part", a: { b: [{ href: link }] } }];
  const give = (failed: boolean, options?: PiNormalizerOptions) => JSON.stringify(run([...OPEN, ...callReply(call("c1")), toolEnd("c1", { isError: failed }, { content: parts, structuredContent: { url: link }, ...(failed ? { isError: true } : {}) }), CALL_END, CLOSE], options).of("tool.done"));
  it("loses its signature if the tool failed, in every part, and the rest of it stays", () => {
    for (const options of [undefined, REASON]) {
      const out = give(true, options);
      expect(out).not.toContain(signature);
      expect(out.split("https://b.s3.amazonaws.com/k.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=[removed]")).toHaveLength(6);
    }
  });
  it("stays whole if the tool worked", () => {
    expect(give(false).split(link)).toHaveLength(6);
  });
});
