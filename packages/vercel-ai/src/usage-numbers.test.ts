/** A usage number that isn't a real number has no form in JSON: it becomes null, and a client refuses the event. */
import { describe, expect, it } from "vitest";
import { AgEvent, Reducer } from "@silverprotocol/core";
import { createVercelNormalizer } from "./index.js";

type Usage = { [k: string]: number };
/** The AI SDK's six counters, by the name AgJSON gives them. */
const COUNTS: Usage = { inputTokens: 11, outputTokens: 7, totalTokens: 18, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 5 };

const sdkUsage = (c: Usage) => ({
  inputTokens: c["inputTokens"],
  outputTokens: c["outputTokens"],
  totalTokens: c["totalTokens"],
  inputTokenDetails: { cacheReadTokens: c["cacheReadTokens"], cacheWriteTokens: c["cacheWriteTokens"] },
  outputTokenDetails: { reasoningTokens: c["reasoningTokens"] },
});

/** A run whose step and whole report these counts, as a client gets it: through JSON, and only what the schema takes. */
function received(step: Usage, whole: Usage) {
  const n = createVercelNormalizer({ invokeId: "usage" });
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "0" },
    { type: "text-delta", id: "0", text: "hi" },
    { type: "text-end", id: "0" },
    { type: "finish-step", finishReason: "stop", usage: sdkUsage(step), response: { id: "r1", modelId: "m", timestamp: new Date(0) } },
    { type: "finish", finishReason: "stop", totalUsage: sdkUsage(whole) },
  ];
  const sent = [...parts.flatMap((p) => n.push(p)), ...n.flush()].map((e): unknown => JSON.parse(JSON.stringify(e)));
  const taken = sent.flatMap((e) => {
    const r = AgEvent.safeParse(e);
    return r.success ? [r.data] : [];
  });
  const fold = new Reducer();
  for (const e of taken) fold.push(e);
  const usageOf = (type: string) => (taken.find((e) => (e as { type: string }).type === type) as { usage?: Usage } | undefined)?.usage;
  return { refused: sent.length - taken.length, turns: fold.result().turns, step: usageOf("message.end"), whole: usageOf("turn.done") };
}
const without = (name: string): Usage => Object.fromEntries(Object.entries(COUNTS).filter(([k]) => k !== name));

describe("a usage number that isn't a real number", () => {
  const cases = Object.keys(COUNTS).flatMap((name) => [NaN, Infinity, -Infinity].map((bad) => [name, bad] as const));

  it.each(cases)("%s = %s is left out, the other counts arrive and the turn closes", (name, bad) => {
    const broken = { ...COUNTS, [name]: bad };
    const inStep = received(broken, COUNTS);
    expect(inStep).toMatchObject({ refused: 0, whole: COUNTS });
    expect(inStep.step).toEqual(without(name));
    const inWhole = received(COUNTS, broken);
    expect(inWhole).toMatchObject({ refused: 0, step: COUNTS });
    expect(inWhole.whole).toEqual(without(name));
    for (const { turns } of [inStep, inWhole]) expect(turns).toMatchObject([{ outcome: { type: "success" } }]);
  });

  it("with no real number at all, the events carry no usage", () => {
    const none = Object.fromEntries(Object.keys(COUNTS).map((k) => [k, NaN]));
    const { refused, step, whole, turns } = received(none, none);
    expect([refused, step, whole, turns.length]).toEqual([0, undefined, undefined, 1]);
  });

  it("zero is a real number and stays", () => {
    const zero = Object.fromEntries(Object.keys(COUNTS).map((k) => [k, 0]));
    expect(received(zero, zero)).toMatchObject({ refused: 0, step: zero, whole: zero });
  });
});
