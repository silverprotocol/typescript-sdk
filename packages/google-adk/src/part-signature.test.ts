/**
 * Gemini signs parts of its answer, and a signature must go back to it unchanged,
 * inside its part (SPEC.md §8 item 8). Whatever part holds one, the stream and the
 * stored message hold it, byte for byte.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const SIGNATURE = "Q0FFU0lnPT0rL2FiYw==";
const run = (parts: Obj[], partial = false): AgEvent[] => {
  const n = createAdkNormalizer({ invokeId: "i" });
  const native: Obj = { invocationId: "inv", author: "agent", content: { role: "model", parts }, ...(partial ? { partial } : {}) };
  return [...n.push(native), ...n.flush()];
};
const raws = (out: AgEvent[]) => out.flatMap((e) => (e.type === "content.block" && Reflect.get(Object(e.block), "type") === "provider-raw" ? [Reflect.get(Object(e.block), "raw")] : []));

const HOMELESS: Array<[string, Obj]> = [
  ["an image", { inlineData: { mimeType: "image/png", data: "AAAA" } }],
  ["an image marked as a thought", { thought: true, inlineData: { mimeType: "image/png", data: "AAAA" } }],
  ["a file", { fileData: { fileUri: "gs://b/f", mimeType: "text/plain" } }],
  ["code", { executableCode: { code: "1", language: "PYTHON" } }],
  ["a code result", { codeExecutionResult: { outcome: "OUTCOME_OK", output: "1" } }],
  ["a server-side tool's call", { toolCall: { id: "t1", toolType: "GOOGLE_SEARCH_WEB" } }],
  ["a server-side tool's result", { toolResponse: { id: "t1", response: {} } }],
  ["a malformed image", { inlineData: { mimeType: "image/png" } }],
  ["a call without a name", { functionCall: { id: "c1", args: {} } }],
];

describe("a part's signature", () => {
  it.each<[string, Obj]>([
    ...HOMELESS,
    ["a call", { functionCall: { id: "c1", name: "look", args: {} } }],
    ["a text", { text: "Hi." }],
    ["an empty text", { text: "" }],
    ["a thought", { thought: true, text: "Hm." }],
    ["nothing else", {}],
    ["a part the package does not know", { aFuturePart: { a: 1 } }],
  ])("on %s reaches the stream and the stored message, once and unchanged", (_label, part) => {
    for (const partial of [false, true]) {
      const out = run([{ ...part, thoughtSignature: SIGNATURE }], partial);
      const holding = out.filter((e) => JSON.stringify(e).includes(JSON.stringify(SIGNATURE)));
      expect(holding.length, `partial ${partial}`).toBeGreaterThan(0);
      expect(JSON.stringify(reduce(out).result.messages).split(JSON.stringify(SIGNATURE))).toHaveLength(2);
      for (const e of out) expect(AgEvent.safeParse(e).success, e.type).toBe(true);
    }
  });

  it.each(HOMELESS)("on %s adds nothing else to what the part gives without one", (_label, part) => {
    const without = run([part]);
    const signed = run([{ ...part, thoughtSignature: SIGNATURE }]);
    const stripped = signed.flatMap((e): AgEvent[] => {
      const block: unknown = Reflect.get(e, "block");
      if (e.type !== "content.block" || Reflect.get(Object(block), "type") !== "provider-raw") return [e];
      const { thoughtSignature: _signature, ...raw } = Reflect.get(Object(block), "raw") as Obj;
      return Object.keys(raw).length === 0 ? [] : [AgEvent.parse(Object.assign({}, e, { block: { type: "provider-raw", vendor: "google", raw } }))];
    });
    expect(stripped.map((e, seq) => ({ ...e, seq }))).toEqual(without);
  });

  it("stands right before the block of its part, and with a server-side tool's part inside the same block", () => {
    const image = run([{ text: "One." }, { inlineData: { mimeType: "image/png", data: "AAAA" }, thoughtSignature: SIGNATURE }]).filter((e) => e.type === "content.block");
    expect(image.map((e) => Reflect.get(Object(Reflect.get(e, "block")), "type"))).toEqual(["provider-raw", "image"]);
    const toolCall = { id: "t1", toolType: "GOOGLE_SEARCH_WEB" };
    expect(raws(run([{ toolCall, thoughtSignature: SIGNATURE }]))).toEqual([{ toolCall, thoughtSignature: SIGNATURE }]);
  });

  it("that is empty or absent leaves no trace", () => {
    for (const [, part] of HOMELESS) expect(run([{ ...part, thoughtSignature: "" }])).toEqual(run([part]));
  });
});
