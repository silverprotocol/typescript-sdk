/**
 * What the package can't read is told by a short notice: what it was, why, and at most the name of its kind. Nothing else of
 * it goes out, unless the app asks for the original with `carryOriginal`.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const PRIVATE = "a private passage";
const ev = (parts: JsonValue[], more: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const last: Obj = { turnComplete: true, finishReason: "STOP" };

function drive(natives: JsonValue[], carryOriginal?: boolean): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "v", ...(carryOriginal !== undefined ? { carryOriginal } : {}) });
  const out = [...natives.flatMap((native) => n.push(structuredClone(native))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  expect(reduce(out).needsResync).toBe(false);
  return out;
}
const notices = (out: AgEvent[]): unknown[] =>
  out.flatMap((e) => {
    if (e.type !== "ext.google.unparsed") return [];
    const { type: _type, seq: _seq, ...payload } = e;
    return [payload];
  });
const blocks = (out: AgEvent[]): unknown[] => out.flatMap((e) => (e.type === "content.block" ? [e.block] : []));

describe("an event that is none of ADK's", () => {
  const search = { groundingChunks: [{ retrievedContext: { uri: `gs://bucket/${PRIVATE}`, title: PRIVATE, text: PRIVATE, documentName: PRIVATE } }] };
  it.each<[string, JsonValue, string | undefined]>([
    ["no author, no invocation and no content", { groundingMetadata: search }, undefined],
    ["only an author", { author: PRIVATE, groundingMetadata: search }, undefined],
    ["an event in Python's spelling", { invocation_id: "i", author: "a", output_transcription: { text: PRIVATE }, actions: { state_delta: { k: PRIVATE } } }, undefined],
    ["an object that names its kind", { type: "some_event", data: PRIVATE }, "some_event"],
    ["a kind that is no plain word", { type: PRIVATE, data: 1 }, undefined],
    ["a text", PRIVATE, undefined],
    ["a list", [PRIVATE], undefined],
  ])("%s: one notice, and nothing of what it holds", (_name, native, name) => {
    for (const option of [undefined, false]) {
      const out = drive([native], option);
      expect(out).toHaveLength(1);
      expect(notices(out)).toEqual([{ unit: "event", reason: "unknown", ...(name !== undefined ? { name } : {}) }]);
      expect(JSON.stringify(out)).not.toContain(PRIVATE);
    }
    expect(notices(drive([native], true))).toEqual([{ unit: "event", reason: "unknown", ...(name !== undefined ? { name } : {}), native }]);
  });

  it("each such event has a notice of its own", () => {
    expect(notices(drive([{ type: "x" }, { type: "x" }, { type: "y" }]))).toHaveLength(3);
  });

  it("the turn it comes in is not touched", () => {
    const rest = (out: AgEvent[]): unknown[] => out.filter((e) => e.type !== "ext.google.unparsed").map((e, seq) => ({ ...e, seq }));
    const text = [ev([{ text: "Hel" }], { partial: true }), ev([{ text: "lo." }], { partial: true }), ev([{ text: "Hello." }], last)];
    expect(rest(drive([text[0]!, { data: PRIVATE }, text[1]!, text[2]!]))).toEqual(drive(text));
  });
});

describe("a tool's result that answers no call", () => {
  const orphan = ev([{ functionResponse: { name: "look", response: { found: PRIVATE } } }]);
  it("one notice, and nothing of the result; with carryOriginal the result goes along", () => {
    const what = { unit: "part", reason: "unplaced", name: "functionResponse" };
    const out = drive([orphan]);
    expect(notices(out)).toEqual([what]);
    expect(JSON.stringify(out)).not.toContain(PRIVATE);
    expect(notices(drive([orphan], true))).toEqual([{ ...what, native: { functionResponse: { name: "look", response: { found: PRIVATE } } } }]);
  });
});

describe("a part of a kind the package does not know", () => {
  it.each<[string, JsonValue, string | undefined]>([
    ["an object", { aFuturePart: { a: PRIVATE } }, "aFuturePart"],
    ["a thought", { thought: true, aFuturePart: PRIVATE }, "aFuturePart"],
    ["a signed one", { thoughtSignature: "c2ln", aFuturePart: PRIVATE }, "aFuturePart"],
    ["an empty known member beside it", { text: "", aFuturePart: PRIVATE }, "aFuturePart"],
    ["a name that is no plain word", { [PRIVATE]: 1 }, undefined],
    ["a text", PRIVATE, undefined],
  ])("%s: a block that holds the notice and says so; with carryOriginal, the part", (_name, part, name) => {
    const out = drive([ev([part, { text: "Hi." }], last)]);
    expect(blocks(out)).toEqual([{ type: "provider-raw", vendor: "google", raw: { unit: "part", reason: "unknown", ...(name !== undefined ? { name } : {}) }, partial: true }]);
    expect(JSON.stringify(out)).not.toContain(PRIVATE);
    expect(out.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    const [block] = blocks(drive([ev([part, { text: "Hi." }], last)], true));
    expect(block).toMatchObject({ type: "provider-raw", vendor: "google" });
    expect(block).not.toHaveProperty("partial");
    expect(JSON.stringify(block)).toContain(PRIVATE);
  });
});
