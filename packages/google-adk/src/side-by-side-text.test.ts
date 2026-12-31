/** Agents that stream side by side share a turn: each one's text is shown once, and whole. */
import { type AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (author: string, text: string, more: Obj): Obj => ({ invocationId: "i", author, branch: `p.${author}`, content: { role: "model", parts: [{ text }] }, ...more });
const piece = (author: string, text: string): Obj => ev(author, text, { partial: true });
const whole = (author: string, text: string): Obj => ev(author, text, { partial: false, finishReason: "STOP" });

function texts(natives: Obj[], hostCompletion: boolean): string {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion });
  const out: AgEvent[] = [...natives.flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  return out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : [])).join("|");
}

describe.each([true, false])("agents that stream side by side (hostCompletion: %s)", (host) => {
  it("ADK's repeat of an agent's text adds nothing, whichever agent ends first", () => {
    expect(texts([piece("a", "He"), piece("b", "one "), piece("a", "llo"), whole("a", "Hello"), piece("b", "two"), whole("b", "one two")], host)).toBe("He|one |llo|two");
    expect(texts([piece("a", "He"), piece("b", "one "), piece("b", "two"), whole("b", "one two"), piece("a", "llo"), whole("a", "Hello")], host)).toBe("He|one |two|llo");
  });
  it("the same holds where the other agent's stream has ended before", () => {
    expect(texts([piece("c", "llo"), whole("c", "llo"), piece("b", "one "), piece("b", "a"), whole("b", "one a")], host)).toBe("llo|one |a");
  });
  it("a closing event that holds more than its agent streamed adds the rest, and all of it", () => {
    expect(texts([piece("a", "Hello "), piece("b", "th"), whole("b", "three and more")], host)).toBe("Hello |th|ree and more");
    expect(texts([piece("a", "Yes"), whole("b", "Yes, sir")], host)).toBe("Yes|Yes, sir");
  });
  it("one agent streams, and the other answers in one piece", () => {
    const once = (author: string, text: string): Obj => ev(author, text, { finishReason: "STOP" });
    expect(texts([piece("a", "same"), once("b", "same"), whole("a", "same")], host)).toBe("same|same");
    expect(texts([piece("a", "He"), once("b", "Hello"), piece("a", "llo"), whole("a", "Hello")], host)).toBe("He|Hello|llo");
    expect(texts([once("b", "same"), piece("a", "same"), whole("a", "same")], host)).toBe("same|same");
  });
  it("two agents that say the same are both shown", () => {
    expect(texts([piece("a", "Yes"), piece("b", "Yes"), whole("a", "Yes"), whole("b", "Yes")], host)).toBe("Yes|Yes");
  });
  it("a later reply of the same words is a new one", () => {
    expect(texts([piece("a", "Yes"), piece("b", "No"), whole("a", "Yes"), whole("b", "No"), piece("a", "Yes"), whole("a", "Yes")], host)).toBe("Yes|No|Yes");
  });
});
