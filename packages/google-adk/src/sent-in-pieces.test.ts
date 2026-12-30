/** In `StreamingMode.SSE`, ADK repeats a whole reply in the event that closes it. What a chunk has brought goes out once. */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (partial: boolean, parts: Obj[], more: Obj = {}): Obj => ({ invocationId: "i", author: "a", partial, content: { role: "model", parts }, ...more });
const END: Obj = { finishReason: "STOP" };
const text = (t: string): Obj => ({ text: t });
const PARTS: [string, Obj][] = [
  ["a search that Google runs", { toolCall: { id: "s1", toolType: "GOOGLE_SEARCH_WEB", args: { queries: ["q"] } }, thoughtSignature: "S" }],
  ["a picture", { inlineData: { mimeType: "image/png", data: "AA==" } }],
  ["code", { executableCode: { language: "PYTHON", code: "print(1)" } }],
  ["a part of a new kind", { brandNew: { x: 1 } }],
];
const grounded = (box: string): Obj => ({ groundingMetadata: { searchEntryPoint: { renderedContent: box }, groundingChunks: [{ web: { uri: "https://a.example/", title: "A" } }] } });

function count(natives: Obj[], ...types: string[]): number {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
  const out = [...natives.flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  expect(reduce(out).needsResync).toBe(false);
  return out.filter((e) => types.includes(e.type)).length;
}

describe.each(PARTS)("%s", (_what, part) => {
  const blocks = (natives: Obj[]): number => count(natives, "content.block", "ext.google.unparsed");
  const streamed = [ev(true, [part, text("Look")]), ev(true, [text("ing.")])];

  it("in a chunk with a text goes out once", () => {
    expect(blocks([...streamed, ev(false, [part, text("Looking.")], END)])).toBe(1);
  });
  it("as often as the reply has it", () => {
    expect(blocks([ev(true, [part, part, text("L")]), ev(false, [part, part, text("L")], END)])).toBe(2);
    expect(blocks([...streamed, ev(false, [part, part, text("Looking.")], END)])).toBe(2);
  });
  it("in the closing event alone, or without streaming, goes out too", () => {
    expect(blocks([ev(true, [text("L")]), ev(false, [part, text("L")], END)])).toBe(1);
    expect(blocks([ev(false, [part, text("L")], END)])).toBe(1);
  });
  it("goes out again for the next reply and for another agent", () => {
    const tool = [ev(false, [{ functionCall: { id: "f", name: "n", args: {} } }]), { ...ev(false, []), content: { role: "user", parts: [{ functionResponse: { id: "f", name: "n", response: { ok: true } } }] } }];
    expect(blocks([...streamed, ev(false, [part, text("Looking.")]), ...tool, ev(false, [part, text("Again.")], END)])).toBe(2);
    expect(blocks([ev(true, [part, text("L")]), { ...ev(false, [part, text("Other.")]), author: "b" }, ev(false, [part, text("L")], END)])).toBe(2);
  });
});

it("what the model searched for goes out once for a reply, beside its sources", () => {
  const queries = (natives: Obj[]): unknown[] => {
    const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
    return [...natives.flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" })].flatMap((e) => (e.type === "content.block" ? [Reflect.get(Object(e.block), "raw")] : []));
  };
  const searched = (more: Obj): Obj => ({ groundingMetadata: { groundingChunks: [{ web: { uri: "https://a.example/", title: "A" } }], ...more } });
  const web = { webSearchQueries: ["weather Oslo"] };
  expect(queries([ev(false, [text("Cold.")], { ...searched(web), ...END })])).toEqual([{ groundingMetadata: web }]);
  expect(queries([ev(true, [text("Cold.")], searched(web)), ev(false, [text("Cold.")], { ...searched(web), ...END })])).toEqual([{ groundingMetadata: web }]);
  expect(queries([ev(false, [text("A.")], searched(web)), ev(false, [text("B.")], { ...searched(web), ...END })])).toHaveLength(2);
  const all = { ...web, imageSearchQueries: ["Oslo"], retrievalQueries: ["plan"] };
  expect(queries([ev(false, [text("Cold.")], { ...searched(all), ...END })])).toEqual([{ groundingMetadata: all }]);
  for (const none of [{}, { webSearchQueries: [] }, { webSearchQueries: null }] as Obj[]) expect(queries([ev(false, [text("Cold.")], { ...searched(none), ...END })])).toEqual([]);
});

it("Google's search box is shown once for a reply, and again for the next search", () => {
  const boxes = (natives: Obj[]): number => count(natives, "display.required");
  expect(boxes([ev(true, [text("Cold.")], grounded("<b>1</b>")), ev(false, [text("Cold.")], { ...grounded("<b>1</b>"), ...END })])).toBe(1);
  expect(boxes([ev(true, [text("Co")], grounded("<b>1</b>")), ev(true, [text("ld.")], grounded("<b>2</b>")), ev(false, [text("Cold.")], { ...grounded("<b>2</b>"), ...END })])).toBe(2);
  expect(boxes([ev(false, [text("A.")], grounded("<b>1</b>")), ev(false, [text("B.")], { ...grounded("<b>1</b>"), ...END })])).toBe(2);
});
