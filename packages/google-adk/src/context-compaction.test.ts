/**
 * A summary ADK has a model write of the older part of a conversation is a `compaction`
 * block without its text (spec §2), and no text of the agent. ADK yields it in the run of an agent with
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

function drive(natives: unknown[], hostCompletion = true) {
  const n = createAdkNormalizer({ invokeId: "i", hostCompletion });
  const events = [...natives.flatMap((e) => n.push(e)), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const reader = new Reducer();
  for (const e of events) {
    AgEvent.parse(e);
    reader.push(e);
  }
  expect(reader.needsResync).toBe(false);
  const { messages } = reader.result();
  return { events, messages: messages.map((m) => ({ content: m.content })), text: JSON.stringify(events) };
}

describe("the text of a summary stays on the server", () => {
  const SIGN = { type: "compaction" };
  const byDefault = (natives: unknown[], hostCompletion = true) => {
    const out = drive(natives, hostCompletion);
    expect(out.text).not.toContain("refund");
    return out;
  };

  it.each([true, false])("in the run: a sign, the times, and the agent's answer (hostCompletion %s)", (host) => {
    const { messages, events } = byDefault([summary(), answer], host);
    expect(messages.flatMap(({ content }) => content)).toEqual([
      SIGN,
      { type: "provider-raw", vendor: "google", raw: { isCompacted: true, startTime: 1, endTime: 2 } },
      { type: "text", text: "Here you go." },
    ]);
    expect(events.at(-1)?.type).toBe("turn.done");
  });

  it("between two texts of the agent too", () => {
    const { messages } = byDefault([event([{ text: "One." }]), summary(), answer]);
    expect(messages.flatMap(({ content }) => content.map((b) => b.type))).toEqual(["text", "compaction", "provider-raw", "text"]);
  });

  it("in a stored event of either ADK, alone or with a copy: one sign", () => {
    const python = { start_timestamp: 1, end_timestamp: 2, compacted_content: RECORD.compactedContent };
    for (const stored of [{ actions: { compaction: RECORD } }, { actions: { compaction: python } }, { isCompacted: true, startTime: 1, endTime: 2, compactedContent: TEXT, actions: { compaction: RECORD } }] as Obj[]) {
      const { messages, text } = byDefault([{ invocationId: "i", author: "user", ...stored }, answer]);
      expect(messages.flatMap((m) => m.content).filter((b) => b.type === "compaction")).toEqual([SIGN]);
      expect(text).toContain('"isCompacted":true');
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

  it("nothing else of such an event goes out, wherever the text is, and its tokens count", () => {
    const deep = { any: [{ text: TEXT }] };
    const places: Obj[] = [
      { actions: { stateDelta: { memo: TEXT } } }, { actions: { artifactDelta: deep, renderUiWidgets: [deep], setModelResponse: deep, transferToAgent: TEXT } }, { actions: { compaction: { ...RECORD, note: TEXT, startTimestamp: TEXT } } },
      { customMetadata: deep }, { customMetadata: { "a2a:response": deep } }, { errorCode: TEXT, errorMessage: TEXT }, { groundingMetadata: deep }, { citationMetadata: deep }, { output: deep }, { route: TEXT }, { nodeInfo: { path: TEXT } }, { longRunningToolIds: [TEXT] },
      { modelVersion: TEXT }, { interactionId: TEXT }, { finishReason: TEXT }, { startTime: TEXT, endTime: deep, isScratchpad: TEXT }, { usageMetadata: { promptTokenCount: 5, note: TEXT } }, { inputTranscription: { text: TEXT, finished: true } }, { outputTranscription: { text: TEXT, finished: true } }, { aMemberOfTomorrow: TEXT },
    ];
    const parts: JsonValue[] = [
      { functionCall: { id: "c", name: "save", args: deep } }, { functionResponse: { id: "c", name: "save", response: deep } }, { executableCode: { code: TEXT, language: "PYTHON" } }, { codeExecutionResult: { outcome: "OUTCOME_OK", output: TEXT } },
      { inlineData: { mimeType: "text/plain", data: TEXT } }, { fileData: { fileUri: TEXT, mimeType: "text/plain" } }, { text: TEXT, thought: true }, { aPartOfTomorrow: TEXT },
    ];
    const signs = [{ isCompacted: true }, { compactedContent: TEXT }, { compacted_content: TEXT }, { actions: { compaction: RECORD } }] as Obj[];
    for (const sign of signs)
      for (const extra of [...places, ...parts.map((part): Obj => ({ content: { role: "model", parts: [part] } }))]) {
        const both = { ...sign, ...extra, ...("actions" in sign || "actions" in extra ? { actions: { ...(sign["actions"] as Obj | undefined), ...(extra["actions"] as Obj | undefined) } } : {}) };
        const native: Obj = { invocationId: "i", author: "system", ...both };
        const before = JSON.stringify(native);
        const { messages, events } = byDefault([native, answer]);
        expect(messages.flatMap((m) => m.content).filter((b) => b.type !== "provider-raw"), before).toEqual([SIGN, { type: "text", text: "Here you go." }]);
        expect(events.filter((e) => ["state.delta", "error", "tool.start", "tool.done", "ext.google.unparsed"].includes(e.type)), before).toEqual([]);
        expect(JSON.stringify(native)).toBe(before);
      }
    const usage = byDefault([summary([{ text: TEXT }], { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } }), answer]).events.at(-1);
    expect(usage).toMatchObject({ type: "turn.done", usage: { inputTokens: 100, outputTokens: 20 } });
  });

  it("a mark that can't be read counts as one; any other member that throws takes only itself out", () => {
    const throwing = (e: Obj, key: string): object => Object.defineProperty({ ...e }, key, { enumerable: true, get: () => { throw new Error(TEXT); } });
    const full: Obj = { ...answer, customMetadata: { mine: 1 }, usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 } };
    for (const key of ["customMetadata", "actions", "content", "usageMetadata"]) {
      const { [key]: _gone, ...rest } = full;
      expect(byDefault([throwing(full, key)]).text, key).toBe(byDefault([rest]).text);
      expect(byDefault([throwing(summary(), key), answer]).messages.flatMap((m) => m.content), key).toContainEqual(SIGN);
    }
    const said = event([{ text: TEXT }]);
    for (const marked of [throwing(said, "isCompacted"), throwing(said, "compactedContent"), throwing(said, "compacted_content"), { ...said, actions: throwing({}, "compaction") }])
      expect(byDefault([marked, answer]).messages.flatMap((m) => m.content)).toContainEqual(SIGN);
  });
});

describe("what is no summary", () => {
  it("a text of the author `system` and an event that says it is none", () => {
    for (const extra of [{}, { isCompacted: false }] as Obj[]) {
      const { events } = drive([event([{ text: "Hello." }], { author: "system", ...extra }), answer]);
      expect(events.filter((e) => e.type === "text.delta" && e.delta === "Hello.")).toHaveLength(1);
      expect(events.some((e) => e.type === "content.block" && JSON.stringify(e.block).includes('"type":"compaction"'))).toBe(false);
    }
  });
});
