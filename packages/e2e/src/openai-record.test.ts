import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "@silverprotocol/core";
import { openaiCensusEvents, otherApiFrame } from "./openai-record.js";

const CORPUS = join(import.meta.dirname, "..", "corpus");
const recordings = readdirSync(CORPUS).sort().flatMap((name) => {
  const file = join(CORPUS, name, "openai.native.json");
  return existsSync(file) ? [{ name, native: JSON.parse(readFileSync(file, "utf8")) as JsonValue[] }] : [];
});
const other = recordings.filter((r) => r.native.some((e) => otherApiFrame(e) !== undefined));
type Obj = { [k: string]: JsonValue };

describe("an OpenAI recording on another model API", () => {
  it("leaves a recording on the Responses API as it is", () => {
    const responses = recordings.filter((r) => !other.includes(r));
    expect(responses.length).toBeGreaterThan(20);
    for (const r of responses) expect(openaiCensusEvents(r.native), r.name).toEqual(r.native);
  });

  it("the recordings hold no kind of provider frame, and no member of a chunk, that nobody has looked at", () => {
    const frames = other.flatMap((r) => r.native.map(otherApiFrame).filter((f) => f !== undefined));
    const kinds = new Set(frames.map((f) => String(f["type"] ?? f["object"])));
    expect([...kinds].sort()).toEqual(["chat.completion.chunk", "custom", "finish", "reasoning-delta", "reasoning-end", "reasoning-start", "response-metadata", "stream-start", "text-delta", "text-end", "text-start", "tool-call", "tool-input-delta", "tool-input-end", "tool-input-start"]);
    const chunks = frames.filter((f) => f["object"] === "chat.completion.chunk");
    const keys = (objects: Obj[]) => [...new Set(objects.flatMap((o) => Object.keys(o)))].sort();
    const choices = chunks.flatMap((c) => c["choices"] as Obj[]);
    expect(keys(chunks)).toEqual(["choices", "created", "id", "model", "obfuscation", "object", "service_tier", "system_fingerprint", "usage"]);
    expect(keys(choices)).toEqual(["delta", "finish_reason", "index"]);
    expect(keys(choices.map((c) => c["delta"] as Obj))).toEqual(["content", "refusal", "role", "tool_calls"]);
  });

  it("keeps everything of the SDK's own events but the repeated chunk and an empty delta", () => {
    const chunk = { object: "chat.completion.chunk", id: "c" };
    const raw = (data: Obj): JsonValue => ({ type: "raw_model_stream_event", data });
    const item = { type: "message", id: "m" };
    const result = { type: "function_call_result", callId: "x" };
    expect(openaiCensusEvents([
      raw({ type: "model", event: chunk }),
      raw({ type: "output_text_delta", delta: "a", itemId: "1", providerData: chunk }),
      raw({ type: "output_text_delta", delta: "", itemId: "1" }),
      raw({ type: "response_done", response: { usage: { inputTokens: 1 }, output: [item] } }),
      { type: "run_item_stream_event", name: "message_output_created", item: { rawItem: item } },
      { type: "run_item_stream_event", name: "tool_output", item: { rawItem: result } },
    ])).toEqual([
      raw({ type: "model" }),
      raw({ type: "output_text_delta", delta: "a", itemId: "1" }),
      raw({ type: "output_text_delta", itemId: "1" }),
      raw({ type: "response_done", response: { usage: { inputTokens: 1 }, otherApiOutput: [item] } }),
      { type: "run_item_stream_event", name: "message_output_created", item: { otherApiItem: item } },
      { type: "run_item_stream_event", name: "tool_output", item: { rawItem: result } },
    ]);
  });
});
