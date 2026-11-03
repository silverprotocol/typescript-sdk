/**
 * The Interactions route under SSE: ADK's converter closes a streamed response
 * at `interaction.completed` and again when the stream ends, each time with
 * every part so far, so the second close maps to exactly what the first did
 * (only its `id` and `timestamp`, which the facet maps to nothing, differ).
 * The facet drops it (spec §8.0 item 3): nothing renders twice, and no new
 * turn opens after a success close. Any mapped difference is a new close.
 */
import { describe, expect, it } from "vitest";
import { type JsonValue, Reducer } from "@silverprotocol/core";
import { ADK_HOST_COMPLETE_TYPE, createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
type Ev = { type: string; [k: string]: unknown };

const INV = "inv-int";
const IID = "v1_interaction-1";
const SIG = "c2lnbmF0dXJl";
const ACTIONS: Obj = { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} };

let stamp = 1000;
/** A streamed chunk of the response. */
const chunk = (text: string, extra: Obj = {}): Obj => ({
  invocationId: INV,
  author: "spike",
  id: "ev-chunks",
  actions: ACTIONS,
  timestamp: stamp++,
  partial: true,
  turnComplete: false,
  interactionId: IID,
  content: { role: "model", parts: [{ text }] },
  ...extra,
});
/** A close of the response: every part so far, under a fresh id and timestamp. */
const close = (id: string, texts: string[] = ["Hel", "lo"], extra: Obj = {}): Obj => ({
  invocationId: INV,
  author: "spike",
  id,
  actions: ACTIONS,
  timestamp: stamp++,
  partial: false,
  turnComplete: true,
  finishReason: "STOP",
  interactionId: IID,
  content: { role: "model", parts: [{ thought: true, thoughtSignature: SIG }, ...texts.map((text) => ({ text }))] },
  ...extra,
});
const streamed = (): Obj[] => [chunk("Hel"), chunk("lo"), close("ev-chunks")];

function run(natives: Obj[], hostCompletion: boolean): Ev[] {
  const n = createAdkNormalizer({ invokeId: "int", ...(hostCompletion ? { hostCompletion: true } : {}) });
  return [
    ...natives.flatMap((e) => n.push(e)),
    ...(hostCompletion ? n.push({ type: ADK_HOST_COMPLETE_TYPE }) : []),
    ...n.flush(),
  ] as Ev[];
}
const deltas = (out: Ev[]): unknown[] => out.filter((e) => e.type === "text.delta").map((e) => e["delta"]);
const opaques = (out: Ev[]): number => out.filter((e) => e.type === "reasoning.opaque").length;
const turns = (out: Ev[]): unknown[] => [...new Set(out.filter((e) => e.type === "turn.start").map((e) => e["turnId"]))];
const terminals = (out: Ev[]): string[] => out.filter((e) => /^turn\.(done|abort|error)$/.test(e.type)).map((e) => e.type);

describe.each([false, true])("hostCompletion %s", (host) => {
  it("a repeated close emits nothing: the run equals the run without it", () => {
    const once = run(streamed(), host);
    expect(run([...streamed(), close("ev-repeat")], host)).toEqual(once);
    expect(deltas(once)).toEqual(["Hel", "lo"]);
    expect(opaques(once)).toBe(1);
    expect(turns(once)).toHaveLength(1);
    expect(terminals(once)).toEqual(["turn.done"]);
  });

  it("two repeated closes (a completed status update's, then the stream end's) emit nothing either", () => {
    expect(run([...streamed(), close("ev-r1"), close("ev-r2")], host)).toEqual(run(streamed(), host));
  });

  it("a later close that adds text is a new close and renders as before (negative control)", () => {
    const out = run([...streamed(), close("ev-more", ["Hel", "lo", " there"])], host);
    expect(out).not.toEqual(run(streamed(), host));
    expect(deltas(out).join("")).toContain(" there");
  });

  it.each([
    ["another interactionId", { interactionId: "v1_interaction-2" }],
    ["usage", { usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }],
    ["a state change", { actions: { ...ACTIONS, stateDelta: { k: 1 } } }],
    ["another author", { author: "other" }],
  ] as Array<[string, Obj]>)("a close that differs only by %s is not a repeat (negative control)", (_label, extra) => {
    const out = run([...streamed(), close("ev-other", ["Hel", "lo"], extra)], host);
    expect(out).not.toEqual(run(streamed(), host));
  });

  it("a close after a later chunk of the same response is not a repeat, even when it equals the earlier close", () => {
    const natives = [...streamed(), chunk("!"), close("ev-after")];
    const out = run(natives, host);
    expect(out).not.toEqual(run([...streamed(), chunk("!")], host));
  });

  it("the generateContent route (no interactionId) is unchanged: a byte-equal second close still maps", () => {
    const strip = (e: Obj): Obj => {
      const { interactionId: _i, ...rest } = e;
      return rest;
    };
    const base = streamed().map(strip);
    expect(run([...base, strip(close("ev-repeat"))], host)).not.toEqual(run(base, host));
  });
});

