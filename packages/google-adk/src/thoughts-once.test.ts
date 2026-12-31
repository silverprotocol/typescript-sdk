/** With streaming, ADK repeats the model's thoughts in the event that closes the call: they are shown once. */
import { type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const thought = (text: string, more: Obj = {}): Obj => ({ text, thought: true, ...more });
const ev = (parts: Obj[], more: Obj): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const piece = (...parts: Obj[]): Obj => ev(parts, { partial: true });
const closing = (...parts: Obj[]): Obj => ev(parts, { partial: false, finishReason: "STOP" });

function shown(natives: Obj[], hostCompletion: boolean): { thoughts: string[]; texts: string[]; signatures: string[] } {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion });
  const out = [...natives.flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  return {
    thoughts: out.flatMap((e) => (e.type === "reasoning.delta" ? [String(e.delta)] : [])),
    texts: out.flatMap((e) => (e.type === "text.delta" ? [String(e.delta)] : [])),
    signatures: out.flatMap((e) => (e.type === "reasoning.opaque" ? [String(e.value)] : [])),
  };
}

describe.each([true, false])("the thoughts of a streamed call (hostCompletion: %s)", (host) => {
  const pieces = [piece(thought("I think")), piece(thought(" so.")), piece({ text: "Hello" })];
  it("come once, and the text too", () => {
    expect(shown([...pieces, closing(thought("I think so."), { text: "Hello" })], host)).toEqual({ thoughts: ["I think", " so."], texts: ["Hello"], signatures: [] });
  });
  it("keep a signature that only the closing event has, and give one that was there once", () => {
    expect(shown([...pieces, closing(thought("I think so.", { thoughtSignature: "S" }), { text: "Hello" })], host)).toEqual({ thoughts: ["I think", " so."], texts: ["Hello"], signatures: ["S"] });
    expect(shown([piece(thought("Hm.", { thoughtSignature: "S" })), closing(thought("Hm.", { thoughtSignature: "S" }), { text: "Hi" })], host)).toEqual({ thoughts: ["Hm."], texts: ["Hi"], signatures: ["S"] });
  });
  it("come whole where nothing was streamed, or other words", () => {
    expect(shown([closing(thought("I think so."), { text: "Hello" })], host).thoughts).toEqual(["I think so."]);
    expect(shown([piece(thought("Hm.")), closing(thought("Now this."), { text: "Hello" })], host).thoughts).toEqual(["Hm.", "Now this."]);
  });
  it("come again when a later call thinks the same", () => {
    const call = [piece(thought("Hm.")), ev([thought("Hm."), { functionCall: { id: "c1", name: "f", args: {} } }], { partial: false }), ev([{ functionResponse: { id: "c1", name: "f", response: { ok: 1 } } }], {})];
    expect(shown([...call, piece(thought("Hm.")), piece({ text: "Hi" }), closing(thought("Hm."), { text: "Hi" })], host)).toMatchObject({ thoughts: ["Hm.", "Hm."], texts: ["Hi"] });
  });
});
