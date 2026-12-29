/**
 * A refused shell call and a refused patch call, as the real SDK streamed them in two versions
 * (fixtures/openai-refused, openai-refused-fixtures.gen.test.ts), both invokes in one reader.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

const DIR = join(import.meta.dirname, "..", "fixtures", "openai-refused");
const SENTENCE = "Tool execution was not approved.";
const load = (version: string, name: string, invoke: number): JsonValue[] => JSON.parse(readFileSync(join(DIR, version, `${name}.invoke${invoke}.native.json`), "utf8")) as JsonValue[];
const versions = readdirSync(DIR).filter((name) => /^\d/.test(name));

it("there is one set for the lowest supported version and one more", () => {
  expect(versions).toContain("0.15.0");
  expect(versions.length).toBeGreaterThan(1);
});

describe.each(versions)("@openai/agents %s", (version) => {
  /** Both invokes, each with a normalizer of its own, folded in one reader. */
  function fold(name: string, change: (native: JsonValue) => JsonValue = (native) => native) {
    const reducer = new Reducer();
    const events = [1, 2].map((invoke): AgEvent[] => {
      const n = createOpenaiNormalizer({ invokeId: `i${invoke}` });
      const out = [...load(version, name, invoke).flatMap((native) => n.push(change(native))), ...n.flush()];
      for (const event of out) reducer.push(event);
      return out;
    });
    expect(reducer.needsResync).toBe(false);
    const result = reducer.result();
    return { events, result, done: events.flat().filter((e) => e.type === "tool.done"), block: result.messages.flatMap((m) => m.content).find((b) => b.type === "tool-result") };
  }

  it("a shell call closes as refused, and what the SDK said of it stays", () => {
    const { done, block, result } = fold("shell");
    const output = [{ stdout: "", stderr: SENTENCE, outcome: { type: "exit", exitCode: null } }];
    expect(done).toEqual([expect.objectContaining({ toolCallId: "call_1", outcome: "denied", structuredContent: output })]);
    expect(done[0]).not.toHaveProperty("isError");
    expect(block).toMatchObject({ toolCallId: "call_1", outcome: "denied", content: [{ type: "text", text: SENTENCE }], structuredContent: output });
    expect(result.turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
  });

  it("a patch call closes as refused", () => {
    const { done, block, result } = fold("patch");
    expect(done).toEqual([expect.objectContaining({ toolCallId: "call_1", outcome: "denied" })]);
    expect(done[0]).not.toHaveProperty("isError");
    expect(block).toMatchObject({ toolCallId: "call_1", outcome: "denied", content: [{ type: "text", text: SENTENCE }] });
    expect(result.turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
  });

  it.each(["shell", "patch"])("control: the same %s result with the SDK's mark that it ran is no refusal", (name) => {
    const ran = (native: JsonValue): JsonValue => {
      const event = native as { name?: string; item?: object };
      return event.name === "tool_output" ? { ...event, item: { ...event.item, executionStatus: "executed" } } : native;
    };
    expect(fold(name, ran).done).toEqual([expect.objectContaining({ outcome: "error" })]);
  });
});
