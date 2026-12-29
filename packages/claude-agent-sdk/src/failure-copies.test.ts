// The words of a failure that a fixed text stands for: a copy of them doesn't go out beside it either.
import { type AgEvent, type JsonValue, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createClaudeNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const WORDS = "The invoice 4711 could not be found.";
const usage = { input_tokens: 1, output_tokens: 1 };
const frame = (type: string, more: Json): Json => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
const says = (id: string, content: JsonValue[], more: Json = {}): Json => frame("assistant", { message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: null, usage }, ...more });
const call = (id = "t1", name = "mcp__app__pay"): Json => ({ type: "tool_use", id, name, input: {} });
const fails = (content: JsonValue, more: Json = {}): Json => frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content }] }, ...more });
const ends = (more: Json = {}): Json => frame("result", { subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
const hook = (output: string): Json => frame("system", { subtype: "hook_response", hook_id: "h1", hook_name: "x", hook_event: "Stop", output, stdout: "", stderr: "" });
const run = (frames: readonly Json[], options: { carryErrorText?: boolean; carryOriginal?: boolean } = {}): AgEvent[] => {
  const n = createClaudeNormalizer({ invokeId: "i", ...options });
  return [...frames.flatMap((one) => n.push(one)), ...n.flush()];
};
const done = (events: readonly AgEvent[]) => events.find((e) => e.type === "tool.done");
const hooks = (events: readonly AgEvent[]) => events.flatMap((e) => (e.type === "ext.anthropic.frame" ? [Reflect.get(Object(Reflect.get(e, "frame")), "output")] : []));

describe("a copy of a failure's words", () => {
  const _meta = { reason: WORDS, list: [{ deep: [WORDS] }], longer: `Again: ${WORDS}`, other: "fine", count: 1 };
  const failed = fails([{ type: "text", text: WORDS }], { tool_use_result: { content: [{ type: "text", text: WORDS }], _meta } });
  it("in the tool's `_meta` is the tool's fixed text, at any depth, and the rest stays", () => {
    expect(done(run([says("m1", [call()]), failed, ends()]))).toMatchObject({
      content: [{ type: "text", text: TOOL_FAILED }],
      _meta: { reason: TOOL_FAILED, list: [{ deep: [TOOL_FAILED] }], longer: `Again: ${WORDS}`, other: "fine", count: 1 },
    });
  });
  it("in a later event is the request's fixed text", () => {
    const events = run([says("m1", [call()]), failed, hook(WORDS), hook("all is well"), ends()]);
    expect(hooks(events)).toEqual([REQUEST_FAILED, "all is well"]);
  });
  it("of one of several parts, and of a failed request or run, too", () => {
    const parts = fails([{ type: "text", text: "First part." }, { type: "text", text: WORDS }]);
    expect(hooks(run([says("m1", [call()]), parts, hook(WORDS), ends()]))).toEqual([REQUEST_FAILED]);
    const request = says("m1", [{ type: "text", text: WORDS }], { error: "rate_limit" });
    expect(hooks(run([request, hook(WORDS), ends({ is_error: true, result: WORDS })]))).toEqual([REQUEST_FAILED]);
    const failedRun = ends({ subtype: "error_during_execution", is_error: true, errors: ["Another reason.", WORDS] });
    expect(hooks(run([says("m1", [{ type: "text", text: "x" }]), failedRun, says("m2", [{ type: "text", text: "x" }]), hook(WORDS), ends()]))).toEqual([REQUEST_FAILED]);
  });
  it("in a message that this version doesn't know, where the app asked for the original", () => {
    const events = run([says("m1", [call()]), failed, frame("made_up", { note: WORDS }), ends()], { carryOriginal: true });
    expect(events.find((e) => e.type === "ext.anthropic.unparsed")).toMatchObject({ native: { note: REQUEST_FAILED } });
  });
  it("goes out where the app asked for the words", () => {
    const events = run([says("m1", [call()]), failed, hook(WORDS), ends()], { carryErrorText: true });
    expect([done(events), hooks(events)]).toMatchObject([{ _meta }, [WORDS]]);
  });
  it("changes no event but in these texts", () => {
    const frames = [says("m1", [call()]), failed, hook(WORDS), ends()];
    const swapped = JSON.stringify(run(frames, { carryErrorText: true })).replaceAll(`"${WORDS}"`, '"?"');
    expect(JSON.stringify(run(frames)).replaceAll(`"${TOOL_FAILED}"`, '"?"').replaceAll(`"${REQUEST_FAILED}"`, '"?"')).toBe(swapped);
  });
});

describe("what is no copy", () => {
  const again = (words: string) => {
    const events = run([says("m1", [call()]), fails(words, { tool_use_result: { content: words, _meta: { state: words } } }), hook(words), ends()]);
    return [done(events), hooks(events)];
  };
  it.each(["failed", "rate_limited", "ECONNRESET", "E404", "http_503", "ECONNREFUSED", "a".repeat(24)])("what looks like a code or a state: %s", (word) => {
    expect(again(word)).toMatchObject([{ content: [{ text: TOOL_FAILED }], _meta: { state: word } }, [word]]);
  });
  it.each(["https://user:fake@host.example/x", "ECONNREFUSED:10.0.0.7:5432", "/srv/app/pay.ts:12", "C:\\keys\\fake.pem", "token=fake", "x-api-key:fake", "a@b.example", "a.b", "db.internal:5432", "a".repeat(25)])("but one word of another form is a copy: %s", (word) => {
    expect(again(word)).toMatchObject([{ _meta: { state: TOOL_FAILED } }, [REQUEST_FAILED]]);
  });
  it("why the model stopped goes out as it came, also where a failure says the same", () => {
    const reason = "model_context_window_exceeded";
    const events = run([says("m1", [{ type: "text", text: "x" }]), ends({ subtype: "error_during_execution", is_error: true, stop_reason: reason, errors: [reason] })]);
    expect(events.find((e) => e.type === "ext.anthropic.result-meta")).toMatchObject({ stopReason: reason });
  });
  it("a key of a known form is a copy, however short", () => {
    expect(JSON.stringify(again("AKIAFAKEFAKEFAKEFAKE"))).not.toContain("AKIA");
  });
  it("the words of a tool that works on the server, of the model and of another tool's answer", () => {
    const local = run([says("m1", [call("t1", "Bash")]), fails(WORDS), hook(WORDS), ends()]);
    expect([done(local), hooks(local)]).toMatchObject([{ content: [{ text: WORDS }] }, [WORDS]]);
    const later = run([says("m1", [call()]), fails(WORDS), says("m2", [{ type: "text", text: WORDS }, call("t2")]), frame("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: WORDS }] } }), ends()]);
    expect(later.flatMap((e) => (e.type === "text.delta" ? [e.delta] : []))).toEqual([WORDS]);
    expect(later.filter((e) => e.type === "tool.done").at(-1)).toMatchObject({ content: [{ type: "text", text: WORDS }] });
  });
  it("the oldest of very many", () => {
    const many = Array.from({ length: 70 }, (_, i) => fails(`Reason number ${i}.`));
    expect(hooks(run([says("m1", [call()]), ...many, hook("Reason number 0."), hook("Reason number 69."), ends()]))).toEqual(["Reason number 0.", REQUEST_FAILED]);
  });
});
