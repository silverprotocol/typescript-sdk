/**
 * What this version doesn't know goes out by its name only, wherever it stands: in every object of every kind of part an unknown
 * member is planted, and in the place of every plain value an object. What comes out has to be content, or stand inside
 * something that the provider reads back.
 */
import { describe, expect, it } from "vitest";
import { createVercelNormalizer, type VercelStreamPart } from "./index.js";

const SECRET = "SECRET-UNKNOWN";
type Bag = { [k: string]: unknown };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const META = {
  openai: { itemId: "i", phase: "final_answer", namespace: "n", caller: { type: "program", callerId: "x" }, annotations: [{ type: "file_citation", filename: "f", file_id: "f" }] },
  anthropic: { type: "x", citations: [{ type: "char_location", cited_text: "x" }], caller: { type: "code_execution_20260120", toolId: "x" }, from: { model: "x" }, usage: { input_tokens: 1, iterations: [{ type: "x" }] } },
  google: { thoughtSignature: "x", promptFeedback: { blockReason: "x" } },
  xai: { itemId: "x" }, perplexity: { snippet: "x" },
  cohere: { start: 1, sources: [{ type: "x", id: "x" }] },
  openrouter: { content: "x", reasoning_details: [{ type: "reasoning.text", text: "x" }], annotations: [{ type: "file", file: { hash: "h", name: "n" } }] },
};
const call = { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, providerMetadata: META };
const source = { type: "source", sourceType: "document", id: "d", title: "T", filename: "f", mediaType: "text/plain", providerMetadata: META };
const PARTS: { readonly [name: string]: readonly Bag[] } = {
  "a text": [{ type: "text-start", id: "0", providerMetadata: META }, { type: "text-delta", id: "0", text: "", providerMetadata: META }, { type: "text-end", id: "0", providerMetadata: META, citations: [{ source, citedText: "x", startIndex: 0, endIndex: 1 }] }],
  "a thinking": [{ type: "reasoning-start", id: "0", providerMetadata: META }, { type: "reasoning-end", id: "0", providerMetadata: META }],
  "a call": [{ type: "tool-input-start", id: "c", toolName: "t", inputEncoding: "json", providerMetadata: META }, call], "a result": [call, { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, output: "x", providerMetadata: META }],
  "an approval of a policy": [call, { type: "tool-approval-request", approvalId: "a", isAutomatic: true, reason: "x", toolCall: call }, { type: "tool-approval-response", approvalId: "a", approved: true, reason: "x", toolCall: call }],
  "a source": [source], "a file": [{ type: "file", file: { base64: "aGk=", mediaType: "image/png" }, providerMetadata: META }], "a file of the thinking": [{ type: "reasoning-file", file: { base64: "aGk=", mediaType: "image/png" }, providerMetadata: META }],
  "a custom part": [{ type: "custom", kind: "anthropic.message_start", providerMetadata: META }], "a message in the run": [{ type: "steering-message", id: "m", message: "x", stepNumber: 1 }], "the provider's answer": [{ type: "raw", rawValue: "x" }],
  warnings: [{ type: "start-step", request: {}, warnings: [{ type: "other", message: "x" }] }],
  "a step's end": [{ type: "finish-step", finishReason: "stop", usage, response: { id: "r", modelId: "m" }, providerMetadata: { anthropic: { stopDetails: { type: "refusal", explanation: "x" } }, google: { groundingMetadata: { webSearchQueries: ["x"], groundingSupports: [{ segment: { text: "x" }, groundingChunkIndices: [0] }] } } } }],
  "the run's end": [{ type: "finish", finishReason: "stop", stoppedBy: "model", totalUsage: usage }],
};
/** What the app, the model or a tool wrote, and what goes whole because the provider reads it back. */
const CONTENT = /(?:^|\.)(?:input|output|message|rawValue|title|toolName)(?:$|\.)|(?:^|\.)providerMetadata\.\w+\.(?:caller|citations|from|to|reasoning_details)(?:$|\.)/;

type Path = readonly (string | number)[];
const at = (v: unknown, path: Path): unknown => path.reduce<unknown>((x, k) => (x as Bag)[k], v);
const paths = (v: unknown, path: Path = []): Path[] => [path, ...(typeof v === "object" && v !== null ? Object.entries(v).flatMap(([k, x]) => paths(x, [...path, Array.isArray(v) ? Number(k) : k])) : [])];
const put = <T>(v: T, path: Path, x: unknown): T => {
  const copy = structuredClone(v);
  (at(copy, path.slice(0, -1)) as Bag)[path.at(-1)!] = x;
  return copy;
};
const sent = (parts: readonly Bag[], options = {}): string => {
  const n = createVercelNormalizer(options);
  return JSON.stringify([...[{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...parts].flatMap((p) => n.push(p as VercelStreamPart)), ...n.flush()]);
};

describe("an unknown member, or an object in the place of a plain value", () => {
  it.each(Object.entries(PARTS))("%s", (_, parts) => {
    const out: string[] = [];
    let tried = 0;
    for (const path of paths(parts)) {
      const name = path.slice(1).join(".");
      if (path.length === 0 || CONTENT.test(name) || path.at(-1) === "type") continue;
      const v = at(parts, path);
      const plants = typeof v === "object" && v !== null ? (Array.isArray(v) ? [[...(v as unknown[]), { zz: SECRET }], { zz: SECRET }] : [{ ...v, zz: SECRET }, { ...v, zz: { deep: [SECRET] } }, ...(path.length > 1 ? [[{ zz: SECRET }]] : [])]) : [{ zz: SECRET }, [{ zz: SECRET }]];
      for (const plant of plants) {
        tried += 1;
        if (sent(put(parts, path, plant)).includes(SECRET)) out.push(`${name}: ${JSON.stringify(plant).slice(0, 60)}`);
      }
    }
    expect(tried).toBeGreaterThan(1);
    expect(out).toEqual([]);
  });

  it("control: with `carryOriginal` such a member does come out, so the search would see one", () => {
    expect(sent(put(PARTS["a text"]!, [0, "providerMetadata", "openai", "zz"], SECRET), { carryOriginal: true })).toContain(SECRET);
  });
});
