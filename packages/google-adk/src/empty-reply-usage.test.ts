/**
 * The tokens of a reply with no content, which ends at a limit or a block. In SSE, ADK yields the
 * chunk itself, without `partial`, and then the event that closes the call, `partial: false`, with
 * the same count (utils/streaming_utils.js, @google/adk 2.0.0 to 2.7.0). It is one call.
 */
import { AgUsage, type JsonValue, toJsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const count = (thoughts: number, prompt = 10): Obj => ({ usageMetadata: { promptTokenCount: prompt, thoughtsTokenCount: thoughts, totalTokenCount: prompt + thoughts } });
const chunk = (reason: string, thoughts = 100, extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", finishReason: reason, errorCode: reason, ...count(thoughts), ...extra });
const close = (reason: string, thoughts = 100, extra: Obj = {}): Obj => chunk(reason, thoughts, { partial: false, ...extra });

function total(natives: Obj[], hostCompletion = true): unknown[] {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
  const events = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  return events.flatMap((e) => (e.type === "turn.done" || e.type === "turn.error" ? [AgUsage.parse(e.usage).totalTokens] : []));
}

describe("the tokens of a reply with no content", () => {
  it("count once, at a limit and at a block, with and without the host's completion", () => {
    for (const reason of ["MAX_TOKENS", "SAFETY", "PROHIBITED_CONTENT"])
      for (const host of [true, false]) expect(total([chunk(reason), close(reason)], host), reason).toEqual([110]);
  });

  it("count once when only the closing event has a part, a signature", () => {
    expect(total([chunk("MAX_TOKENS"), close("MAX_TOKENS", 100, { content: { role: "model", parts: [{ text: "", thoughtSignature: "AA==" }] } })])).toEqual([110]);
  });

  it("count for each of two calls, streamed or not", () => {
    expect(total([chunk("MAX_TOKENS"), close("MAX_TOKENS"), chunk("MAX_TOKENS"), close("MAX_TOKENS")])).toEqual([220]);
    // Without streaming no event closes a call: two that look the same are two.
    expect(total([chunk("MAX_TOKENS"), chunk("MAX_TOKENS")])).toEqual([220]);
  });

  it("count apart for another agent, another prompt, and a relayed event", () => {
    expect(total([chunk("MAX_TOKENS"), close("MAX_TOKENS", 100, { author: "b" })])).toEqual([220]);
    expect(total([chunk("MAX_TOKENS"), close("MAX_TOKENS", 100, count(100, 20))])).toEqual([230]);
    // Another text of the error is another error (spec §8.0 item 35).
    expect(total([chunk("SAFETY", 100, { errorMessage: "Blocked." }), close("SAFETY", 100, { errorMessage: "Blocked again." })])).toEqual([220]);
    // An event with a code of its own is not the call's close, also after the turn has closed.
    expect(total([chunk("SAFETY"), close("SAFETY", 100, { errorCode: "OTHER" })], false)).toEqual([110, 110]);
    // A chunk in between belongs to another call.
    expect(total([chunk("MAX_TOKENS"), chunk("STOP", 1, { partial: true, content: { role: "model", parts: [{ text: "Hi" }] } }), close("MAX_TOKENS")])).toEqual([220]);
    const relayed: Obj = { customMetadata: { "a2a:response": { kind: "task" } } };
    expect(total([chunk("MAX_TOKENS", 100, relayed), close("MAX_TOKENS")])).toEqual([220]);
  });
});
