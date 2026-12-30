/**
 * A turn's usage is the sum of its replies' reports. A count that one of them leaves out isn't known for the whole turn, and is
 * left out of the sum, unless that report's own total shows that there was nothing to count (spec §8.0 item 4).
 */
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (part: Obj, more: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts: [part] }, ...more });
const LIVE: Obj = { invocationId: "i", author: "a", liveSessionResumptionUpdate: { newHandle: "h" } };
const COMPLETE: Obj = { type: "__host_complete__" };
const A: Obj = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 };
const B: Obj = { promptTokenCount: 20, candidatesTokenCount: 4, totalTokenCount: 24 };
const less = (report: Obj, ...names: string[]): Obj => Object.fromEntries(Object.entries(report).filter(([k]) => !names.includes(k)));

/** One turn with a reply for each report, the last one without a call; and the usage at its end. */
function usageOf(reports: Obj[], { end = COMPLETE, live = false }: { end?: Obj; live?: boolean } = {}): unknown {
  const n = createAdkNormalizer({ hostCompletion: true });
  const natives = reports.flatMap((usageMetadata, i) => {
    if (i === reports.length - 1) return [ev({ text: "Done." }, { usageMetadata, finishReason: "STOP" })];
    const id = `c${i}`;
    return [ev({ functionCall: { id, name: "t", args: {} } }, { usageMetadata }), { ...ev({ functionResponse: { id, name: "t", response: { ok: true } } }), content: { role: "user", parts: [{ functionResponse: { id, name: "t", response: { ok: true } } }] } }];
  });
  const out = [...(live ? [LIVE] : []), ...natives, end].flatMap((e) => n.push(e)).concat(n.flush());
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  return out.flatMap((e) => ((e.type === "turn.done" || e.type === "turn.error") && e.usage !== undefined ? [e.usage] : [])).at(-1);
}

describe("a count that one reply of a turn leaves out", () => {
  it.each([
    ["none", A, { inputTokens: 30, outputTokens: 9, totalTokens: 39 }],
    ["the total", less(A, "totalTokenCount"), { inputTokens: 30, outputTokens: 9 }],
    ["the input", less(A, "promptTokenCount"), { outputTokens: 9, totalTokens: 39 }],
    ["the output", less(A, "candidatesTokenCount"), { inputTokens: 30, totalTokens: 39 }],
  ] as [string, Obj, Obj][])("%s: the turn has the others, whichever reply it is", (_what, report, expected) => {
    for (const reports of [[report, B], [B, report]]) expect(usageOf(reports)).toEqual({ ...expected, cumulative: false });
  });

  it("a report without any count is none: the turn has the sum of the others", () => {
    for (const empty of [{}, { trafficType: "ON_DEMAND" }, { promptTokensDetails: [{ modality: "TEXT", tokenCount: 1 }] }]) {
      for (const reports of [[empty, A, B], [A, empty, B], [A, B, empty]]) expect(usageOf(reports as Obj[]), JSON.stringify(reports)).toEqual({ inputTokens: 30, outputTokens: 9, totalTokens: 39, cumulative: false });
    }
  });

  it("is nothing to add where the reply's own total shows it: a reply that only thought", () => {
    expect(usageOf([{ promptTokenCount: 10, thoughtsTokenCount: 100, totalTokenCount: 110 }, B])).toEqual({ inputTokens: 30, outputTokens: 104, reasoningTokens: 100, totalTokens: 134, cumulative: false });
    expect(usageOf([{ promptTokenCount: 10, totalTokenCount: 10 }, B])).toEqual({ inputTokens: 30, outputTokens: 4, totalTokens: 34, cumulative: false });
  });

  it("thinking, cached input and tool use: nothing to add, as the README says", () => {
    const more = { ...A, thoughtsTokenCount: 3, cachedContentTokenCount: 2, toolUsePromptTokenCount: 1, totalTokenCount: 19 };
    expect(usageOf([more, B])).toEqual({ inputTokens: 30, outputTokens: 12, reasoningTokens: 3, cacheReadTokens: 2, toolUseInputTokens: 1, totalTokens: 43, cumulative: false });
  });

  it("reports without any count alone: the turn has no usage", () => {
    expect(usageOf([{}])).toBeUndefined();
    expect(usageOf([{ trafficType: "ON_DEMAND" }, {}])).toBeUndefined();
  });

  it("a report with a side count alone lacks the three others", () => {
    expect(usageOf([{ thoughtsTokenCount: 7 }, B])).toEqual({ reasoningTokens: 7, cumulative: false });
    expect(usageOf([{ cachedContentTokenCount: 3 }, B])).toEqual({ cacheReadTokens: 3, cumulative: false });
  });

  it("one that no reply reports is absent, and one reply alone keeps what it has", () => {
    for (const reports of [[A, B].map((r) => less(r, "totalTokenCount")), [less(A, "totalTokenCount")]]) expect(Object.keys(usageOf(reports) as object)).toEqual(["inputTokens", "outputTokens", "cumulative"]);
  });

  it("stays out when the app reports a failure with its own counts, which are added to the others", () => {
    const end: Obj = { type: "__host_error__", code: "E", message: "No.", usage: { inputTokens: 100, outputTokens: 100, totalTokens: 200 } };
    const failing = (report: Obj): unknown => usageOf([report, B, B].slice(0, 2), { end });
    expect(failing(A)).toMatchObject({ inputTokens: 130, outputTokens: 109, totalTokens: 239 });
    expect(failing(less(A, "candidatesTokenCount"))).toEqual({ inputTokens: 130, totalTokens: 239, cumulative: false });
  });

  it("on Live, where the total is made of the other two, it goes with them", () => {
    const live = (r: Obj): Obj => ({ ...less(r, "candidatesTokenCount"), ...(r["candidatesTokenCount"] !== undefined ? { responseTokenCount: r["candidatesTokenCount"] } : {}) });
    expect(usageOf([live(A), live(B)], { live: true })).toMatchObject({ inputTokens: 30, outputTokens: 9, totalTokens: 39 });
    expect(usageOf([live(less(A, "promptTokenCount")), live(B)], { live: true })).toEqual({ outputTokens: 9, cumulative: false });
  });
});
