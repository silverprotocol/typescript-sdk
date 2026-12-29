/**
 * Two results for one call. ADK for JavaScript before 2.5.0 runs a tool twice when its
 * progressive streaming is on, and yields a result each time under the same call id. A
 * reader takes one result for a call in an invoke, so the second is carried in a block.
 */
import { AgBlock, AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const KEY = `sk-${"a1B2".repeat(8)}`;
const ev = (parts: JsonValue[], extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...extra });
const call = (extra: Obj, id = "c1", name = "pay"): Obj => ev([{ text: "I pay." }, { functionCall: { id, name, args: { n: 1 } } }], extra);
const result = (n: JsonValue, extra: Obj = {}, id = "c1", name = "pay"): Obj => ({ ...ev([{ functionResponse: { id, name, response: { receipt: n }, ...extra } }]), content: { role: "user", parts: [{ functionResponse: { id, name, response: { receipt: n }, ...extra } }] } });
const answer = ev([{ text: "Paid." }], { turnComplete: true, finishReason: "STOP" });

const rawOf = (block: JsonValue | object): JsonValue[] => {
  const read = AgBlock.parse(block);
  return read.type === "provider-raw" ? [read.raw] : [];
};
function drive(natives: Obj[], hostCompletion = false) {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
  const events = [...natives.flatMap((e) => n.push(structuredClone(e))), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const reader = new Reducer();
  for (const event of events) {
    AgEvent.parse(event);
    reader.push(event);
  }
  const text = JSON.stringify(reader.result());
  return { events, stopped: reader.needsResync, text, done: events.flatMap((e) => (e.type === "tool.done" ? [e] : [])), raw: events.flatMap((e) => (e.type === "content.block" ? rawOf(e.block) : [])) };
}

describe.each([false, true])("a second result for one call, hostCompletion %s", (host) => {
  const twice = [call({ partial: true }), result(1), call({ partial: false }), result(2), answer];

  it("the first is the call's result, the second one block, and a reader follows to the end", () => {
    const out = drive(twice, host);
    expect(out.stopped).toBe(false);
    expect(out.done.map((e) => [e.toolCallId, JSON.stringify(e).includes('"receipt":1')])).toEqual([["c1", true]]);
    expect(out.raw).toEqual([{ functionResponse: { id: "c1", name: "pay", response: { receipt: 2 } } }]);
    expect(out.text).toContain("Paid.");
    expect(out.text).toContain('"receipt":2');
  });

  it("nothing else changes: without the second result, the same events but its block", () => {
    const strip = (events: AgEvent[]) => events.filter((e) => e.type !== "content.block").map(({ seq: _seq, ...e }) => e);
    expect(strip(drive(twice, host).events)).toEqual(strip(drive(twice.filter((e) => !JSON.stringify(e).includes('"receipt":2')), host).events));
  });
});

describe("what counts as a second result", () => {
  it("a third one has a block too, and another call its own result", () => {
    const out = drive([call({}), result(1), result(2), result(3), call({}, "c2"), result(4, {}, "c2"), answer]);
    expect(out.stopped).toBe(false);
    expect(out.done.map((e) => e.toolCallId)).toEqual(["c1", "c2"]);
    expect(out.raw).toHaveLength(2);
  });

  it("both in one event", () => {
    const out = drive([call({}), { ...result(1), content: { role: "user", parts: [1, 2].map((n) => ({ functionResponse: { id: "c1", name: "pay", response: { receipt: n } } })) } }, answer]);
    expect([out.stopped, out.done.length, out.raw.length]).toEqual([false, 1, 1]);
  });

  it("of a call that an earlier invoke opened", () => {
    const out = drive([result(1), result(2), answer]);
    expect([out.stopped, out.done.length, out.raw.length]).toEqual([false, 1, 1]);
  });

  it("two calls without an id of their own have a result each", () => {
    const bare = (parts: JsonValue[]): Obj => ev(parts);
    const one = { functionCall: { name: "pay", args: { n: 1 } } };
    const out = drive([bare([one, one]), bare([{ functionResponse: { name: "pay", response: { receipt: 1 } } }, { functionResponse: { name: "pay", response: { receipt: 2 } } }]), answer]);
    expect([out.stopped, out.done.length, out.raw.length]).toEqual([false, 2, 0]);
  });
});

describe("after the end of the turn", () => {
  const types = (out: ReturnType<typeof drive>) => out.events.filter((e) => /^(turn|ext)\./.test(e.type)).map((e) => e.type);
  const late = (extra: Obj) => ({ ...result(2, { parts: [{ inlineData: { mimeType: "image/png", data: "AA==" }, aFutureField: KEY }] }), ...extra });

  it.each([["alone", {}, 0], ["with a state change", { actions: { stateDelta: { k: 1 } } }, 1]] as [string, Obj, number][])("%s: no turn of its own, and the result rides beside it", (_name, extra, changes) => {
    const out = drive([call({}), result(1), answer, late(extra)]);
    expect(types(out)).toEqual(["turn.start", "turn.done", "ext.google.unparsed", "ext.google.after-turn"]); // the first tells a new field's name
    expect([out.stopped, out.done.length, out.events.filter((e) => e.type === "state.delta").length]).toEqual([false, 1, changes]);
    const ext = JSON.stringify(out.events.filter((e) => e.type === "ext.google.after-turn"));
    expect(ext).toContain('"receipt":2');
    expect(ext).not.toContain(KEY);
  });

  it("an answer that follows opens the next turn as before", () => {
    expect(types(drive([call({}), result(1), answer, result(2), answer]))).toEqual(["turn.start", "turn.done", "ext.google.after-turn", "turn.start", "turn.done"]);
  });

  it("a first result, or a text beside the repeat, has its own turn as before", () => {
    expect(types(drive([answer, result(1)]))).toEqual(["turn.start", "turn.done", "turn.start", "turn.abort"]);
    const both: Obj = { ...result(2), content: { role: "model", parts: [{ text: "Again." }, { functionResponse: { id: "c1", name: "pay", response: { receipt: 2 } } }] } };
    const out = drive([call({}), result(1), answer, both]);
    expect(types(out)).toEqual(["turn.start", "turn.done", "turn.start", "turn.abort"]);
    expect(out.raw).toHaveLength(1);
    // Nor is a token count lost.
    const counted = drive([call({}), result(1), answer, { ...result(2), usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 } }]);
    expect(types(counted)).toEqual(["turn.start", "turn.done", "turn.start", "turn.abort"]);
    expect(JSON.stringify(counted.events)).toContain('"inputTokens":7');
  });
});

