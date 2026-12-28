/**
 * A summary ADK has a model write of the older part of a conversation is a `compaction`
 * block (spec §2) and no text of the agent. ADK yields it in the run of an agent with
 * `contextCompactors` (author `system`, `isCompacted`, the text in `content` and again in
 * `compactedContent`); one made after a run stands in the session, in `actions.compaction`.
 */
import { AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const TEXT = "Earlier: the user asked for a refund.";
const event = (parts: JsonValue[], extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...extra });
const summary = (parts: JsonValue[] = [{ text: TEXT }], extra: Obj = {}): Obj => event(parts, { author: "system", isCompacted: true, startTime: 1, endTime: 2, compactedContent: TEXT, ...extra });
const answer = event([{ text: "Here you go." }], { turnComplete: true, finishReason: "STOP" });
const RECORD = { startTimestamp: 1, endTimestamp: 2, compactedContent: { role: "model", parts: [{ text: TEXT }] } };

function drive(natives: unknown[], hostCompletion = true, carrySummary: boolean | "not set" = true) {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion, ...(carrySummary !== "not set" ? { carrySummary } : {}) });
  const events = [...natives.flatMap((e) => n.push(e)), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const reader = new Reducer();
  for (const e of events) {
    AgEvent.parse(e);
    reader.push(e);
  }
  expect(reader.needsResync).toBe(false);
  const { messages } = reader.result();
  return { events, messages: messages.map((m) => ({ name: m.agentName, content: m.content })), text: JSON.stringify(events) };
}
const times = (text: string, part: string): number => text.split(part).length - 1;

describe("a summary in the run, with carrySummary", () => {
  it.each([true, false])("is one block of its own kind, once, and the answer stays the agent's (hostCompletion %s)", (host) => {
    const { events, messages, text } = drive([summary(), answer], host);
    expect(messages).toEqual([
      { name: "system", content: [{ type: "compaction", text: TEXT }, { type: "provider-raw", vendor: "google", raw: { isCompacted: true, startTime: 1, endTime: 2 } }] },
      { name: "a", content: [{ type: "text", text: "Here you go." }] },
    ]);
    expect(times(text, TEXT)).toBe(1);
    expect(events.filter((e) => e.type === "text.delta")).toHaveLength(1);
  });

  it("another copy than the text is kept", () => {
    const { text } = drive([summary([{ text: TEXT }], { compactedContent: "Another." }), answer]);
    expect([times(text, TEXT), times(text, '"compactedContent":"Another."')]).toEqual([1, 1]);
  });

  it("the copy alone is the block", () => {
    const { messages, text } = drive([{ invocationId: "i", author: "system", isCompacted: true, compactedContent: TEXT }, answer]);
    expect(messages[0]?.content[0]).toEqual({ type: "compaction", text: TEXT });
    expect(times(text, TEXT)).toBe(1);
  });

  it("two texts are two blocks; a picture, a thought, a signature and a citation beside them go on as before", () => {
    const cited: Obj = { groundingMetadata: { groundingChunks: [{ web: { uri: "https://web.test/1", title: "One" } }], groundingSupports: [{ segment: { text: "One.", endIndex: 4 }, groundingChunkIndices: [0] }] } };
    const { messages, text } = drive([summary([{ text: "One.", thoughtSignature: "U0lH" }, { inlineData: { mimeType: "image/png", data: "AA==" } }, { text: "hm", thought: true }, { text: "Two." }], { compactedContent: "One.Two.", ...cited }), answer]);
    expect(messages[0]?.content.map((b) => b.type)).toEqual(["compaction", "provider-raw", "image", "reasoning", "compaction", "provider-raw", "provider-raw"]);
    expect(text).toContain('"thoughtSignature":"U0lH"');
    expect(text).toContain('"groundingSupports"');
  });
});

