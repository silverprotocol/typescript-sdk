/**
 * An image or code that arrives while text is streaming does not end the text:
 * ADK (from 2.4.0) yields it at once and repeats the whole text after it. The
 * text shows once. The natives are the shapes ADK yields in StreamingMode.SSE.
 */
import { describe, expect, it } from "vitest";
import { JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "inv-1", author: "a", content: { role: "model", parts }, ...extra });
const chunk = (text: string, extra: Obj = {}): Obj => ev([{ text }], { partial: true, ...extra });
const whole = (...parts: Obj[]): Obj => ev(parts, { partial: false });
const last = (...parts: Obj[]): Obj => ev(parts, { partial: false, finishReason: "STOP" });
const image: Obj = { inlineData: { mimeType: "image/png", data: "AAAA" } };
const code: Obj = { executableCode: { language: "PYTHON", code: "1" } };

function texts(natives: Obj[], hostCompletion = true): string[] {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion });
  const events = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const r = new Reducer();
  for (const e of events) r.push(e);
  expect(r.needsResync).toBe(false);
  return r.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])));
}

describe("createAdkNormalizer — an image or code in the middle of a streamed text", () => {
  it("the text shows once, with and without host completion", () => {
    for (const host of [true, false]) {
      for (const media of [image, code]) {
        expect(texts([chunk("A "), chunk("cat."), last(media), last({ text: "A cat." })], host)).toEqual(["A ", "cat."]);
        expect(texts([chunk("A "), whole(media), chunk("cat."), last({ text: "A cat." })], host)).toEqual(["A ", "cat."]);
        expect(texts([chunk("A "), whole(media), whole(media), last({ text: "A " })], host)).toEqual(["A "]);
      }
    }
  });

  it("text the repeat adds, and a text of its own after an image, still show", () => {
    expect(texts([chunk("A "), whole(image), last({ text: "A cat." })])).toEqual(["A ", "cat."]);
    expect(texts([chunk("One."), last({ text: "One." }), last(image), chunk("Two."), last({ text: "Two." })])).toEqual(["One.", "Two."]);
    expect(texts([whole(image), last({ text: "A cat." })])).toEqual(["A cat."]);
  });

  it("a function call, and another agent's image, end the text as before", () => {
    const call: Obj = { functionCall: { id: "c1", name: "t", args: {} } };
    const answer = ev([{ functionResponse: { id: "c1", name: "t", response: {} } }]);
    expect(texts([chunk("Hm."), whole(call), answer, last({ text: "Hm." })])).toEqual(["Hm.", "Hm."]);
    expect(texts([chunk("Hm."), { ...whole(image), author: "b" }, { ...last({ text: "Hm." }), author: "b" }])).toEqual(["Hm.", "Hm."]);
  });
});
