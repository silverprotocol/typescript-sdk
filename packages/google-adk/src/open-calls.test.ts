/**
 * A call that ADK leaves to its caller: a long-running tool gave no result, and the run returned (spec §8.0 item 49). The turn
 * waits, and names the call. The app gives ADK the result in a new run and tells the normalizer, since ADK does not repeat
 * it (spec §5.0 INV-XINV).
 */
import { AgEvent, HOST_TOOL_RESULT, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (parts: Obj[], more: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const calls = (...ids: string[]): Obj => ev(ids.map((id) => ({ functionCall: { id, name: "pick", args: {} } })), { longRunningToolIds: ids });
const reply = (id: string): Obj => ({ ...ev([]), content: { role: "user", parts: [{ functionResponse: { id, name: "pick", response: { ok: true } } }] } });
const approval = ev([{ functionCall: { id: "k1", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c1", name: "pick", args: {} } } } }], { longRunningToolIds: ["k1"] });
const text = (value: string, more: Obj = { turnComplete: true, finishReason: "STOP" }): Obj => ev([{ text: value }], more);
const COMPLETE: Obj = { type: "__host_complete__" };
const told = (result: Obj): Obj => ({ type: HOST_TOOL_RESULT, result: { toolCallId: "c1", content: [{ type: "text", text: "a.pdf" }], ...result } });

function drive(natives: Obj[], invokeId = "v"): AgEvent[] {
  const n = createAdkNormalizer({ invokeId, hostCompletion: true });
  const out = [...natives.flatMap((native) => n.push(structuredClone(native))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  expect(reduce(out).needsResync).toBe(false);
  return out;
}
const closeOf = (out: AgEvent[]): unknown => out.filter((e) => e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error").at(-1);

describe("a call left to the caller", () => {
  it("the turn waits and names it; no question is asked for it", () => {
    for (const more of [[], [text("I need a file.")]]) {
      const out = drive([calls("c1"), ...more, COMPLETE]);
      expect(closeOf(out)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [], openCalls: [{ toolCallId: "c1" }] }, finishReason: "paused" });
      expect(out.filter((e) => e.type === "hitl.ask" || e.type === "tool.done")).toEqual([]);
    }
  });

  it("a reason that says more than an ordinary end stays, also on the event of the call itself", () => {
    const cut = (finishReason: string): Obj => ({ ...calls("c1"), finishReason });
    expect(closeOf(drive([cut("MAX_TOKENS"), COMPLETE]))).toMatchObject({ outcome: { type: "paused", openCalls: [{ toolCallId: "c1" }] }, finishReason: "token_limit" });
    expect(closeOf(drive([cut("STOP"), COMPLETE]))).toMatchObject({ outcome: { type: "paused" }, finishReason: "paused" });
    expect(closeOf(drive([cut("MAX_TOKENS"), calls("c2"), COMPLETE]))).toMatchObject({ outcome: { type: "paused" }, finishReason: "paused" });
  });

  it("only those without a result, in the order of the calls", () => {
    expect(closeOf(drive([calls("c1", "c2", "c3"), reply("c2"), COMPLETE]))).toMatchObject({ outcome: { asks: [], openCalls: [{ toolCallId: "c1" }, { toolCallId: "c3" }] } });
    const none = closeOf(drive([calls("c1"), reply("c1"), text("Done."), COMPLETE]));
    expect(none).toMatchObject({ outcome: { type: "success" } });
  });

  it("one that got a response is not named, whatever ADK says about more to come", () => {
    const answered = (more: Obj, event: Obj = {}): Obj => ({ ...ev([]), ...event, content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "pick", response: { status: "pending" }, ...more } }] } });
    for (const native of [answered({}), answered({ willContinue: true }), answered({ willContinue: true, scheduling: "SILENT" }), answered({}, { partial: true })]) {
      for (const end of [[], [text("Started.")]]) {
        const alone = Reflect.get(Object(closeOf(drive([calls("c1"), native, ...end, COMPLETE]))), "outcome");
        expect(alone, JSON.stringify(native)).not.toHaveProperty("openCalls");
        const beside = Reflect.get(Object(closeOf(drive([calls("c1", "c2"), native, ...end, COMPLETE]))), "outcome");
        expect(beside, JSON.stringify(native)).toMatchObject({ type: "paused", openCalls: [{ toolCallId: "c2" }] });
        expect(Reflect.get(Object(beside), "openCalls")).toHaveLength(1);
      }
    }
  });

  it("a call that a question is about is not named again, another one beside it is", () => {
    const alone = closeOf(drive([calls("c1"), approval, COMPLETE]));
    expect(alone).toMatchObject({ outcome: { type: "paused", asks: [{ toolCallId: "c1" }] } });
    expect(Reflect.get(Object(alone), "outcome")).not.toHaveProperty("openCalls");
    expect(closeOf(drive([calls("c1", "c2"), approval, COMPLETE]))).toMatchObject({ outcome: { asks: [{ toolCallId: "c1" }], openCalls: [{ toolCallId: "c2" }] } });
  });

  it("without the word that the run returned, or after an error or a stop, it is no waiting call", () => {
    expect(closeOf(drive([calls("c1")]))).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
    expect(closeOf(drive([calls("c1"), { type: "__host_cancelled__" }]))).toMatchObject({ type: "turn.abort", reason: "cancelled" });
    expect(closeOf(drive([calls("c1"), { type: "__host_error__", code: "E", message: "m" }]))).toMatchObject({ type: "turn.error" });
  });
});

describe("the result that the app gave ADK for it", () => {
  const next = [{ ...text("Thanks."), invocationId: "j" }, COMPLETE];

  it("is the first message of the next run's turn, and the call has one card and one result in the conversation", () => {
    const first = drive([calls("c1"), text("I need a file."), COMPLETE], "one");
    const second = drive([told({}), ...next], "two");
    expect(second.slice(0, 2)).toMatchObject([{ type: "turn.start" }, { type: "tool.done", toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "a.pdf" }] }]);
    expect(second.filter((e) => e.type === "tool.start")).toEqual([]);
    const { result, needsResync } = reduce([...first, ...second]);
    expect(needsResync).toBe(false);
    expect(result.messages.flatMap((m) => m.content.map((b) => b.type))).toEqual(["tool-call", "text", "tool-result", "text"]);
    expect(result.turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
  });

  it("as ADK's own event too: the result comes first, and no message of the agent stands empty before it", () => {
    for (const more of [[], [{ ...reply("c2"), invocationId: "j" }]]) {
      const out = drive([{ ...reply("c1"), invocationId: "j" }, ...more, ...next]);
      expect(out.slice(0, 2)).toMatchObject([{ type: "turn.start" }, { type: "tool.done", toolCallId: "c1" }]);
      const { messages } = reduce(out).result;
      expect(messages.map((m) => m.content.length)).toEqual(messages.map(() => 1));
      expect(messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Thanks." }] });
    }
    // The run ends right after it: no message is left open.
    const cut = drive([{ ...reply("c1"), invocationId: "j" }]);
    expect(cut.map((e) => e.type)).toEqual(["turn.start", "tool.done", "turn.abort"]);
    // What comes after the turn's end opens none either (drive folds it).
    const late = { ...ev([]), invocationId: "j", citationMetadata: { citations: [{ title: "t" }] } };
    expect(drive([{ ...reply("c1"), invocationId: "j" }, { type: "__host_error__", code: "E", message: "m" }, late]).filter((e) => e.type === "message.start")).toEqual([]);
  });

  it("keeps its members and its outcome; a failed one is an error", () => {
    const [, done] = drive([told({ outcome: "error", errorText: "No access.", structuredContent: { a: 1 }, willContinue: true }), ...next]);
    expect(done).toMatchObject({ type: "tool.done", outcome: "error", isError: true, errorText: "No access.", structuredContent: { a: 1 } });
    expect(done).not.toHaveProperty("willContinue");
    expect(drive([told({ isError: true }), ...next])[1]).toMatchObject({ outcome: "error", isError: true });
    expect(drive([told({ outcome: "denied" }), ...next])[1]).toMatchObject({ outcome: "denied" });
  });

  it("a second one for the call, and ADK's own beside it, give no second result", () => {
    const out = drive([told({}), told({}), { ...reply("c1"), invocationId: "j" }, ...next]);
    expect(out.filter((e) => e.type === "tool.done")).toHaveLength(1);
  });

  it.each([
    ["it ends", [COMPLETE], { type: "turn.done", outcome: { type: "success" } }],
    ["the app stops it", [{ type: "__host_cancelled__" }], { type: "turn.abort", reason: "cancelled" }],
    ["the app stops it, and its end follows", [{ type: "__host_cancelled__" }, COMPLETE], { type: "turn.abort", reason: "cancelled" }],
    ["it is cut off", [], { type: "turn.abort", reason: "stream-truncated" }],
    ["it fails", [{ type: "__host_error__", code: "E", message: "No." }], { type: "turn.error", code: "E" }],
  ] as [string, Obj[], Obj][])("a run that gives no event: the results have a turn of their own when %s", (_how, end, close) => {
    const out = drive([told({}), told({ toolCallId: "c2" }), told({}), ...end], "w");
    expect(out.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(out.flatMap((e) => (e.type === "tool.done" ? [e.toolCallId] : []))).toEqual(["c1", "c2"]);
    expect(closeOf(out)).toMatchObject(close);
    expect(out.filter((e) => e.type === "ext.google.unparsed")).toEqual([]);
    const { result, needsResync } = reduce([...drive([calls("c1", "c2"), COMPLETE]), ...out]);
    expect(needsResync).toBe(false);
    expect(result.messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result")).toMatchObject([{ toolCallId: "c1" }, { toolCallId: "c2" }]);
  });
  it("a run without an event and without a result opens nothing, and what comes after such a turn has a turn of its own", () => {
    for (const end of [[COMPLETE], [{ type: "__host_cancelled__" }], []]) expect(drive(end)).toEqual([]);
    const out = drive([told({}), COMPLETE, told({}), text("Hi."), COMPLETE]);
    expect(out.filter((e) => e.type === "turn.start")).toHaveLength(2);
    expect(out.filter((e) => e.type === "tool.done")).toHaveLength(1);
  });

  it("nothing is passed over in silence: a wrong form, a kind of content nobody knows, a report nobody knows", () => {
    const signs = (natives: Obj[]) => drive(natives).filter((e) => e.type === "ext.google.unparsed" || e.type === "error");
    expect(signs([{ type: HOST_TOOL_RESULT, result: "A-WORD" }, ...next])).toMatchObject([{ type: "error", code: "malformed_host_report" }]);
    expect(signs([told({ content: [{ type: "hologram", x: "A-WORD" }] }), ...next])).toMatchObject([{ unit: "part", reason: "unknown", name: "hologram" }]);
    expect(signs([{ type: "__host_something_new__", note: "A-WORD" }, ...next])).toMatchObject([{ unit: "event", reason: "unknown", name: "__host_something_new__" }]);
  });
});