describe("a summary made after a run, with carrySummary", () => {
  it.each([["ADK for JavaScript", { compaction: RECORD }], ["ADK for Python", { compaction: { start_timestamp: 1, end_timestamp: 2, compacted_content: RECORD.compactedContent } }]])("is a block too, its times beside it: %s", (_name, actions) => {
    const { messages, text } = drive([{ invocationId: "i", author: "user", actions }, answer]);
    expect(messages[0]?.content[0]).toEqual({ type: "compaction", text: TEXT });
    expect(times(text, TEXT)).toBe(1);
    expect(messages[0]?.content[1]).toMatchObject({ type: "provider-raw", raw: { compaction: _name.endsWith("Python") ? { start_timestamp: 1, end_timestamp: 2 } : { startTimestamp: 1, endTimestamp: 2 } } });
  });

  it("as ADK for JavaScript stores it, with the text in the actions and beside them: one block", () => {
    const { messages, text } = drive([{ invocationId: "i", author: "user", isCompacted: true, startTime: 1, endTime: 2, compactedContent: TEXT, actions: { compaction: RECORD } }, answer]);
    expect(messages[0]?.content).toEqual([
      { type: "compaction", text: TEXT },
      { type: "provider-raw", vendor: "google", raw: { compaction: { startTimestamp: 1, endTimestamp: 2 } } },
      { type: "provider-raw", vendor: "google", raw: { isCompacted: true, startTime: 1, endTime: 2 } },
    ]);
    expect(times(text, TEXT)).toBe(1);
  });

  it("one that holds more than text rides as it came", () => {
    const compaction: Obj = { ...RECORD, compactedContent: { role: "model", parts: [{ text: TEXT }, { fileData: { fileUri: "gs://b/f", mimeType: "text/plain" } }] } };
    const { messages } = drive([event([{ text: "Hi." }], { actions: { compaction } }), answer]);
    expect(messages[0]?.content.filter((b) => b.type === "compaction")).toEqual([]);
    expect(messages[0]?.content).toContainEqual({ type: "provider-raw", vendor: "google", raw: { compaction } });
  });

  it("after the end of a turn it opens none: whole, in the event for late values", () => {
    const { events } = drive([answer, { invocationId: "i", author: "user", actions: { compaction: RECORD } }], false);
    expect(events.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(events.find((e) => e.type === "ext.google.after-turn")).toMatchObject({ native: { compaction: RECORD } });
  });
});

describe("by default the text of a summary stays on the server", () => {
  const SIGN = { type: "compaction" };
  const byDefault = (natives: unknown[], hostCompletion = true) => {
    const out = drive(natives, hostCompletion, "not set");
    expect(out.text).not.toContain("refund");
    expect(drive(natives, hostCompletion, false).text).toBe(out.text);
    return out;
  };

  it.each([true, false])("in the run: a sign in a message of its own, the times, and the agent's answer (hostCompletion %s)", (host) => {
    const { messages, events } = byDefault([summary(), answer], host);
    expect(messages).toEqual([
      { name: "system", content: [SIGN, { type: "provider-raw", vendor: "google", raw: { isCompacted: true, startTime: 1, endTime: 2 } }] },
      { name: "a", content: [{ type: "text", text: "Here you go." }] },
    ]);
    expect(events.at(-1)?.type).toBe("turn.done");
  });

  it("between two texts of the agent too", () => {
    const { messages } = byDefault([event([{ text: "One." }]), summary(), answer]);
    expect(messages.map(({ name, content }) => [name, content[0]?.type])).toEqual([["a", "text"], ["system", "compaction"], ["a", "text"]]);
  });

  it("in a stored event of either ADK, alone or with a copy: one sign", () => {
    const python = { start_timestamp: 1, end_timestamp: 2, compacted_content: RECORD.compactedContent };
    for (const stored of [{ actions: { compaction: RECORD } }, { actions: { compaction: python } }, { isCompacted: true, startTime: 1, endTime: 2, compactedContent: TEXT, actions: { compaction: RECORD } }] as Obj[]) {
      const { messages, text } = byDefault([{ invocationId: "i", author: "user", ...stored }, answer]);
      expect(messages.flatMap((m) => m.content).filter((b) => b.type === "compaction")).toEqual([SIGN]);
      expect(text).toMatch(/"(startTimestamp|start_timestamp)":1/);
    }
  });

  it("wherever else the event goes: late, a chunk, one the facet can't read, a thought, a signed text", () => {
    byDefault([answer, { invocationId: "i", author: "user", actions: { compaction: RECORD } }], false);
    byDefault([answer, summary()], false);
    byDefault([summary([{ text: TEXT }], { partial: true }), answer]);
    byDefault([summary([{ text: TEXT, thought: true }, { text: TEXT, thoughtSignature: "U0lH" }]), answer]);
    for (const odd of [{ content: 7 }, { content: { parts: 7 } }, { usageMetadata: "x" }, { actions: 7 }, { invocationId: 7 }, { compactedContent: { any: [TEXT] } }] as unknown as Obj[]) byDefault([summary([{ text: TEXT }], odd), answer]);
    byDefault([{ compacted_content: TEXT }, { isCompacted: true, compactedContent: TEXT }, answer]);
  });

  it("a stored event that repeats the summary as its text, whole, in part or spaced otherwise, by any one of ADK's signs", () => {
    for (const text of [TEXT, `So far. ${TEXT}`, TEXT.slice(0, 40), TEXT.replaceAll(" ", "  ")])
      for (const sign of [{ actions: { compaction: RECORD } }, { compactedContent: TEXT }, { isCompacted: true }, { actions: { compaction: { compacted_content: TEXT } } }, { compacted_content: TEXT }, { actions: { compaction: TEXT } }] as Obj[]) {
        const { messages } = byDefault([event([{ text }], { author: "user", ...sign }), answer]);
        expect(messages.flatMap((m) => m.content).filter((b) => b.type === "compaction"), JSON.stringify(sign)).toEqual([SIGN]);
        expect(messages.flatMap((m) => m.content).filter((b) => b.type === "text")).toEqual([{ type: "text", text: "Here you go." }]);
      }
  });

  it("a member that throws takes only itself out, of a summary as of any other event", () => {
    const throwing = (e: Obj, key: string): object => Object.defineProperty({ ...e }, key, { enumerable: true, get: () => { throw new Error(TEXT); } });
    const full = { ...answer, customMetadata: { mine: 1 }, usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 }, actions: { stateDelta: { k: 1 } } };
    for (const key of ["customMetadata", "actions", "content", "isCompacted", "compactedContent", "usageMetadata"]) {
      const { [key]: _gone, ...rest } = full as Obj;
      expect(byDefault([throwing(full, key)]).text, key).toBe(byDefault([rest]).text);
      const { messages, events } = byDefault([throwing({ ...full, ...summary() }, key), answer]);
      expect(messages.flatMap((m) => m.content), key).toContainEqual(SIGN);
      expect(events.some((e) => e.type === "state.delta"), key).toBe(key !== "actions");
    }
  });

  it("what else such an event holds goes on, and the app's event is not changed", () => {
    const native = summary([{ text: TEXT }, { inlineData: { mimeType: "image/png", data: "AA==" } }], { customMetadata: { mine: 1 } });
    const before = JSON.stringify(native);
    const { messages, text } = byDefault([native, answer]);
    expect(messages[0]?.content.map((b) => b.type)).toEqual(expect.arrayContaining(["image", "compaction"]));
    expect(text).toContain('"customMetadata":{"mine":1}');
    expect(JSON.stringify(native)).toBe(before);
  });

  it("the option takes a boolean only", () => {
    expect(() => createAdkNormalizer({ carrySummary: "yes" as unknown as boolean })).toThrow();
  });
});

describe("what is no summary", () => {
  it("a text of the author `system`, an event that says it is none, and a chunk", () => {
    for (const extra of [{}, { isCompacted: false }, { isCompacted: true, partial: true }] as Obj[]) {
      const { events } = drive([event([{ text: "Hello." }], { author: "system", ...extra }), answer]);
      expect(events.filter((e) => e.type === "text.delta" && e.delta === "Hello.")).toHaveLength(1);
      expect(events.some((e) => e.type === "content.block" && JSON.stringify(e.block).includes('"type":"compaction"'))).toBe(false);
    }
  });
});
