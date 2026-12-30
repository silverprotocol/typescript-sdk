/**
 * ADK's Live usage report. The Live aggregator yields it as an event of its own,
 * between a message's streamed text and ADK's repeat of that text. Up to
 * @google/adk 2.6.0 it holds Gemini Live's counters (`responseTokenCount`,
 * `responseTokensDetails`); from 2.7.0 the same counts under generateContent's
 * names. A generateContent response can have the same shape, so its counts are
 * read as Live's only in an invocation that shows it is Live. The natives follow
 * the shapes both versions' engines yield; the negative controls do not.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const base: Obj = { invocationId: "inv-1", author: "live", id: "e", timestamp: 1, longRunningToolIds: [], actions: { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} }, modelVersion: "gemini-live-2.5-flash-preview" };
/** ADK yields a transcription and a session update without a model version. */
const { modelVersion: _model, ...unversioned } = base;
const text = (t: string, extra: Obj = {}): Obj => ({ ...base, content: { role: "model", parts: [{ text: t }] }, ...extra });
const partial = (t: string): Obj => text(t, { partial: true });
const repeat = (t: string, extra: Obj = {}): Obj => text(t, { partial: false, ...extra });
const done: Obj = { ...base, turnComplete: true };
const AUDIO: JsonValue = [{ modality: "AUDIO", tokenCount: 25 }];
const PROMPT: JsonValue = [{ modality: "TEXT", tokenCount: 609 }];
/** One report under each version's names: the counts of a recorded Live session. */
const counts: Obj = { promptTokenCount: 609, thoughtsTokenCount: 256, totalTokenCount: 634, promptTokensDetails: PROMPT };
const until260: Obj = { ...base, usageMetadata: { ...counts, responseTokenCount: 25, responseTokensDetails: AUDIO } };
const from270: Obj = { ...base, usageMetadata: { ...counts, candidatesTokenCount: 25, candidatesTokensDetails: AUDIO } };