describe("what the block holds", () => {
  it("one block, also when the result has more members, each read as in a first result", () => {
    const parts = [{ inlineData: { mimeType: "image/png", data: "AA==" }, aFutureField: KEY }];
    const { raw } = drive([call({}), result(1), result(2, { parts }), answer]);
    expect(raw).toHaveLength(1);
    expect(raw[0]).toMatchObject({ functionResponse: { response: { receipt: 2 }, parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] } });
    expect(JSON.stringify(raw)).not.toContain(KEY);
  });

  it("no credential from an answer to a sign-in", () => {
    const signIn = (secret: string): Obj => ({ ...ev([]), content: { role: "user", parts: [{ functionResponse: { id: "s1", name: "adk_request_credential", response: { authScheme: { type: "oauth2" }, exchangedAuthCredential: { authType: "oauth2", oauth2: { accessToken: secret } }, aFutureField: `${secret}-NEW` }, parts: [{ inlineData: { mimeType: "text/plain", data: secret } }] } }] } });
    const out = drive([signIn("W-FIRST"), signIn("W-SECOND"), answer]);
    expect(out.raw).toEqual([]); // the answer to a question is no tool's result
    expect(JSON.stringify(out.events)).not.toMatch(/W-FIRST|W-SECOND/);
  });
});
