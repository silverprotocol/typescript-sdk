/**
 * One model call's usage counts once. In StreamingMode.SSE, ADK can split one
 * call into several `partial: false` events, each with the call's usage so far.
 * The natives are the shapes @google/adk 2.0.0 to 2.7.0 yield over a scripted
 * model whose calls report known counts.
 */
import { describe, expect, it } from "vitest";
import { JsonValue, toJsonValue } from "@silverprotocol/core";
import { UNKNOWN_NATIVE_MESSAGE } from "./unknown-native.js";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const use = (prompt: number, output: number): Obj => ({ usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: output, totalTokenCount: prompt + output } });
const ev = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "inv-1", author: "a", content: { role: "model", parts }, ...extra });
const text = (t: string): Obj => ({ text: t });
const call = (id: string): Obj => ({ functionCall: { id, name: "lookup", args: {} } });
const result = (id: string): Obj => ev([{ functionResponse: { id, name: "lookup", response: { ok: true } } }]);
const NO_CONTENT = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "a", partial: false, finishReason: "STOP", ...extra });
const whole: Obj = { partial: false };
const last: Obj = { partial: false, finishReason: "STOP" };
/** The next call, after the tool's result: its prompt has grown. */
const answer: Obj[] = [ev([text("Do")], { partial: true, ...use(130, 1) }), ev([text("ne.")], { partial: true, finishReason: "STOP", ...use(130, 7) }), ev([text("Done.")], { ...last, ...use(130, 7) })];

function totals(natives: Obj[]): Array<[unknown, unknown]> {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
  const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  return out.flatMap((e) => (/^turn\.(done|error|abort)$/.test(e.type) ? [[Reflect.get(Object(Reflect.get(e, "usage")), "inputTokens"), Reflect.get(Object(Reflect.get(e, "usage")), "outputTokens")] as [unknown, unknown]] : []));
}