it("an identical chunk is never dropped: the guard reads closes only", () => {
  const out = run([chunk("Hel"), chunk("Hel"), close("ev-chunks", ["HelHel"])], false);
  expect(deltas(out)).toEqual(["Hel", "Hel"]);
});

it("a NONE-mode response (no partial flag) repeated byte-equal still maps twice: the guard reads explicit closes only", () => {
  const unary = (id: string): Obj => {
    const { partial: _p, ...rest } = close(id);
    return rest;
  };
  const once = run([unary("u1")], true);
  expect(run([unary("u1"), unary("u2")], true)).not.toEqual(once);
});

/** A mid-response event ADK yields as `partial: false` with `turnComplete: false`:
 *  a media delta, or a function call when its step stops (@google/adk 2.3.0 and
 *  2.4.0, dist/esm/models/interactions_utils.js :490-498 and :521-526). */
const midResponse = (part: Obj): Obj => ({
  invocationId: INV,
  author: "spike",
  id: `ev-${stamp}`,
  actions: ACTIONS,
  timestamp: stamp++,
  partial: false,
  turnComplete: false,
  interactionId: IID,
  content: { role: "model", parts: [part] },
});
const AUDIO_A: Obj = { inlineData: { mimeType: "audio/l16;rate=24000", data: "QUFBQQ==" } };
const AUDIO_B: Obj = { inlineData: { mimeType: "audio/l16;rate=24000", data: "QkJCQg==" } };
/** A close holding the given parts (ADK's aggregate of every part so far). */
const closeOf = (id: string, parts: Obj[]): Obj => ({
  invocationId: INV,
  author: "spike",
  id,
  actions: ACTIONS,
  timestamp: stamp++,
  partial: false,
  turnComplete: true,
  finishReason: "STOP",
  interactionId: IID,
  content: { role: "model", parts },
});
const audioData = (out: Ev[]): unknown[] =>
  out.filter((e) => e.type === "content.block" && (e["block"] as Obj)["type"] === "audio").map((e) => JSON.stringify(e["block"]).match(/QUFBQQ==|QkJCQg==/)?.[0]);

describe.each([false, true])("mid-response partial:false events are not closes (hostCompletion %s)", (host) => {
  it("two equal media deltas in a row both render: [A, A, B] gives three audio blocks", () => {
    expect(audioData(run([midResponse(AUDIO_A), midResponse(AUDIO_A), midResponse(AUDIO_B)], host))).toEqual([
      "QUFBQQ==",
      "QUFBQQ==",
      "QkJCQg==",
    ]);
  });

  it("[A, A, B] then a close and its repeat: every delta renders, and only the repeat close emits nothing", () => {
    const deltas = [midResponse(AUDIO_A), midResponse(AUDIO_A), midResponse(AUDIO_B)];
    const once = run([...deltas, closeOf("ev-close", [AUDIO_A, AUDIO_A, AUDIO_B])], host);
    expect(audioData(once).slice(0, 3)).toEqual(["QUFBQQ==", "QUFBQQ==", "QkJCQg=="]);
    expect(run([...deltas, closeOf("ev-close", [AUDIO_A, AUDIO_A, AUDIO_B]), closeOf("ev-repeat", [AUDIO_A, AUDIO_A, AUDIO_B])], host)).toEqual(once);
  });
});

it("a partial:false event without turnComplete is not a close either: repeated byte-equal, it maps twice", () => {
  const { turnComplete: _tc, ...noFlag } = closeOf("ev-a", [AUDIO_A]);
  const out = run([noFlag, { ...noFlag, id: "ev-b", timestamp: stamp++ }], false);
  expect(audioData(out)).toEqual(["QUFBQQ==", "QUFBQQ=="]);
});

it("a function call's step.stop yielded twice reaches the mapping both times (the guard drops neither)", () => {
  const n = createAdkNormalizer({ invokeId: "int" });
  const call = (): Obj => midResponse({ functionCall: { id: "fc-1", name: "lookup", args: { q: "x" } } });
  const first = n.push(call()) as Ev[];
  const second = n.push(call()) as Ev[];
  expect(first.filter((e) => e.type === "tool.start")).toHaveLength(1);
  expect(second.map((e) => e.type)).toEqual(["state.delta", "content.block"]);
  expect(second[1]?.["block"]).toEqual({ type: "provider-raw", vendor: "google", raw: { interactionId: IID } });
});

it("bare and host-completion runs of the repeated close fold to the same single turn", () => {
  const natives = [...streamed(), close("ev-repeat")];
  for (const host of [false, true]) {
    const r = new Reducer();
    for (const e of run(natives, host)) r.push(e as never);
    const res = r.result();
    expect(res.turns).toHaveLength(1);
    expect(r.needsResync).toBe(false);
    const texts = res.messages.flatMap((m) => m.content).filter((b) => b.type === "text").map((b) => (b.type === "text" ? b.text : ""));
    expect(texts).toEqual(["Hel", "lo"]);
  }
});
