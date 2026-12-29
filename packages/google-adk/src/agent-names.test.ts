/**
 * One author per message: when several agents speak in one ADK invocation, each
 * agent's content is in a message that names it (`agentName`). The natives are
 * the shapes @google/adk 2.7.0 yields for a transfer, a SequentialAgent, a
 * LoopAgent and a ParallelAgent.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (author: string | undefined, parts: Obj[] | undefined, extra: Obj = {}): Obj => ({
  invocationId: "inv-1",
  ...(author !== undefined ? { author } : {}),
  ...(parts !== undefined ? { content: { role: "model", parts } } : {}),
  ...extra,
});
const say = (author: string | undefined, text: string, extra: Obj = {}): Obj => ev(author, [{ text }], extra);
function drive(natives: Obj[]): { events: AgEvent[]; messages: Array<[unknown, string]>; ids: string[] } {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
  const events = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  const r = new Reducer();
  for (const e of events) {
    expect(() => AgEvent.parse(e), JSON.stringify(e)).not.toThrow();
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  const messages = r.result().messages;
  for (const id of messages.map((m) => m.id)) {
    expect(events.filter((e) => e.type === "message.start" && Reflect.get(e, "id") === id), id).toHaveLength(1);
    expect(events.filter((e) => e.type === "message.end" && Reflect.get(e, "id") === id), id).toHaveLength(1);
  }
  const shown = (b: unknown): string => {
    const type: unknown = Reflect.get(Object(b), "type");
    return type === "text" ? String(Reflect.get(Object(b), "text")) : type === "provider-raw" ? "" : `[${String(type)}]`;
  };
  return { events, messages: messages.map((m) => [m.agentName, m.content.map(shown).join("")]), ids: messages.map((m) => m.id) };
}

describe("createAdkNormalizer — a message names the agent that wrote it", () => {
  it("one agent: one message, with its name", () => {
    const { messages, ids } = drive([say("solo", "Hel", { partial: true }), say("solo", "lo", { partial: true }), say("solo", "Hello", { partial: false, finishReason: "STOP" })]);
    expect(messages).toEqual([["solo", "Hello"]]);
    expect(ids).toEqual(["msg_turn_adk_inv-1"]);
  });

  it("a transfer: the first agent's text, call and result, then the handoff, then the second agent's message", () => {
    const { events, messages, ids } = drive([
      ev("front", [{ text: "One moment." }, { functionCall: { id: "c1", name: "transfer_to_agent", args: { agent_name: "billing" } } }]),
      ev("front", [{ functionResponse: { id: "c1", name: "transfer_to_agent", response: { result: null } } }], { actions: { transferToAgent: "billing" } }),
      say("billing", "Billing here."),
    ]);
    expect(messages).toEqual([["front", "One moment.[tool-call][tool-result]"], ["billing", "Billing here."]]);
    expect(ids).toEqual(["msg_turn_adk_inv-1", "msg_turn_adk_inv-1_m2"]);
    const order = events.flatMap((e, i) => (e.type === "handoff" || (e.type === "message.start" && Reflect.get(e, "agentName") === "billing") ? [[e.type, i]] : []));
    expect(order.map(([type]) => type)).toEqual(["handoff", "message.start"]);
    expect(events.filter((e) => e.type === "turn.start")).toHaveLength(1);
  });

  it("a loop: a message each time the speaker changes, in order", () => {
    expect(drive([say("writer", "Draft one."), say("critic", "Too short."), say("writer", "Draft two."), say("critic", "Good.")]).messages).toEqual([["writer", "Draft one."], ["critic", "Too short."], ["writer", "Draft two."], ["critic", "Good."]]);
  });

  it("a Live transcription is the agent's speech: the next agent's opens its own message", () => {
    const heard = (author: string, text: string): Obj => ev(author, undefined, { outputTranscription: { text, finished: true } });
    expect(drive([heard("front", "Hello."), heard("billing", "Billing here.")]).messages).toEqual([["front", "Hello."], ["billing", "Billing here."]]);
  });

  it("an agent that a streamed tool call runs is named", () => {
    const called = ev("outer", [{ functionCall: { id: "c1", name: "ask", args: {} } }], { partial: true });
    const answered = ev("outer", [{ functionResponse: { id: "c1", name: "ask", response: { ok: true } } }]);
    expect(drive([say("outer", "Asking.", { partial: true }), called, say("inner", "Sun", { partial: true }), say("inner", "Sun", { partial: false }), answered, say("outer", "Done.")]).messages.map(([name]) => name)).toEqual(["outer", "inner", "outer"]);
  });

  it("a turn's first event opens a message without content too; a later one opens none", () => {
    const failed = (author: string): Obj => ev(author, undefined, { errorCode: "429", errorMessage: "Busy." });
    expect(drive([failed("first"), say("second", "Hi.")]).messages).toEqual([["first", ""], ["second", "Hi."]]);
    expect(drive([say("second", "Hi."), failed("third")]).messages).toEqual([["second", "Hi."]]);
  });

  it("agents that stream at the same time without a branch share one message, however many chunks they send", () => {
    const chunks = Array.from({ length: 50 }, (_, i) => i).flatMap((i) => ["left", "right"].map((author) => say(author, `${author[0]}${i} `, { partial: true })));
    const all = (author: string): string => Array.from({ length: 50 }, (_, i) => `${author[0]}${i} `).join("");
    const { messages } = drive([...chunks, say("left", all("left"), { partial: false }), say("right", all("right"), { partial: false }), say("summary", "Done.")]);
    expect(messages.map(([name]) => name)).toEqual(["left", undefined, "summary"]);
    expect(messages[0]).toEqual(["left", "l0 "]);
    // A stream that ended, also by an error, is not one another agent runs beside.
    for (const end of [say("left", "L", { partial: false }), ev("left", undefined, { errorCode: "429", errorMessage: "Busy." })])
      expect(drive([say("left", "L", { partial: true }), end, say("right", "R", { partial: true }), say("right", "R", { partial: false })]).messages).toEqual([["left", "L"], ["right", "R"]]);
  });

  it("agents on parallel branches share one message with no name, and the next agent gets its own", () => {
    const on = (author: string): Obj => ({ branch: `par.${author}`, partial: true });
    const { messages } = drive([
      say("left", "L1 ", on("left")),
      say("right", "R1 ", on("right")),
      say("left", "L2 ", on("left")),
      say("right", "R2 ", on("right")),
      say("left", "L1 L2 ", { partial: false }),
      say("right", "R1 R2 ", { ...on("right"), partial: false }),
      say("summary", "Done."),
    ]);
    expect(messages).toEqual([[undefined, "L1 L2 R1 R2 "], ["summary", "Done."]]);
  });

  it("an agent before a parallel section keeps its own message", () => {
    expect(drive([say("first", "Start."), say("left", "L.", { branch: "par.left" }), say("right", "R.", { branch: "par.right" })]).messages).toEqual([["first", "Start."], [undefined, "L.R."]]);
  });

  it("an agent that spoke alone and then speaks on a branch gets no name on the shared message", () => {
    expect(drive([say("left", "Alone."), say("left", "L.", { branch: "par.left" }), say("right", "R.", { branch: "par.right" })]).messages).toEqual([["left", "Alone."], [undefined, "L.R."]]);
  });

  it("another agent's content after the turn's terminal opens no message in that turn", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const seal = ev("writer", undefined, { errorCode: "INVOCATION_ABORTED", errorMessage: "aborted" });
    const out = [say("writer", "Hi."), seal, say("critic", "Late.")].flatMap((e) => n.push(toJsonValue(e)));
    const end = out.findIndex((e) => e.type === "turn.abort");
    expect(end).toBeGreaterThan(0);
    expect(out.slice(end).filter((e) => e.type === "message.start" && e.turnId === out[end]?.turnId)).toEqual([]);
  });

  it("an event with no content, no author or the user as its author opens no message", () => {
    for (const other of [ev("critic", undefined, { actions: { stateDelta: { k: 1 } } }), ev("critic", []), say(undefined, "?"), say("user", "?"), say("", "?")]) {
      const { messages } = drive([say("writer", "Hi."), other, say("writer", "Bye.")]);
      expect(messages, JSON.stringify(other)).toHaveLength(1);
      expect(messages[0]?.[0]).toBe("writer");
    }
    expect(drive([say("user", "Hi.")]).messages).toEqual([]); // a person's words: persons-words.test.ts
  });

  it("the turn's usage rides the last message on a flush, and a turn that closed opens no further message", () => {
    const usageMetadata: Obj = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 };
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [...[say("a", "One.", { usageMetadata }), say("b", "Two.", { usageMetadata })].flatMap((e) => n.push(e)), ...n.flush()];
    expect(out.flatMap((e) => (e.type === "message.end" ? [Reflect.get(Object(Reflect.get(e, "usage")), "inputTokens")] : []))).toEqual([undefined, 20]);
  });
});
