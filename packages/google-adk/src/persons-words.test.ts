/**
 * What a person says is never the agent's. Said in a Live session, it goes into a message of the person (spec §2, the
 * transcription mark). Typed, and repeated by ADK from its session, it is not sent (spec §8.0, a person's words on the
 * framework's stream). No recording holds either, so the events are made up, speech in the form that the Live code of
 * ADK 2.7.0 gives it (utils/live_connection_utils.js, agents/llm_agent.js): an event of the user, without content.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (more: Obj): Obj => ({ invocationId: "i", author: "a", ...more });
const text = (value: string, more: Obj = {}): Obj => ev({ content: { role: "model", parts: [{ text: value }] }, ...more });
const said = (value: string, more: Obj = {}): Obj => ev({ author: "user", inputTranscription: { text: value, finished: false }, partial: true, modelVersion: "m", branch: "a", ...more });
const spoken = (value: string, finished = false): Obj => ev({ outputTranscription: { text: value, finished }, partial: !finished, modelVersion: "m" });
const typed = (parts: JsonValue[], more: Obj = {}): Obj => ev({ author: "user", content: { role: "user", parts }, ...more });
const usage: Obj = { usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 } };
const end = ev({ turnComplete: true });

function drive(natives: Obj[]): { out: AgEvent[]; messages: [string, string][] } {
  const n = createAdkNormalizer({ invokeId: "v" });
  const out = [...natives.flatMap((native) => n.push(structuredClone(native))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  const { result, needsResync } = reduce(out);
  expect(needsResync).toBe(false);
  for (const m of result.messages) {
    const marks = m.content.map((b) => Reflect.get(Object(Reflect.get(Object(Reflect.get(b, "_meta")), "agjson/transcription")), "role"));
    if (m.role === "user") expect(marks.every((mark) => mark === "input")).toBe(true);
    else expect(marks).not.toContain("input");
  }
  // Every message ends, and only once.
  const ids = (type: string) => out.flatMap((e) => (e.type === type ? [e.id] : [])).sort();
  expect(ids("message.end")).toEqual(ids("message.start"));
  return { out, messages: result.messages.map((m) => [m.role, m.content.map((b) => (b.type === "text" ? b.text : b.type)).join("|")]) };
}

describe("what a person says in a Live session", () => {
  it("is a message of the person, with all its pieces; the agent's answer is the next one", () => {
    const { out, messages } = drive([said("What is "), said("the time?"), spoken("It is "), spoken("noon."), spoken("It is noon.", true), end]);
    expect(messages).toEqual([["user", "What is |the time?"], ["assistant", "It is |noon."]]);
    expect(out.filter((e) => e.type === "message.start").map((e) => [Reflect.get(e, "role"), Reflect.get(e, "agentName")])).toEqual([["user", undefined], ["assistant", "a"]]);
    expect(out.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });

  it("while the agent speaks: what the agent says after it is a new message, and nothing is said twice", () => {
    const { messages } = drive([text("One ", { partial: true }), said("Hm."), said("Go on."), text("two", { partial: true }), text("One two", { partial: false }), end]);
    expect(messages).toEqual([["assistant", "One "], ["user", "Hm.|Go on."], ["assistant", "two"]]);
    // The repeat of what was said before the person spoke opens no message.
    expect(drive([text("One.", { partial: true }), said("Stop."), text("One.", { partial: false }), end]).messages).toEqual([["assistant", "One."], ["user", "Stop."]]);
  });

  it("a tool's call and its result come after it", () => {
    const natives = [said("Pay."), ev({ content: { role: "model", parts: [{ functionCall: { id: "c", name: "pay", args: {} } }] } }), typed([{ functionResponse: { id: "c", name: "pay", response: { ok: true } } }], { author: "a" }), said("Thanks."), spoken("Done."), end];
    expect(drive(natives).messages).toEqual([["user", "Pay."], ["assistant", "tool-call|tool-result"], ["user", "Thanks."], ["assistant", "Done."]]);
  });

  it("the count of tokens is never on it, also when the turn ends right after", () => {
    for (const last of [[ev({ interrupted: true }), ev({ turnComplete: true, ...usage })], [{ type: "__host_cancelled__" }], [{ type: "__host_error__", code: "E", message: "m" }], []] as Obj[][])
      for (const first of [[], [text("Hello.", { partial: true, ...usage })]]) {
        const { out, messages } = drive([...first, said("Stop."), ...last]);
        expect(messages.filter(([role]) => role === "user")).toEqual([["user", "Stop."]]);
        const persons = out.flatMap((e) => (e.type === "message.start" && e.role === "user" ? [e.id] : []));
        for (const e of out) if (e.type === "message.end" && persons.includes(e.id)) expect(e.usage).toBeUndefined();
        expect(out.filter((e) => e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error")).toHaveLength(1);
      }
  });

  it("ADK's repeat of all its pieces, also late, adds nothing", () => {
    const whole = (value: string): Obj => said(value, { inputTranscription: { text: value, finished: true }, partial: false });
    expect(drive([said("One "), said("two."), whole("One two."), spoken("Three."), end]).messages).toEqual([["user", "One |two."], ["assistant", "Three."]]);
    expect(drive([said("One "), spoken("Three "), said("two."), spoken("four."), whole("One two."), end]).messages).toEqual([["user", "One "], ["assistant", "Three "], ["user", "two."], ["assistant", "four."]]);
    // Gemini 3 Live: each piece is a finished one, and no repeat follows.
    expect(drive([whole("One "), whole("two."), spoken("Three."), end]).messages).toEqual([["user", "One |two."], ["assistant", "Three."]]);
  });

  it("alone it opens no message of the agent", () => {
    for (const last of [[], [end]]) expect(drive([said("Hello?"), ...last]).messages).toEqual([["user", "Hello?"]]);
  });
});

describe("what a person typed", () => {
  const words: JsonValue[] = [{ text: "MY-WORDS" }, { inlineData: { mimeType: "image/png", data: "TVktUElD" } }, { fileData: { fileUri: "gs://b/MY-FILE" } }, { aFuturePart: "MY-FUTURE" }];
  const answer = [text("Hi.", { turnComplete: true, finishReason: "STOP" })];

  it("alone in an event, it gives no event at all", () => {
    expect(drive([typed(words, { id: "e1", timestamp: 1, partial: false })]).out).toEqual([]);
  });

  it("at the start, between two answers and after a result: the rest of the stream is the same without it", () => {
    const call = ev({ content: { role: "model", parts: [{ functionCall: { id: "c", name: "f", args: {} } }] } });
    const result = typed([{ functionResponse: { id: "c", name: "f", response: { ok: true } } }], { author: "a" });
    for (const [before, after] of [[[], answer], [[call, result], answer], [[text("One.", { partial: true })], [text("One.", { partial: false }), ...answer]]] as const) {
      const { out } = drive([...before, typed(words), ...after]);
      expect(out).toEqual(drive([...before, ...after]).out);
      expect(JSON.stringify(out)).not.toMatch(/MY-|TVktUElD/);
    }
  });

  it("a result and other members of such an event stay", () => {
    const call = ev({ content: { role: "model", parts: [{ functionCall: { id: "c", name: "f", args: {} } }] } });
    const { out } = drive([call, typed([...words, { functionResponse: { id: "c", name: "f", response: { ok: true } } }], { actions: { stateDelta: { k: 1 } } }), ...answer]);
    expect(out.filter((e) => e.type === "tool.done" || e.type === "state.delta")).toMatchObject([{ toolCallId: "c", outcome: "ok" }, { patch: { k: 1 } }]);
    expect(JSON.stringify(out)).not.toMatch(/MY-|TVktUElD/);
  });

  it("control: what a remote agent said is no person's, whatever its author is", () => {
    for (const bag of ["customMetadata", "custom_metadata"]) expect(JSON.stringify(drive([typed([{ text: "REMOTE" }], { [bag]: { "a2a:response": { kind: "message", role: "agent" } } })]).out)).toContain("REMOTE");
  });
});
