/**
 * A streamed text is one block, and so is streamed thinking: ADK's chunks are
 * deltas of it, and the finished event that repeats them adds nothing but what
 * only it holds. The natives are the shapes @google/adk yields in
 * StreamingMode.SSE.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "inv-1", author: "a", content: { role: "model", parts }, ...extra });
const chunk = (...parts: Obj[]): Obj => ev(parts, { partial: true });
const whole = (...parts: Obj[]): Obj => ev(parts, { partial: false, finishReason: "STOP" });
const text = (t: string, extra: Obj = {}): Obj => ({ text: t, ...extra });
const thought = (t: string, extra: Obj = {}): Obj => ({ text: t, thought: true, ...extra });
const call: Obj = { functionCall: { id: "c1", name: "lookup", args: {} } };
const cite = (t: string): Obj => ({ groundingMetadata: { groundingChunks: [{ web: { uri: "https://web.test/1", title: "One" } }], groundingSupports: [{ segment: { startIndex: 0, endIndex: t.length, text: t }, groundingChunkIndices: [0] }] } });

function drive(natives: Obj[], host = true): { events: AgEvent[]; blocks: string[]; content: unknown[] } {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: host });
  const events = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(host ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
  const r = new Reducer();
  const open = new Set<unknown>();
  for (const e of events) {
    expect(() => AgEvent.parse(e), JSON.stringify(e)).not.toThrow();
    const id: unknown = Reflect.get(e, "id");
    if (/^(text|reasoning)\.start$/.test(e.type)) open.add(id);
    if (/^(text|reasoning)\.delta$/.test(e.type)) expect(open.has(id), "a delta's block is open").toBe(true);
    if (/^(text|reasoning)\.end$/.test(e.type)) expect(open.delete(id), "a block ends once").toBe(true);
    if (e.type === "message.end") expect([...open], "no block outlives its message").toEqual([]);
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  const content = r.result().messages.flatMap((m): unknown[] => m.content);
  const blocks = content.flatMap((b) => {
    const type: unknown = Reflect.get(Object(b), "type");
    return type === "provider-raw" ? [] : [type === "text" || type === "reasoning" ? `${type}:${String(Reflect.get(Object(b), "text"))}` : String(type)];
  });
  return { events, blocks, content };
}
const citations = (content: unknown[]): unknown[][] => content.flatMap((b) => (Reflect.get(Object(b), "type") === "text" ? [(Reflect.get(Object(b), "citations") as unknown[] | undefined) ?? []] : []));

describe("createAdkNormalizer — a streamed text is one block", () => {
  const answer = [chunk(thought("The user wants ")), chunk(thought("the weather.")), chunk(text("**Sun")), chunk(text("ny** today.")), whole(thought("The user wants the weather."), text("**Sunny** today."))];

  it("thinking and answer once each, in the order they streamed, each chunk its delta", () => {
    for (const host of [true, false]) {
      const { events, blocks } = drive(answer, host);
      expect(blocks).toEqual(["reasoning:The user wants the weather.", "text:**Sunny** today."]);
      expect(events.flatMap((e) => (/\.delta$/.test(e.type) ? [Reflect.get(e, "delta")] : []))).toEqual(["The user wants ", "the weather.", "**Sun", "ny** today."]);
    }
  });

  it("a stream cut before its finished event keeps one ended block", () => {
    expect(drive(answer.slice(0, 4), false).blocks).toEqual(["reasoning:The user wants the weather.", "text:**Sunny** today."]);
  });

  it("text before and after a function call are two blocks around it", () => {
    expect(drive([chunk(text("Let me ")), chunk(text("look.")), ev([text("Let me look.")], { partial: false }), whole(call), ev([{ functionResponse: { id: "c1", name: "lookup", response: { ok: true } } }]), chunk(text("It is ")), chunk(text("sunny.")), whole(text("It is sunny."))]).blocks).toEqual(["text:Let me look.", "tool-call", "tool-result", "text:It is sunny."]);
  });

  it("what a finished event adds goes to the open block; a text that is no repeat gets its own", () => {
    expect(drive([chunk(text("Hel")), whole(text("Hello."))]).blocks).toEqual(["text:Hello."]);
    expect(drive([chunk(text("Hel")), whole(text("Other."))]).blocks).toEqual(["text:Hel", "text:Other."]);
    expect(drive([chunk(thought("Hm")), whole(thought("Hm, yes."))]).blocks).toEqual(["reasoning:Hm", "reasoning:, yes."]);
    expect(drive([chunk(thought("Hm")), whole(thought("Else."))]).blocks).toEqual(["reasoning:Hm", "reasoning:Else."]);
  });

  it("the same thinking in two model calls shows twice", () => {
    const round = [chunk(thought("Hm.")), whole(thought("Hm."), call)];
    expect(drive([...round, ev([{ functionResponse: { id: "c1", name: "lookup", response: { ok: true } } }]), chunk(thought("Hm.")), chunk(text("Done.")), whole(thought("Hm."), text("Done."))]).blocks).toEqual(["reasoning:Hm.", "tool-call", "tool-result", "reasoning:Hm.", "text:Done."]);
  });

  it("a chunk with a finishReason ends its text, also when the finished event never comes", () => {
    const stop = (e: Obj): Obj => ({ ...e, finishReason: "STOP" });
    expect(drive([chunk(text("All ")), stop(chunk(text("done."))), chunk(text("Hi ")), stop(chunk(text("there."))), whole(text("Hi there."))]).blocks).toEqual(["text:All done.", "text:Hi there."]);
    expect(drive([chunk(text("Hi.")), stop(chunk(text(""))), chunk(text("Bye."))], false).blocks).toEqual(["text:Hi.", "text:Bye."]);
  });

  it("an image between chunks splits the text, and a second signature starts a block", () => {
    const image: Obj = { inlineData: { mimeType: "image/png", data: "AAAA" } };
    expect(drive([chunk(text("Before ")), chunk(image), chunk(text("after."))], false).blocks.filter((b) => b.startsWith("text"))).toEqual(["text:Before ", "text:after."]);
    expect(drive([chunk(text("Before ")), ev([image], { partial: false }), chunk(text("after.")), whole(text("Before after."))]).blocks.filter((b) => b.startsWith("text"))).toEqual(["text:Before ", "text:after."]);
    expect(drive([chunk(thought("One.", { thoughtSignature: "czE=" })), chunk(thought("Two.", { thoughtSignature: "czI=" }))], false).blocks).toEqual(["reasoning:One.", "reasoning:Two."]);
  });

  it("agents that take turns keep their text in their own message", () => {
    const by = (e: Obj, author: string): Obj => ({ ...e, author });
    const { blocks } = drive([by(chunk(text("A1")), "a"), by(whole(text("A1")), "a"), by(chunk(text("B1")), "b"), by(whole(text("B1")), "b"), by(chunk(text("A2")), "a"), by(whole(text("A2")), "a")]);
    expect(blocks).toEqual(["text:A1", "text:B1", "text:A2"]);
  });

  it("a remote agent's artifact is one block until a chunk replaces it, and each status message is a block", () => {
    const relayed = (t: string, response: Obj, extra: Obj = {}): Obj => ({ ...chunk(text(t, extra)), customMetadata: { "a2a:task_id": "t1", "a2a:response": { taskId: "t1", ...response } } });
    const artifact = (t: string, append?: boolean): Obj => relayed(t, { kind: "artifact-update", ...(append !== undefined ? { append } : {}), artifact: { artifactId: "a1", parts: [{ kind: "text", text: t }] } });
    const status = (t: string, extra: Obj = {}): Obj => relayed(t, { kind: "status-update", status: { state: "working", message: { kind: "message", parts: [{ kind: "text", text: t }] } } }, extra);
    expect(drive([artifact("Red ", false), artifact("fox", true)], false).blocks).toEqual(["text:Red fox"]);
    expect(drive([artifact("Red "), artifact("fox")], false).blocks).toEqual(["text:Red fox"]);
    expect(drive([artifact("Draft", false), artifact("Final", false)], false).blocks).toEqual(["text:Draft", "text:Final"]);
    expect(drive([status("Looking."), status("Found it.")], false).blocks).toEqual(["text:Looking.", "text:Found it."]);
    expect(drive([status("Looking.", { thought: true }), status("Found it.", { thought: true })], false).blocks).toEqual(["reasoning:Looking.", "reasoning:Found it."]);
  });

  it("thinking a finished event repeats in part, before and after a function call, shows once", () => {
    expect(drive([chunk(thought("First. ")), ev([thought("First. ")], { partial: false }), chunk(thought("Second.")), whole(thought("Second."))]).blocks).toEqual(["reasoning:First. ", "reasoning:Second."]);
    expect(drive([chunk(thought("First. ")), chunk(text("Hi.")), chunk(thought("Second.")), whole(thought("First. "), text("Hi."), thought("Second."))]).blocks).toEqual(["reasoning:First. ", "text:Hi.", "reasoning:Second."]);
    expect(drive([chunk(thought("First. ")), chunk(thought("Second.")), whole(thought("Second."))]).blocks).toEqual(["reasoning:First. Second."]);
  });

  it("a later call that did not stream shows its thinking, also when it equals the last call's", () => {
    expect(drive([chunk(thought("Hm.")), whole(thought("Hm."), call), ev([{ functionResponse: { id: "c1", name: "lookup", response: { ok: true } } }]), chunk(text("A")), ev([text("B")]), whole(thought("Hm."), text("Done."))]).blocks.filter((b) => b === "reasoning:Hm.")).toHaveLength(2);
  });

  it("two parts of one event stay two blocks", () => {
    expect(drive([chunk(text("One."), text("Two."))], false).blocks).toEqual(["text:One.", "text:Two."]);
  });

  it("agents on parallel branches each keep one block", () => {
    const on = (e: Obj, author: string): Obj => ({ ...e, author, branch: `par.${author}` });
    expect(drive([on(chunk(text("Red ")), "l"), on(chunk(text("Blue ")), "r"), on(chunk(text("fox")), "l"), on(chunk(text("jay")), "r"), on(whole(text("Red fox")), "l"), on(whole(text("Blue jay")), "r")]).blocks).toEqual(["text:Red fox", "text:Blue jay"]);
  });

  it("a signature on a chunk, or only on the finished event, is kept once", () => {
    const signed = (natives: Obj[]): number => (JSON.stringify(drive(natives).content).match(/c2ln/g) ?? []).length;
    expect(signed([chunk(thought("Hm")), chunk(thought(".", { thoughtSignature: "c2ln" })), whole(thought("Hm."))])).toBe(1);
    expect(signed([chunk(text("Hel")), chunk(text("lo", { thoughtSignature: "c2ln" })), whole(text("Hello"))])).toBe(1);
    expect(signed([chunk(thought("Hm.")), whole(thought("Hm.", { thoughtSignature: "c2ln" }))])).toBe(1);
    expect(signed([chunk(thought("Hm.")), chunk(text("Hi.")), whole(thought("Hm.", { thoughtSignature: "c2ln" }), text("Hi."))])).toBe(1);
    expect(signed([chunk(thought("Hm.", { thoughtSignature: "c2ln" })), whole(thought("Hm.", { thoughtSignature: "c2ln" }))])).toBe(1);
    expect(drive([chunk(thought("Hm.", { thoughtSignature: "c2ln" })), whole(thought("Hm.", { thoughtSignature: "c2ln" }))]).events.filter((e) => e.type === "reasoning.opaque")).toHaveLength(1);
    expect(signed([chunk(text("Hello")), whole(text("Hello", { thoughtSignature: "c2ln" }))])).toBe(1);
  });
});

describe("createAdkNormalizer — a streamed text keeps its citations", () => {
  it("from the finished event only, from a chunk only, and from both once", () => {
    const parts = [chunk(text("It is ")), chunk(text("sunny."))];
    const end = whole(text("It is sunny."));
    for (const natives of [
      [...parts, { ...end, ...cite("It is sunny.") }],
      [parts[0], { ...parts[1], ...cite("It is sunny.") }, end],
      [parts[0], { ...parts[1], ...cite("It is sunny.") }, { ...end, ...cite("It is sunny.") }],
      [...parts, { ...chunk(text("")), ...cite("It is sunny.") }, end],
    ] as Obj[][]) {
      const found = citations(drive(natives).content);
      expect(found).toHaveLength(1);
      expect(found[0]).toEqual([expect.objectContaining({ citedText: "It is sunny.", sourceIds: ["grounding_0"] })]);
    }
  });

  it("a repeat whose text is not the block's carries them raw, once and only when no block holds them", () => {
    const raws = (natives: Obj[]): number => drive(natives).content.filter((b) => JSON.stringify(b).includes('"groundingSupports"') && Reflect.get(Object(b), "type") === "provider-raw").length;
    const start = chunk(text("It is sunny."));
    // The repeat is only the start of what streamed.
    expect(raws([start, { ...whole(text("It is")), ...cite("It is") }])).toBe(1);
    // A call streamed after the text had ended its block.
    expect(raws([start, chunk(call), { ...whole(text("It is sunny."), call), ...cite("It is sunny.") }])).toBe(1);
    expect(raws([{ ...start, ...cite("It is") }, { ...whole(text("It is")), ...cite("It is") }])).toBe(0);
    expect(raws([start, { ...whole(text("It is sunny.")), ...cite("It is sunny.") }])).toBe(0);
  });

  it("a signature only the repeat holds arrives before its message ends", () => {
    const { events } = drive([chunk(thought("Hm.")), chunk(text("Hi.")), whole(thought("Hm.", { thoughtSignature: "c2ln" }), text("Hi."))]);
    const at = (type: string): number => events.findIndex((e) => e.type === type);
    expect(at("text.start")).toBeLessThan(at("reasoning.opaque"));
    expect(at("reasoning.opaque")).toBeLessThan(at("message.end"));
  });

  it("not when the finished event's text is not the block's: its offsets index another text", () => {
    expect(citations(drive([chunk(text("Hel")), { ...whole(text("Other.")), ...cite("Other.") }]).content).map((c) => c.length)).toEqual([0, 1]);
  });
});

describe("createAdkNormalizer — a stream cut anywhere, and agents that interrupt each other", () => {
  const signed = (t: string, signature: string): Obj => thought(t, { thoughtSignature: signature });
  const by = (author: string, e: Obj): Obj => ({ ...e, author });
  const FLUSH = /^(text\.end|reasoning\.end|message\.end|turn\.(abort|done|error))$/;

  it("flush() after every cut emits ends only: a signature leaves with its chunk (SPEC §8.0 INV-FLUSH)", () => {
    const stream = [chunk(thought("Let me ")), chunk(signed("think.", "czE=")), chunk(text("It is ")), chunk(text("sunny.")), whole(signed("Let me think.", "czE="), text("It is sunny.")), chunk(signed("More.", "czI=")), chunk(call)];
    for (let cut = 1; cut <= stream.length; cut++) {
      for (const hostCompletion of [false, true]) {
        const n = createAdkNormalizer({ invokeId: "adk", hostCompletion });
        for (const e of stream.slice(0, cut)) n.push(toJsonValue(e));
        for (const e of n.flush()) expect(e.type, `cut ${cut}`).toMatch(FLUSH);
      }
    }
  });

  it("a signature that comes after another agent's message began is kept, and the fold goes on", () => {
    const { blocks, content } = drive([by("a", chunk(thought("Hm."))), by("a", ev([call], { partial: false })), by("b", chunk(text("B."))), by("b", whole(text("B."))), by("a", whole(signed("Hm.", "czE="), text("Done.")))]);
    expect(blocks.filter((b) => b.startsWith("text:"))).toEqual(["text:B.", "text:Done."]);
    expect(JSON.stringify(content)).toContain("czE=");
  });

  it("no order of two agents' events stops the fold or loses a text", () => {
    const events = ["a", "b"].flatMap((author) => [chunk(thought("Hm.")), chunk(text(`${author}1`)), whole(signed("Hm.", "czE="), text(`${author}1`)), ev([signed("Hm.", "czE=")], { partial: false })].map((e) => by(author, e)));
    for (const x of events) for (const y of events) for (const z of events) expect(drive([x, y, z]).blocks.length).toBeGreaterThan(0);
  });

  it("each of two thoughts gets its own signature", () => {
    const { content } = drive([chunk(thought("One.")), chunk(text("A.")), chunk(thought("Two.")), whole(signed("One.", "czE="), text("A."), signed("Two.", "czI="))]);
    const json = content.map((b) => JSON.stringify(b));
    expect(json.find((b) => b.includes("One."))).toContain("czE=");
    expect(json.find((b) => b.includes("Two."))).toContain("czI=");
  });

  it("a finished event longer than a finished stream adds to its block, with the citations", () => {
    const { blocks, content } = drive([chunk(text("It is ")), { ...chunk(text("sun")), finishReason: "STOP" }, { ...whole(text("It is sunny.")), ...cite("It is sunny.") }]);
    expect(blocks).toEqual(["text:It is sunny."]);
    expect(citations(content).map((c) => c.length)).toEqual([1]);
  });

  it("a text that another full event of its source interrupts ends there", () => {
    expect(drive([chunk(text("Hel")), ev([text("Other.")]), chunk(text("lo"))], true).blocks).toEqual(["text:Hel", "text:Other.", "text:lo"]);
  });
});