function drive(natives: Obj[], host = false): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: host });
  const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(host ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const r = new Reducer();
  for (const e of out) {
    expect(() => AgEvent.parse(e)).not.toThrow();
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  return out;
}
const folded = (natives: Obj[]): unknown => {
  const r = new Reducer();
  for (const e of drive(natives)) r.push(e);
  return r.result();
};
const deltas = (out: AgEvent[]): string[] => out.flatMap((e) => (e.type === "text.delta" ? [String(Reflect.get(e, "delta"))] : []));
const usage = (out: AgEvent[]): unknown => out.flatMap((e) => (/^turn\.(done|error|abort)$/.test(e.type) ? [Reflect.get(e, "usage")] : []));
const details = (out: AgEvent[]): unknown[] => 
  out.flatMap((e) => {
    const metadata: unknown = e.type === "message.metadata" ? Reflect.get(e, "metadata") : undefined;
    return typeof metadata === "object" && metadata !== null ? [Reflect.get(metadata, "usageDetails")] : [];
  });

describe("createAdkNormalizer — ADK's Live usage report under either version's counter names", () => {
  it("the text ADK repeats after the report renders once, wherever the report and other Live records fall", () => {
    const input: Obj[] = [{ ...unversioned, partial: true, inputTranscription: { text: "Hey", finished: false } }, { ...unversioned, partial: false, inputTranscription: { text: "Hey", finished: true } }];
    const transcription: Obj[] = [{ ...unversioned, partial: true, outputTranscription: { text: "Hello", finished: false } }, { ...unversioned, partial: false, outputTranscription: { text: "Hello", finished: true } }];
    const grounding: Obj = { ...base, groundingMetadata: { webSearchQueries: ["q"] } };
    for (const report of [until260, from270]) {
      for (const host of [false, true]) {
        for (const [label, natives] of [
          ["before the repeat", [partial("Hel"), partial("lo"), report, repeat("Hello"), done]],
          ["between the chunks", [partial("Hel"), report, partial("lo"), repeat("Hello"), done]],
          ["twice", [partial("Hel"), report, partial("lo"), report, repeat("Hello"), done]],
          ["after a transcription", [partial("Hel"), partial("lo"), ...transcription, report, repeat("Hello"), done]],
          ["after an input transcription alone", [partial("Hel"), partial("lo"), ...input, repeat("Hello"), done]],
          ["after an output transcription alone", [partial("Hel"), partial("lo"), ...transcription, repeat("Hello"), done]],
          ["after a sub-agent's", [partial("Hel"), partial("lo"), report, repeat("Hello"), done].map((e): Obj => ({ ...e, branch: "root.live" }))],
          ["with grounding on the repeat", [partial("Hel"), partial("lo"), report, repeat("Hello", { groundingMetadata: { webSearchQueries: ["q"] } }), done]],
          ["after an interrupted grounding record", [partial("Hel"), partial("lo"), { ...grounding, interrupted: true }, repeat("Hello"), done]],
          ["after a grounding record alone", [partial("Hel"), partial("lo"), grounding, repeat("Hello"), done]],
          ["after a grounding record", [partial("Hel"), partial("lo"), grounding, report, repeat("Hello"), done]],
        ] as Array<[string, Obj[]]>) expect(deltas(drive(natives, host)), `${label} host=${host}`).toEqual(["Hel", "lo"]);
      }
    }
  });

  it("both versions' reports fold the same, with the same usage and per-modality details; thoughts count as output", () => {
    const stream = (report: Obj): Obj[] => [partial("Hel"), partial("lo"), report, repeat("Hello"), done];
    const run = (report: Obj): AgEvent[] => drive(stream(report));
    expect(folded(stream(from270))).toEqual(folded(stream(until260)));
    const branch = (e: Obj): Obj => ({ ...e, branch: "root.live" });
    expect(folded(stream(from270).map(branch))).toEqual(folded(stream(until260).map(branch)));
    // Evidence before the report: the details ride at the report, as before.
    const early: Obj = { ...unversioned, liveSessionResumptionUpdate: { newHandle: "h" } };
    expect(drive([early, ...stream(from270)])).toEqual(drive([early, ...stream(until260)]));
    expect(details(drive([from270, from270, done]))).toEqual([[{ promptTokensDetails: PROMPT, responseTokensDetails: AUDIO }, { promptTokensDetails: PROMPT, responseTokensDetails: AUDIO }]]);
    expect(usage(run(from270))).toEqual([{ inputTokens: 609, outputTokens: 281, totalTokens: 890, totalTokensRaw: 634, reasoningTokens: 256, cumulative: false }]);
    expect(details(run(from270))).toEqual([[{ promptTokensDetails: PROMPT, responseTokensDetails: AUDIO }]]);
  });

  it("text of its own after a report is not taken for the repeat: it renders in full", () => {
    for (const report of [until260, from270]) {
      for (const own of ["A longer reply than the first.", "No", "Bye"]) expect(deltas(drive([partial("Hel"), partial("lo"), report, repeat(own), done])).join("|"), own).toBe(`Hel|lo|${own}`);
    }
  });

  it("text of its own that extends what streamed since a 2.7.0 report renders only its rest", () => {
    expect(deltas(drive([partial("Hel"), partial("lo"), from270, partial("Bye"), repeat("Bye now"), done]))).toEqual(["Hel", "lo", "Bye", " now"]);
  });

  it("only a text with every mark of the aggregator's repeat is taken for one after a 2.7.0 report: each other shape renders in full", () => {
    const usageMetadata: Obj = { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 };
    for (const own of [text("Hello"), repeat("Hello", { finishReason: "STOP" }), repeat("Hello", { usageMetadata }), repeat("Hello", { turnComplete: true })]) expect(deltas(drive([partial("Hel"), partial("lo"), from270, own], true)), JSON.stringify(own)).toEqual(["Hel", "lo", "Hello"]);
  });

  it("citations that only the repeat carries are attached to the text that streamed", () => {
    const groundingMetadata: Obj = { groundingChunks: [{ web: { uri: "https://example.com/a", title: "A" } }], groundingSupports: [{ segment: { startIndex: 0, endIndex: 5, text: "Hello" }, groundingChunkIndices: [0] }] };
    const cited = (out: AgEvent[]): number => out.filter((e) => e.type === "text.end" && Reflect.get(e, "citations") !== undefined).length;
    expect(cited(drive([repeat("Hello", { groundingMetadata }), done]))).toBe(1);
    for (const report of [until260, from270]) expect(cited(drive([partial("Hel"), partial("lo"), report, repeat("Hello", { groundingMetadata }), done]))).toBe(1);
  });

  it("a record that ends the message closes its text: the same text after it is new text", () => {
    for (const ending of [{ ...from270, errorCode: "E" }, { ...until260, errorCode: "E" }, { ...until260, errorMessage: "E" }, { ...until260, turnComplete: true }, { ...base, groundingMetadata: { webSearchQueries: ["q"] }, turnComplete: true }, { ...base, groundingMetadata: { webSearchQueries: ["q"] }, errorCode: "E" }, { ...from270, finishReason: "MAX_TOKENS", partial: false, errorCode: "MAX_TOKENS" }] as Obj[]) {
      const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
      const out = [partial("Hello"), ending, repeat("Hello")].flatMap((e) => n.push(toJsonValue(e)));
      expect(deltas(out), JSON.stringify(ending)).toEqual(["Hello", "Hello"]);
    }
  });

  it("a later message's text renders once too, after an earlier message's report", () => {
    for (const report of [until260, from270]) expect(deltas(drive([partial("Hel"), partial("lo"), report, partial("Wor"), partial("ld"), report, repeat("World"), done]))).toEqual(["Hel", "lo", "Wor", "ld"]);
  });

  it("does not read a generateContent usage report as Live's (negative control)", () => {
    const inclusive: Obj = { promptTokenCount: 10, candidatesTokenCount: 30, thoughtsTokenCount: 20, totalTokenCount: 40, promptTokensDetails: PROMPT };
    const evidence: Obj = { ...unversioned, liveSessionResumptionUpdate: { newHandle: "h" } };
    for (const [label, natives] of [
      ["the streaming close", [{ ...base, usageMetadata: inclusive, partial: false, finishReason: "STOP" }]],
      ["a content-less response", [{ ...base, usageMetadata: inclusive, finishReason: "STOP" }]],
      ["with content", [text("Hi", { usageMetadata: inclusive, finishReason: "STOP" })]],
      ["without a model version", [{ invocationId: "inv-1", author: "live", usageMetadata: inclusive }]],
      ["a usage report alone", [{ ...base, usageMetadata: inclusive }]],
      ["partial: false, in a Live session", [evidence, { ...base, usageMetadata: inclusive, partial: false }]],
      ["without a model version, in a Live session", [evidence, { invocationId: "inv-1", author: "live", usageMetadata: inclusive }]],
      ["with a state change, in a Live session", [evidence, { ...base, usageMetadata: inclusive, actions: { stateDelta: { k: 1 } } }]],
    ] as Array<[string, Obj[]]>) {
      const out = drive(natives, true);
      expect(usage(out), label).toEqual([{ inputTokens: 10, outputTokens: 30, totalTokens: 40, reasoningTokens: 20, cumulative: false }]);
      expect(details(out), label).toEqual([]);
    }
  });

  it("an after-model callback's response without content, as @google/adk 2.7.0 yields it, keeps generateContent's counts, beside a call with content", () => {
    const counted = (extra: Obj): Obj => ({ promptTokenCount: 10, ...extra });
    const first = text("Hi", { finishReason: "STOP", usageMetadata: counted({ candidatesTokenCount: 7, totalTokenCount: 17 }) });
    const contentLess: Obj = { ...base, usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25, promptTokensDetails: PROMPT } };
    for (const natives of [[first, contentLess], [contentLess, first]]) {
      const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
      const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.push({ type: "__host_complete__" }), ...n.flush()];
      expect(usage(out)).toEqual([{ inputTokens: 30, outputTokens: 12, totalTokens: 42, cumulative: false }]);
      expect(details(out)).toEqual([]);
    }
  });

  it("each event only a Live session yields is evidence for a generation cut off before its turnComplete", () => {
    const counted = (out: AgEvent[]): unknown => out.flatMap((e) => (/^(message\.end|turn\.(done|error|abort))$/.test(e.type) && Reflect.get(e, "usage") !== undefined ? [Reflect.get(e, "usage")] : []))[0];
    for (const [label, evidence] of [
      ["interrupted", { ...base, interrupted: true }],
      ["an input transcription", { ...unversioned, partial: true, inputTranscription: { text: "Hey", finished: false } }],
      ["an output transcription", { ...unversioned, partial: true, outputTranscription: { text: "Hel", finished: false } }],
      ["a session resumption update", { ...unversioned, liveSessionResumptionUpdate: { newHandle: "h" } }],
      ["goAway", { ...unversioned, goAway: { timeLeft: "10s" } }],
      ["a bare turnComplete with grounding metadata", { ...base, turnComplete: true, groundingMetadata: { webSearchQueries: ["q"] } }],
    ] as Array<[string, Obj]>) {
      for (const host of [false, true]) {
        const natives = label.startsWith("a bare") ? [partial("Hel"), from270, evidence] : [partial("Hel"), evidence, from270];
        const out = drive(natives, host);
        expect(counted(out), `${label} host=${host}`).toMatchObject({ outputTokens: 281, totalTokens: 890, totalTokensRaw: 634 });
        expect(details(out), `${label} host=${host}`).toEqual([[{ promptTokensDetails: PROMPT, responseTokensDetails: AUDIO }]]);
      }
    }
  });

  it("a report under Live's own counter name is evidence itself; one under the other name is not, in a stream cut off right after it", () => {
    expect(details(drive([partial("Hel"), until260]))).toEqual([[{ promptTokensDetails: PROMPT, responseTokensDetails: AUDIO }]]);
    expect(details(drive([partial("Hel"), from270]))).toEqual([]);
  });

  it("a report's usage details ride even when an error closed its turn before the evidence came, and the fold stays in sync", () => {
    const error: Obj = { ...base, errorCode: "INTERNAL", errorMessage: "The session failed." };
    const evidence: Obj = { ...unversioned, liveSessionResumptionUpdate: { newHandle: "h" } };
    expect(details(drive([partial("Hel"), from270, error, evidence]))).toEqual([[{ promptTokensDetails: PROMPT, responseTokensDetails: AUDIO }]]);
  });

  it("a usage report on an interruption is no record between a message's text and its repeat: the text after it is new text", () => {
    for (const report of [until260, from270]) expect(deltas(drive([partial("Hello"), { ...report, interrupted: true }, repeat("Hello"), done])), JSON.stringify(report["usageMetadata"])).toEqual(["Hello", "Hello"]);
  });

  it("a turnComplete beside anything else is no evidence (negative control)", () => {
    const report: Obj = { ...base, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 30, thoughtsTokenCount: 20, totalTokenCount: 40, promptTokensDetails: PROMPT } };
    for (const [label, ending] of [
      ["without a model version", { ...unversioned, turnComplete: true }],
      ["with content", text("Hi", { turnComplete: true })],
      ["with a finish reason", { ...base, turnComplete: true, finishReason: "STOP" }],
      ["with an interaction id", { ...base, turnComplete: true, interactionId: "i-1" }],
    ] as Array<[string, Obj]>) {
      const out = drive([report, ending], true);
      expect(usage(out), label).toEqual([{ inputTokens: 10, outputTokens: 30, totalTokens: 40, reasoningTokens: 20, cumulative: false }]);
      expect(details(out), label).toEqual([]);
    }
  });

  it("a report with no output counter leaves its turn's other reports Live's", () => {
    const without: Obj = { ...base, usageMetadata: { promptTokenCount: 5, totalTokenCount: 5 } };
    for (const natives of [[without, from270, done], [from270, without, done]]) expect(usage(drive(natives))).toEqual([{ inputTokens: 614, outputTokens: 281, totalTokens: 895, totalTokensRaw: 639, reasoningTokens: 256, cumulative: false }]);
  });

  it("a turn whose reports are not all bare ones keeps generateContent's counts, whatever the invocation showed (negative control)", () => {
    const evidence: Obj = { ...unversioned, liveSessionResumptionUpdate: { newHandle: "h" } };
    const inclusive = (n: number): Obj => ({ promptTokenCount: n, candidatesTokenCount: 30, thoughtsTokenCount: 20, totalTokenCount: n + 30 });
    const bare: Obj = { ...base, usageMetadata: inclusive(10) };
    const beside: Obj = { ...base, partial: false, usageMetadata: inclusive(20) };
    for (const natives of [[evidence, bare, beside], [evidence, beside, bare]]) expect(usage(drive(natives, true))).toEqual([{ inputTokens: 30, outputTokens: 60, totalTokens: 90, reasoningTokens: 40, cumulative: false }]);
  });

  it("after such a response, a later call's text is read as if the report had ended the call, streamed or not", () => {
    const close = (t: string): Obj => text(t, { partial: false, finishReason: "STOP", usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    expect(deltas(drive([partial("Done."), from270, close("Done.")], true))).toEqual(["Done.", "Done."]);
    expect(deltas(drive([partial("Done."), from270, partial("Do"), partial("ne."), close("Done.")], true))).toEqual(["Done.", "Do", "ne."]);
    expect(deltas(drive([partial("Done."), from270, partial("Done. "), partial("Bye."), close("Done. Bye.")], true))).toEqual(["Done.", "Done. ", "Bye."]);
  });
});