describe("createAdkNormalizer — a model call ADK splits in SSE counts its usage once", () => {
  it("text, then the function call, both with the call's full usage", () => {
    expect(totals([ev([text("Let me look.")], { ...whole, ...use(100, 20) }), ev([call("c1")], { ...last, ...use(100, 20) }), result("c1"), ...answer])).toEqual([[230, 27]]);
  });

  it("counts that grow within the call: the last one counts", () => {
    expect(totals([ev([text("Look.")], { ...whole, ...use(100, 18) }), ev([call("c1")], { ...last, ...use(100, 20) }), result("c1"), ...answer])).toEqual([[230, 27]]);
  });

  it("to 2.6.0: a report with no content after the tool's result, whether or not the function call's event has a finishReason", () => {
    for (const first of [whole, last]) expect(totals([ev([call("c1")], { ...first, ...use(100, 20) }), result("c1"), NO_CONTENT(use(100, 20)), ...answer]), JSON.stringify(first)).toEqual([[230, 27]]);
  });

  it("text after the function call in the same call", () => {
    expect(totals([ev([text("One.")], { ...whole, ...use(100, 9) }), ev([call("c1")], { ...whole, ...use(100, 9) }), result("c1"), ev([text("Two.")], { partial: true, ...use(100, 12) }), ev([text("Two.")], { ...last, ...use(100, 12) })])).toEqual([[100, 12]]);
  });

  it("two calls count twice (negative controls)", () => {
    // Two finished calls with equal counts, as two rounds of a loop can have.
    expect(totals([ev([text("One.")], { ...last, ...use(100, 7) }), ev([text("Two.")], { ...last, ...use(100, 7) })])).toEqual([[200, 14]]);
    // A finished text, then a call that ends with no content.
    expect(totals([ev([text("One.")], { ...last, ...use(100, 7) }), NO_CONTENT(use(100, 0))])).toEqual([[200, 7]]);
    // A finished function call, then another call's content with the same prompt count.
    expect(totals([ev([call("c1")], { ...last, ...use(100, 20) }), result("c1"), ev([text("Two.")], { ...last, ...use(100, 7) })])).toEqual([[200, 27]]);
    // A model class that reports no finishReason: the next call's prompt has grown.
    expect(totals([ev([call("c1")], { ...whole, ...use(100, 20) }), result("c1"), ev([text("Done.")], { ...whole, ...use(130, 7) })])).toEqual([[230, 27]]);
    // The default mode sets no partial flag.
    expect(totals([ev([call("c1")], use(100, 20)), result("c1"), ev([text("Done.")], use(100, 7))])).toEqual([[200, 27]]);
  });

  it("a call that streamed a finishReason is over, whatever an after-model callback made of its last event", () => {
    const streamed = (t: string): Obj => ev([text(t)], { partial: true, finishReason: "STOP", ...use(100, 5) });
    const next = [streamed("Hi."), ev([text("Hi.")], { ...last, ...use(100, 5) })];
    // Replaced text, replaced text and a function call, and no content, each without the finishReason.
    expect(totals([streamed("Hello"), ev([text("Other.")], { ...whole, ...use(100, 5) }), ...next])).toEqual([[200, 10]]);
    expect(totals([streamed("Hello"), ev([call("c1")], { ...whole, ...use(100, 5) }), result("c1"), ...next])).toEqual([[200, 10]]);
    expect(totals([streamed("Hello"), ev([], { ...whole, ...use(100, 5) }), ...next])).toEqual([[200, 10]]);
  });

  it("text after text is two calls, and so is a report whose output went down", () => {
    expect(totals([ev([text("One.")], { ...whole, ...use(100, 5) }), ev([text("Two.")], { ...whole, ...use(100, 5) })])).toEqual([[200, 10]]);
    expect(totals([ev([text("One.")], { ...whole, ...use(100, 9) }), ev([call("c1")], { ...last, ...use(100, 5) })])).toEqual([[200, 14]]);
  });

  it("an event with no content leaves no call open", () => {
    expect(totals([ev([], { ...whole, ...use(100, 5) }), ev([call("c1")], { ...last, ...use(100, 5) })])).toEqual([[200, 10]]);
  });

  it("events ADK's A2A relay forwards each count: two remote calls that never report a finishReason", () => {
    const relayed = (parts: Obj[]): Obj => ev(parts, { ...whole, ...use(10, 5), customMetadata: { "a2a:response": { kind: "status-update" } } });
    expect(totals([relayed([text("Alpha")]), relayed([call("c1")])])).toEqual([[20, 10]]);
    // The same events without the relay's entry are one call.
    expect(totals([ev([text("Alpha")], { ...whole, ...use(10, 5) }), ev([call("c1")], { ...whole, ...use(10, 5) })])).toEqual([[10, 5]]);
  });

  it("an image that arrives while text is streaming: the text's event after it is the same call", () => {
    const image = ev([{ inlineData: { mimeType: "image/png", data: "AAAA" } }], { ...last, ...use(100, 8) });
    const chunk = ev([text("A cat.")], { partial: true, ...use(100, 5) });
    const repeat = ev([text("A cat.")], { ...last, ...use(100, 8) });
    expect(totals([chunk, image, repeat])).toEqual([[100, 8]]);
    // Without streamed text before the image, or with a chunk after it, the text is another call's.
    expect(totals([image, repeat])).toEqual([[200, 16]]);
    expect(totals([chunk, repeat, image, repeat])).toEqual([[300, 24]]);
    expect(totals([chunk, image, chunk, repeat])).toEqual([[200, 16]]);
  });

  it("a block that arrives while text is streaming: the text's event after it is the same call", () => {
    const blocked = ev([], { finishReason: "SAFETY", ...use(100, 5) });
    expect(totals([ev([text("Hel")], { partial: true }), blocked, ev([text("Hel")], { partial: false, finishReason: "SAFETY", ...use(100, 5) })])).toEqual([[100, 5]]);
  });

  it("each call and each invocation starts afresh", () => {
    // A finished call before it does not hide that this call is split.
    expect(totals([ev([text("Hi.")], { partial: true, finishReason: "STOP", ...use(100, 5) }), ev([text("Hi.")], { ...last, ...use(100, 5) }), ev([text("One.")], { ...whole, ...use(130, 5) }), ev([call("c1")], { ...last, ...use(130, 5) })])).toEqual([[230, 10]]);
    // The next invocation's first report never replaces one of this invocation.
    const other = { ...ev([call("c1")], { ...last, ...use(130, 5) }), invocationId: "inv-2" };
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [ev([text("Hi.")], { ...last, ...use(100, 5) }), ev([text("One.")], { ...whole, ...use(130, 5) }), other].flatMap((e) => n.push(toJsonValue(e)));
    out.push(...n.push({ type: "__host_complete__" }), ...n.flush());
    expect(out.flatMap((e) => (e.type === "turn.done" ? [Reflect.get(Object(Reflect.get(e, "usage")), "inputTokens")] : []))).toEqual(expect.arrayContaining([130, 230]));
  });

  it("usageMetadata of another type counts nothing and loses no content", () => {
    for (const odd of ["x", 5, true, []] as JsonValue[]) {
      const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
      const out = [ev([text("Hi.")], { ...last, usageMetadata: odd }), ev([text("Bye.")], { ...last, ...use(100, 5) })].flatMap((e) => n.push(toJsonValue(e)));
      expect(out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])), JSON.stringify(odd)).toEqual(["Hi.", "Bye."]);
      // A value that is not usage at all is reported as left out; an empty list holds nothing.
      expect(out.flatMap((e) => (e.type === "error" ? [e.message] : [])), JSON.stringify(odd)).toEqual(Array.isArray(odd) ? [] : [UNKNOWN_NATIVE_MESSAGE]);
    }
  });

  it("an unfinished stream of one invocation leaves the next one's count alone", () => {
    const next = (e: Obj): Obj => ({ ...e, invocationId: "inv-2" });
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const image = ev([{ inlineData: { mimeType: "image/png", data: "AAAA" } }], { ...last, ...use(100, 5) });
    const out = [ev([text("Hel")], { partial: true }), next(image), next(ev([text("Hi.")], { ...last, ...use(100, 7) }))].flatMap((e) => n.push(toJsonValue(e)));
    out.push(...n.push({ type: "__host_complete__" }), ...n.flush());
    expect(out.flatMap((e) => (/^turn\.(done|abort)$/.test(e.type) ? [Reflect.get(Object(Reflect.get(e, "usage")), "inputTokens")] : []))).toContain(200);
  });

  it("without host completion every report counts: no total falls because of the join", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [ev([call("c1")], { ...last, ...use(100, 20) }), result("c1"), NO_CONTENT(use(100, 20)), ...answer].flatMap((e) => n.push(toJsonValue(e)));
    expect(out.flatMap((e) => (e.type === "turn.done" ? [e.usage] : []))).toEqual([expect.objectContaining({ inputTokens: 200, outputTokens: 40 }), expect.objectContaining({ inputTokens: 130, outputTokens: 7 })]);
  });

  it("a prompt count of 0 tells nothing, so both reports count", () => {
    expect(totals([ev([text("One.")], { ...whole, ...use(0, 5) }), ev([call("c1")], { ...last, ...use(0, 5) })])).toEqual([[0, 10]]);
  });

  it("a report with no content after new chunks belongs to another call", () => {
    expect(totals([ev([call("c1")], { ...last, ...use(100, 5) }), result("c1"), ev([text("Hi.")], { partial: true, ...use(100, 5) }), NO_CONTENT(use(100, 5))])).toEqual([[200, 10]]);
  });

  it("a prompt count that changes within the call: the initial one, where reported, tells it is one call", () => {
    const at = (parts: Obj[], prompt: number, extra: Obj): Obj => ev(parts, { ...extra, usageMetadata: { promptTokenCount: prompt, initialPromptTokenCount: 100, candidatesTokenCount: 9, totalTokenCount: prompt + 9 } });
    expect(totals([at([text("One.")], 100, whole), at([call("c1")], 140, last)])).toEqual([[140, 9]]);
    expect(totals([ev([text("One.")], { ...whole, ...use(100, 9) }), ev([call("c1")], { ...last, ...use(140, 9) })])).toEqual([[240, 18]]);
  });

  it("agents that interleave each keep their own call", () => {
    const right = (e: Obj): Obj => ({ ...e, author: "b", branch: "par.b" });
    expect(totals([ev([text("L.")], { ...whole, ...use(100, 20) }), right(ev([text("R.")], { ...whole, ...use(100, 30) })), ev([call("c1")], { ...last, ...use(100, 20) }), right(ev([call("c2")], { ...last, ...use(100, 30) }))])).toEqual([[200, 50]]);
  });
});
