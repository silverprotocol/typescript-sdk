/**
 * Without host completion a turn closes at ADK's first final response. An event
 * that then follows with no content, such as the `escalate` with which a
 * LoopAgent's checker ends the loop, opens no turn: an empty one would end as
 * aborted after a run that ended well.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const NONE: Obj = { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} };
const answer: Obj = { invocationId: "inv-1", author: "writer", content: { role: "model", parts: [{ text: "Done." }] }, partial: false, finishReason: "STOP", actions: NONE };
/** As @google/adk 2.6.0 and 2.7.0 yield a custom agent's event. */
const checker = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "checker", id: "e-2", timestamp: 1, longRunningToolIds: [], actions: NONE, ...extra });

function run(natives: Obj[], hostCompletion = false): { events: AgEvent[]; ends: string[]; turns: Array<{ handoffs?: unknown }>; texts: string[] } {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion });
  const events = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(hostCompletion ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const r = new Reducer();
  for (const e of events) {
    expect(() => AgEvent.parse(e), JSON.stringify(e)).not.toThrow();
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  const result = r.result();
  return { events, ends: events.flatMap((e) => (/^turn\.(done|error|abort)$/.test(e.type) ? [e.type] : [])), turns: result.turns, texts: result.messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))) };
}

describe("createAdkNormalizer — an event without content after a finished turn", () => {
  it("opens no turn, and its handoff is on the turn that finished", () => {
    for (const [member, handoff] of [[{ escalate: true }, { kind: "escalate" }], [{ transferToAgent: "b" }, { kind: "transfer", toAgentName: "b" }]] as Array<[Obj, Obj]>) {
      const { ends, turns, texts } = run([answer, checker({ actions: { ...NONE, ...member } })]);
      expect(ends).toEqual(["turn.done"]);
      expect(turns).toHaveLength(1);
      expect(turns[0]?.handoffs).toEqual([handoff]);
      expect(texts).toEqual(["Done."]);
    }
  });

  it("nor do a skipped summary, shared state, sources, or an empty text", () => {
    for (const extra of [
      { actions: { ...NONE, skipSummarization: true, stateDelta: { k: 1 } } },
      { groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.test", title: "A" } }] } },
      { groundingMetadata: { webSearchQueries: ["q"], groundingSupports: [] } },
      { content: { role: "model", parts: [{ text: "" }] }, partial: false, actions: { ...NONE, escalate: true } },
      { content: { role: "model", parts: [] } },
    ] as Obj[]) {
      const { ends, texts } = run([answer, checker(extra)]);
      expect(ends, JSON.stringify(extra)).toEqual(["turn.done"]);
      expect(texts, JSON.stringify(extra)).toEqual(["Done."]);
    }
  });

  it("a search's sources and its suggestions, which the host must show, are on the turn that finished", () => {
    const late = checker({ author: "writer", groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.test", title: "A" } }], webSearchQueries: ["q"], searchEntryPoint: { renderedContent: "<b>q</b>" } } });
    const { events, ends, turns } = run([answer, late]);
    expect(ends).toEqual(["turn.done"]);
    expect(events.flatMap((e) => (e.type === "source" || e.type === "display.required" ? [e.type] : []))).toEqual(["source", "display.required"]);
    expect(turns).toHaveLength(1);
    expect(Reflect.get(turns[0] ?? {}, "displayRequired")).toEqual([{ provider: "google", html: "<b>q</b>" }]);
  });

  it("what follows such an event is the next turn", () => {
    const { ends, texts, turns } = run([answer, checker({ actions: { ...NONE, transferToAgent: "b" } }), { ...answer, author: "b" }]);
    expect(ends).toEqual(["turn.done", "turn.done"]);
    expect(texts).toEqual(["Done.", "Done."]);
    expect(turns).toHaveLength(2);
  });

  it("one with metadata that only a block can carry still opens a turn, so nothing is lost", () => {
    for (const extra of [{ actions: { ...NONE, artifactDelta: { file: 1 } } }, { branch: "par.loop", actions: { ...NONE, escalate: true } }, { customMetadata: { k: 1 } }, { groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.test", title: "A" } }], groundingSupports: [{ segment: { startIndex: 0, endIndex: 5, text: "Done." }, groundingChunkIndices: [0] }] } }, { content: { role: "model", parts: [{ text: "", thoughtSignature: "c2ln" }] } }] as Obj[])
      expect(run([answer, checker(extra)]).turns, JSON.stringify(extra)).toHaveLength(2);
  });

  it("with host completion the run is one turn, as before", () => {
    const { ends, turns } = run([answer, checker({ actions: { ...NONE, escalate: true } })], true);
    expect(ends).toEqual(["turn.done"]);
    expect(turns[0]?.handoffs).toEqual([{ kind: "escalate" }]);
  });
});

describe("createAdkNormalizer — ADK's repeat of a finished turn, with the thinking it streamed", () => {
  const ev = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "inv-1", author: "writer", content: { role: "model", parts }, actions: NONE, ...extra });
  const usage: Obj = { usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 } };
  const image: Obj = { inlineData: { mimeType: "image/png", data: "AAAA" } };
  const thought = (text: string, extra: Obj = {}): Obj => ({ text, thought: true, ...extra });
  // From 2.4.0 on ADK yields an image at once: here it closes the turn, and the repeat follows.
  const streamed = (extra: Obj = {}): Obj[] => [ev([{ text: "A cat." }], { partial: true }), ev([thought("Hm. ", extra)], { partial: true }), ev([image], { partial: false, finishReason: "STOP", ...usage })];
  const repeat = (...parts: Obj[]): Obj => ev([...parts, { text: "A cat." }], { partial: false, finishReason: "STOP", ...usage });

  it("opens no turn: the answer, its thinking and its tokens are there once", () => {
    for (const [natives, last] of [[streamed(), repeat(thought("Hm. "))], [streamed({ thoughtSignature: "c2ln" }), repeat(thought("Hm. ", { thoughtSignature: "c2ln" }))]] as Array<[Obj[], Obj]>) {
      const { events, ends, texts } = run([...natives, last]);
      expect(ends).toEqual(["turn.done"]);
      expect(texts).toEqual(["A cat."]);
      expect(events.filter((e) => e.type === "reasoning.start")).toHaveLength(1);
      expect(events.flatMap((e) => (e.type === "turn.done" ? [Reflect.get(Object(Reflect.get(e, "usage")), "inputTokens")] : []))).toEqual([100]);
    }
  });

  it("opens one when its thinking is new, or has a signature the turn has not given", () => {
    for (const last of [repeat(thought("Another thought.")), repeat(thought("Hm. ", { thoughtSignature: "bmV3" }))]) expect(run([...streamed(), last]).ends).toHaveLength(2);
  });
});