describe("a Live session as Gemini gives it (seen in a real one, with @google/adk 2.7.0)", () => {
  const live = (more: Obj): Obj => ({ ...unversioned, ...more });
  const handle = live({ liveSessionResumptionUpdate: { newHandle: "h", resumable: true } });
  const said = (t: string): Obj => ({ ...live({ inputTranscription: { text: t, finished: true } }), author: "user", partial: false });
  const begins = (natives: Obj[]): [string, string][] => {
    const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
    const out = [...natives, { type: "__host_complete__" }].flatMap((e) => n.push(structuredClone(e)));
    return [...out, ...n.flush()].flatMap((e): [string, string][] => (e.type === "turn.start" || e.type === "message.start" ? [[e.type, String(Reflect.get(e, "role") ?? "")]] : []));
  };

  it("begins with an event about the connection: it opens no message, so the person's words come first", () => {
    const spoken = [said("What is the weather?"), text("Sunny."), done];
    expect(begins([handle, ...spoken])).toEqual([["turn.start", ""], ["message.start", "user"], ["message.start", "assistant"]]);
    expect(begins([handle, ...spoken])).toEqual(begins(spoken));
    for (const only of [handle, { ...handle, modelVersion: "m" }, live({ goAway: { timeLeft: "5s" } })]) expect(begins([only])).toEqual([]);
  });
  it("such an event with something more in it still counts", () => {
    expect(begins([{ ...handle, content: { role: "model", parts: [{ text: "Hi." }] } }, done])).toEqual([["turn.start", ""], ["message.start", "assistant"]]);
    expect(begins([{ ...handle, actions: { stateDelta: { x: 1 } } }, done])[0]).toEqual(["turn.start", ""]);
  });
  it("a tool that needs a yes: ADK goes on without one, so nobody is asked, and the call shows as failed", () => {
    const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
    const part = (role: string, one: Obj, more: Obj = {}): Obj => live({ content: { role, parts: [one] }, ...more });
    const natives = [handle, part("model", { functionCall: { id: "c1", name: "book", args: {} } }), part("user", { functionResponse: { id: "c1", name: "book", response: { error: "This tool call requires confirmation, please approve or reject." } } }, { actions: { requestedToolConfirmations: { c1: { hint: "Book?", confirmed: false } } } }), text("I could not."), done, { type: "__host_complete__" }];
    const out = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
    expect(out.flatMap((e) => (/^(hitl|tool\.done|turn\.done)/.test(e.type) ? [[e.type, Reflect.get(e, "outcome")]] : []))).toMatchObject([["tool.done", "error"], ["turn.done", { type: "success" }]]);
  });
});
