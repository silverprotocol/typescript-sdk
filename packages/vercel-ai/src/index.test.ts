/**
 * Fixture suite for `@silverprotocol/vercel-ai`.
 *
 * Every native sequence below was CAPTURED from real ai@7.0.26 fullStream
 * output (keyless MockLanguageModelV3 runs, 2026-07-20 — generator preserved
 * in the private workspace validation kit). They are pasted verbatim except
 * that the bulky derived `performance` bag on finish-step is trimmed
 * everywhere but F1 (kept there to prove extra-field tolerance).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgEvent, Reducer, RESULT_UNKNOWN, StreamAssembler, reduce as foldBatch } from "@silverprotocol/core";
import { VERCEL_HOST_ERROR, createVercelNormalizer, stepLimit } from "./index.js";
import { REQUEST_CHARS } from "./same-request.js";

/** With the reasons of failures: what clients get without them is in failure-text.test.ts. */
function run(parts: unknown[]): AgEvent[] {
  const n = createVercelNormalizer({ invokeId: "vercel", carryErrorText: true });
  const out: AgEvent[] = [];
  for (const p of parts) out.push(...n.push(p));
  out.push(...n.flush());
  return out;
}

function types(evs: AgEvent[]): string[] {
  return evs.map((e) => (e as { type: string }).type);
}

function expectAllParse(evs: AgEvent[]): void {
  for (const ev of evs) expect(() => AgEvent.parse(ev)).not.toThrow();
}

function reduce(evs: AgEvent[]) {
  const r = new Reducer();
  for (const ev of evs) r.push(ev);
  return r.result();
}

const USAGE = {
  inputTokens: 5,
  inputTokenDetails: { noCacheTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0 },
  outputTokens: 7,
  outputTokenDetails: { textTokens: 4, reasoningTokens: 3 },
  totalTokens: 12,
};
const RESPONSE_S1 = { id: "resp-s1", timestamp: "1970-01-01T00:00:00.000Z", modelId: "mock-model" };

describe("F1 — single-step text turn (captured text-single-step)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "Hello " },
    { type: "text-delta", id: "t1", text: "world" },
    { type: "text-end", id: "t1" },
    {
      type: "finish-step",
      finishReason: "stop",
      rawFinishReason: "stop",
      usage: USAGE,
      // real capture carries a large derived `performance` bag — kept here to
      // prove tolerance of unmapped extra fields on a known arm.
      performance: { stepTimeMs: 9.7, toolExecutionMs: {}, responseTimeMs: 7.1 },
      response: RESPONSE_S1,
    },
    { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE },
  ];

  it("emits the full lifecycle in order and closes turn.done{stop}", () => {
    const out = run(parts);
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.delta",
      "text.end",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.done",
    ]);
    expectAllParse(out);
  });

  it("message.metadata carries the step's response identity (only available at finish-step)", () => {
    const out = run(parts);
    const meta = out.find((e) => e.type === "message.metadata") as {
      metadata: Record<string, unknown>;
    };
    expect(meta.metadata["responseId"]).toBe("resp-s1");
    expect(meta.metadata["model"]).toBe("mock-model");
  });

  it("per-step usage rides message.end; turn.done carries totalUsage verbatim-mapped, no cumulative flag", () => {
    const out = run(parts);
    const msgEnd = out.find((e) => e.type === "message.end") as { usage?: Record<string, unknown> };
    expect(msgEnd.usage).toEqual({
      inputTokens: 5,
      outputTokens: 7,
      totalTokens: 12,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
      reasoningTokens: 3,
    });
    const done = out.find((e) => e.type === "turn.done") as {
      finishReason: string;
      usage?: Record<string, unknown>;
    };
    expect(done.finishReason).toBe("stop");
    expect(done.usage?.["totalTokens"]).toBe(12);
    expect(done.usage?.["cumulative"]).toBeUndefined();
  });

  it("reduces to one turn with one assistant message reading 'Hello world'", () => {
    const { messages, turns } = reduce(run(parts));
    expect(turns).toHaveLength(1);
    expect(messages).toHaveLength(1);
    const text = messages[0]!.content.find((b) => b.type === "text") as { text: string };
    expect(text.text).toBe("Hello world");
  });
});

describe("F2 — two-step tool run (captured tool-two-step)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "tool-input-start", id: "call_1", toolName: "echo", dynamic: false },
    { type: "tool-input-delta", id: "call_1", delta: '{"text":' },
    { type: "tool-input-delta", id: "call_1", delta: '"hi"}' },
    { type: "tool-input-end", id: "call_1" },
    { type: "tool-call", toolCallId: "call_1", toolName: "echo", input: { text: "hi" } },
    {
      type: "tool-result",
      toolCallId: "call_1",
      toolName: "echo",
      input: { text: "hi" },
      output: { result: "echo: hi" },
      dynamic: false,
    },
    {
      type: "finish-step",
      finishReason: "tool-calls",
      rawFinishReason: "tool-calls",
      usage: USAGE,
      response: RESPONSE_S1,
    },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "echo: hi" },
    { type: "text-end", id: "t1" },
    {
      type: "finish-step",
      finishReason: "stop",
      rawFinishReason: "stop",
      usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13, inputTokenDetails: {}, outputTokenDetails: {} },
      response: { id: "resp-s2", timestamp: "1970-01-01T00:00:00.000Z", modelId: "mock-model" },
    },
    { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE },
  ];

  it("normalizes the full tool lifecycle and two step-messages under ONE turn", () => {
    const out = run(parts);
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "tool.start",
      "tool.args.delta",
      "tool.args.delta",
      "tool.args.assembled",
      "tool.done",
      "message.metadata",
      "message.end",
      "step.done",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.end",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.done",
    ]);
    expectAllParse(out);
  });

  it("tool-input-end is a no-op; assembled input is the parsed object; tool.done carries the result as one data block", () => {
    const out = run(parts);
    const assembled = out.find((e) => e.type === "tool.args.assembled") as { input: unknown };
    expect(assembled.input).toEqual({ text: "hi" });
    const done = out.find((e) => e.type === "tool.done") as {
      outcome: string;
      content?: unknown;
    };
    expect(done.outcome).toBe("ok");
    expect(done.content).toEqual([{ type: "data", name: "echo", data: { result: "echo: hi" } }]);
  });

  it("the two messages carry DISTINCT synthetic ids and distinct responseIds in metadata", () => {
    const out = run(parts);
    const starts = out.filter((e) => e.type === "message.start") as { id: string }[];
    expect(starts).toHaveLength(2);
    expect(starts[0]!.id).not.toBe(starts[1]!.id);
    const metas = out.filter((e) => e.type === "message.metadata") as {
      metadata: Record<string, unknown>;
    }[];
    expect(metas.map((m) => m.metadata["responseId"])).toEqual(["resp-s1", "resp-s2"]);
  });

  it("reduces to one turn, two messages, with tool-call + tool-result blocks", () => {
    const { messages, turns } = reduce(run(parts));
    expect(turns).toHaveLength(1);
    expect(messages).toHaveLength(2);
    const blocks = messages.flatMap((m) => m.content);
    expect(blocks.some((b) => b.type === "tool-call")).toBe(true);
    expect(blocks.some((b) => b.type === "tool-result")).toBe(true);
  });
});

describe("reasoning lifecycle (captured reasoning-then-text)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "reasoning-start", id: "r1" },
    { type: "reasoning-delta", id: "r1", text: "thinking..." },
    { type: "reasoning-end", id: "r1" },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "answer" },
    { type: "text-end", id: "t1" },
    { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "stop", totalUsage: USAGE },
  ];

  it("maps reasoning-* (which carry `text`, not `delta`) to reasoning.start/delta/end", () => {
    const out = run(parts);
    expect(types(out)).toContain("reasoning.start");
    expect(types(out)).toContain("reasoning.delta");
    expect(types(out)).toContain("reasoning.end");
    expectAllParse(out);
  });

  it("the item id goes out under any provider's name, and nothing else beside it", () => {
    const end = (providerMetadata: object) => run(parts.map((p) => (p.type === "reasoning-end" ? { ...p, providerMetadata } : p) as { type: string })).find((e) => e.type === "reasoning.end")!;
    for (const provider of ["openai", "azure", "xai", "p"]) expect(end({ [provider]: { itemId: "rs_1", other: "x" } })).toMatchObject({ providerMetadata: { [provider]: { itemId: "rs_1" } } });
    expect(end({ openai: { itemId: "rs_1", other: "x" } })).toHaveProperty("providerMetadata", { openai: { itemId: "rs_1" } });
    for (const bag of [{ openai: { itemId: 7 } }, { openai: { itemId: "" } }, { openai: { itemId: `sk-proj-${"Fake0".repeat(10)}` } }, { openai: { itemId: "r".repeat(513) } }, { openai: null }]) expect(end(bag)).not.toHaveProperty("providerMetadata");
  });

  it("an item id that looks like a key, or is too long, is left out at every place, not changed", () => {
    const KEY = `sk-proj-${"Fake0".repeat(10)}`;
    const at = (itemId: string) => {
      const providerMetadata = { openai: { itemId, phase: "x" } };
      const more = [{ type: "text-start", id: "t", providerMetadata }, { type: "text-end", id: "t", providerMetadata }, { type: "source", sourceType: "url", id: "s", url: "https://a.example", providerMetadata }, { type: "reasoning-file", file: { base64: "aGk=", mediaType: "image/png" }, providerMetadata }, { type: "custom", kind: "openai.compaction", providerMetadata: { openai: { type: "compaction", itemId, encryptedContent: "S" } } }];
      return JSON.stringify(run(more as { type: string }[]));
    };
    expect(at("msg_1").match(/msg_1"/g)).toHaveLength(5);
    for (const odd of [KEY, "m".repeat(513)]) {
      const out = at(odd);
      expect(out).not.toMatch(/itemId/);
      expect(out).not.toContain(odd);
      expect(out.match(/"phase":"x"/g)).toHaveLength(4);
    }
  });

  it("does NOT emit reasoning.opaque when reasoning-end carries no providerMetadata", () => {
    const out = run(parts);
    expect(types(out)).not.toContain("reasoning.opaque");
  });
});

describe("encrypted-reasoning carry (captured echo-gpt56 @ai 7.0.34 reasoning-end shape — first vercel census triage, 2026-07-25)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    {
      type: "reasoning-start",
      id: "rs_abc:0",
      providerMetadata: {
        openai: { itemId: "rs_abc", reasoningEncryptedContent: "gAAAA-early-snapshot" },
      },
    },
    { type: "reasoning-delta", id: "rs_abc:0", text: "thinking..." },
    {
      type: "reasoning-end",
      id: "rs_abc:0",
      providerMetadata: {
        openai: { itemId: "rs_abc", reasoningEncryptedContent: "gAAAA-final-blob" },
      },
    },
    { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "stop", totalUsage: USAGE },
  ];

  it("carries reasoning-end's providerMetadata.<provider>.reasoningEncryptedContent as reasoning.opaque {kind:'encrypted'} (the claude signature / adk thoughtSignature analog)", () => {
    const out = run(parts);
    const opaque = out.find((e) => e.type === "reasoning.opaque") as
      | { id: string; kind: string; value: string; provider?: string }
      | undefined;
    expect(opaque).toBeDefined();
    expect(opaque).toMatchObject({
      id: "rs_abc:0",
      kind: "encrypted",
      value: "gAAAA-final-blob", // the END blob (final/authoritative), not the start snapshot
      provider: "openai",
    });
    // exactly one carry — the reasoning-start snapshot is not separately emitted
    expect(out.filter((e) => e.type === "reasoning.opaque")).toHaveLength(1);
    // The id goes back with it: without its sealed value a thinking is found by the id alone.
    expect(reduce(out).messages[0]!.content.find((b) => b.type === "reasoning")).toMatchObject({ providerMetadata: { openai: { itemId: "rs_abc" } }, opaque: { value: "gAAAA-final-blob" } });
    // ordering: opaque follows reasoning.end, like the claude facet's sequence
    const typesArr = types(out);
    expect(typesArr.indexOf("reasoning.opaque")).toBeGreaterThan(typesArr.indexOf("reasoning.end"));
    expectAllParse(out);
  });
});

describe("empty text-delta metadata carry (synthetic ai>=7.0.42 wire — changeset 6de2ec1: the empty-text guard now passes chunks whose providerMetadata is their whole payload)", () => {
  const META = { openai: { itemId: "msg_001", annotations: [] } };

  // 7.0.42+-shaped: the empty delta exists ONLY to convey its metadata bag.
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "Hello " },
    { type: "text-delta", id: "t1", text: "", providerMetadata: META },
    { type: "text-delta", id: "t1", text: "world" },
    { type: "text-end", id: "t1" },
    { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "stop", totalUsage: USAGE },
  ];

  it("emits exactly one text.delta per wire chunk (no spurious events) and carries the bag on the empty one", () => {
    const out = run(parts);
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.delta",
      "text.delta",
      "text.end",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.done",
    ]);
    const deltas = out.filter((e) => e.type === "text.delta") as {
      delta: string;
      providerMetadata?: unknown;
    }[];
    expect(deltas.map((d) => d.delta)).toEqual(["Hello ", "", "world"]);
    expect(deltas[1]!.providerMetadata).toEqual(META);
    // the carry is scoped to the empty chunk — its neighbors stay bare
    expect("providerMetadata" in deltas[0]!).toBe(false);
    expect("providerMetadata" in deltas[2]!).toBe(false);
    expectAllParse(out);
  });

  it("folds clean through the Reducer: text uncorrupted, bag merged onto the sealed block, no park", () => {
    const out = run(parts);
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
    const { messages, turns } = r.result();
    expect(turns).toHaveLength(1);
    expect(messages).toHaveLength(1);
    const text = messages[0]!.content.find((b) => b.type === "text") as {
      text: string;
      providerMetadata?: unknown;
    };
    expect(text.text).toBe("Hello world");
    expect(text.providerMetadata).toEqual(META);
  });

  it("a plain empty delta WITHOUT metadata keeps the pre-7.0.42 mapping (bare text.delta, fold clean)", () => {
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", text: "" },
      { type: "text-delta", id: "t1", text: "ok" },
      { type: "text-end", id: "t1" },
      { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]);
    const deltas = out.filter((e) => e.type === "text.delta");
    expect(deltas).toHaveLength(2);
    expect(deltas[0]).toEqual({
      type: "text.delta",
      seq: 4,
      id: "t1",
      messageId: "msg_turn_vercel_1_s1",
      delta: "",
      turnId: "turn_vercel_1",
    });
    const { messages } = reduce(out);
    const text = messages[0]!.content.find((b) => b.type === "text") as { text: string };
    expect(text.text).toBe("ok");
    expectAllParse(out);
  });

  it("negative control: a 7.0.41-shaped stream (non-empty deltas only, bag on a NON-empty delta) normalizes byte-identically — no providerMetadata key anywhere", () => {
    // Non-empty deltas passed the old guard too, so a bag on one is a
    // pre-7.0.42-possible wire — its disposition (disclosed drop) must not move.
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", text: "Hello ", providerMetadata: META },
      { type: "text-delta", id: "t1", text: "world" },
      { type: "text-end", id: "t1" },
      { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]);
    const deltas = out.filter((e) => e.type === "text.delta");
    expect(deltas).toEqual([
      {
        type: "text.delta",
        seq: 4,
        id: "t1",
        messageId: "msg_turn_vercel_1_s1",
        delta: "Hello ",
        turnId: "turn_vercel_1",
      },
      {
        type: "text.delta",
        seq: 5,
        id: "t1",
        messageId: "msg_turn_vercel_1_s1",
        delta: "world",
        turnId: "turn_vercel_1",
      },
    ]);
    expectAllParse(out);
  });

  it("a hostile non-object bag on an empty delta degrades to the bare pre-7.0.42 mapping, never throws", () => {
    const n = createVercelNormalizer();
    const out = [
      ...n.push({ type: "start" }),
      ...n.push({ type: "start-step", request: {}, warnings: [] }),
      ...n.push({ type: "text-start", id: "t1" }),
      ...n.push({ type: "text-delta", id: "t1", text: "", providerMetadata: "not-a-bag" }),
      ...n.flush(),
    ];
    const delta = out.find((e) => e.type === "text.delta");
    expect(delta).toBeDefined();
    expect("providerMetadata" in delta!).toBe(false);
    expectAllParse(out);
  });
});

describe("text-start/text-end providerMetadata carry (captured echo-gpt56/gpt6astra/gpt6luna/gpt6sol shape: OpenAI `phase` on both parts)", () => {
  // Verbatim shape of corpus/echo-gpt6sol/vercel.native.json's text parts.
  const FINAL = { openai: { itemId: "msg_final", phase: "final_answer" } };
  const COMMENTARY = { openai: { itemId: "msg_comm", phase: "commentary" } };

  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1", providerMetadata: COMMENTARY },
    { type: "text-delta", id: "t1", text: "Checking the tool." },
    { type: "text-end", id: "t1", providerMetadata: COMMENTARY },
    { type: "text-start", id: "t2", providerMetadata: FINAL },
    { type: "text-delta", id: "t2", text: "Done." },
    { type: "text-end", id: "t2", providerMetadata: FINAL },
    { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "stop", totalUsage: USAGE },
  ];

  it("carries each part's bag verbatim on text.start AND text.end (phase known before the first delta)", () => {
    const out = run(parts);
    const starts = out.filter((e) => e.type === "text.start") as { id: string; providerMetadata?: unknown }[];
    const ends = out.filter((e) => e.type === "text.end") as { id: string; providerMetadata?: unknown }[];
    expect(starts.map((e) => [e.id, e.providerMetadata])).toEqual([
      ["t1", COMMENTARY],
      ["t2", FINAL],
    ]);
    expect(ends.map((e) => [e.id, e.providerMetadata])).toEqual([
      ["t1", COMMENTARY],
      ["t2", FINAL],
    ]);
    // the deltas stay bare — the carry is on the block boundaries only
    for (const d of out.filter((e) => e.type === "text.delta")) expect("providerMetadata" in d).toBe(false);
    expectAllParse(out);
  });

  it("folds clean: commentary and final answer stay SEPARATE text blocks, each with its own phase", () => {
    const r = new Reducer();
    for (const e of run(parts)) r.push(e);
    expect(r.needsResync).toBe(false);
    const { messages } = r.result();
    expect(messages).toHaveLength(1);
    const blocks = messages[0]!.content.filter((b) => b.type === "text") as {
      text: string;
      providerMetadata?: unknown;
    }[];
    expect(blocks.map((b) => [b.text, b.providerMetadata])).toEqual([
      ["Checking the tool.", COMMENTARY],
      ["Done.", FINAL],
    ]);
  });

  it("negative control: bag-less text parts normalize byte-identically — no providerMetadata key on text.start/text.end", () => {
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", text: "ok" },
      { type: "text-end", id: "t1" },
      { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]);
    expect(out.filter((e) => e.type === "text.start" || e.type === "text.end")).toEqual([
      { type: "text.start", seq: 3, id: "t1", messageId: "msg_turn_vercel_1_s1", turnId: "turn_vercel_1" },
      { type: "text.end", seq: 5, id: "t1", messageId: "msg_turn_vercel_1_s1", turnId: "turn_vercel_1" },
    ]);
    expectAllParse(out);
  });

  it("a hostile bag on text-start/text-end never throws: a non-object is skipped, a circular bag keeps everything but its repeated node", () => {
    const circular: { [k: string]: unknown } = { p: {} };
    (circular["p"] as { [k: string]: unknown })["caller"] = circular;
    const n = createVercelNormalizer();
    const out = [
      ...n.push({ type: "start" }),
      ...n.push({ type: "start-step", request: {}, warnings: [] }),
      ...n.push({ type: "text-start", id: "t1", providerMetadata: "not-a-bag" }),
      ...n.push({ type: "text-delta", id: "t1", text: "ok" }),
      ...n.push({ type: "text-end", id: "t1", providerMetadata: circular }),
      ...n.flush(),
    ];
    // A non-object bag has nothing to carry.
    expect("providerMetadata" in (out.find((x) => x.type === "text.start") ?? {})).toBe(false);
    // A circular bag degrades per node (core toJsonValueSafe): the cycle becomes
    // "[Circular]" at the repeated node and the rest of the bag rides. Before the json-safe switch it collapsed to
    // "[object Object]" and was dropped whole.
    expect((out.find((x) => x.type === "text.end") as { providerMetadata?: unknown }).providerMetadata).toEqual({
      p: { caller: "[Circular]" },
    });
    expectAllParse(out);
  });
});

describe("error arm A — in-band error, provider still finishes (captured error-midstream-finish)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "partial" },
    { type: "error", error: "provider hiccup" },
    { type: "text-end", id: "t1" },
    { type: "finish", finishReason: "stop", totalUsage: USAGE },
  ];

  it("emits a non-terminal error advisory and still closes turn.done", () => {
    const out = run(parts);
    const err = out.find((e) => e.type === "error") as { message: string };
    expect(err.message).toBe("provider hiccup");
    expect(types(out)).toContain("turn.done");
    expect(types(out)).not.toContain("turn.error");
    expectAllParse(out);
  });
});

describe("error arm A2 — SDK-synthesized finish{error} (captured error-then-eof)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "partial" },
    { type: "error", error: "mid-flight failure" },
    { type: "finish-step", finishReason: "error", usage: {}, response: RESPONSE_S1 },
    { type: "finish", finishReason: "error", totalUsage: {} },
  ];

  it("routes finishReason 'error' to turn.error carrying the stashed message", () => {
    const out = run(parts);
    const terminal = out.find((e) => e.type === "turn.error") as { message: string };
    expect(terminal.message).toBe("mid-flight failure");
    expect(types(out)).not.toContain("turn.done");
    // the open text stream + message are sealed BEFORE the terminal
    expect(types(out).indexOf("message.end")).toBeLessThan(types(out).indexOf("turn.error"));
    expectAllParse(out);
  });
});

describe("error arm B — error then EOF, no finish at all (captured dostream-reject)", () => {
  const parts = [{ type: "start" }, { type: "error", error: "connect ECONNREFUSED" }];

  it("flush() self-seals the turn as turn.error with the stashed message", () => {
    const out = run(parts);
    expect(types(out)).toEqual(["turn.start", "error", "turn.error"]);
    const terminal = out.find((e) => e.type === "turn.error") as { message: string };
    expect(terminal.message).toBe("connect ECONNREFUSED");
    expectAllParse(out);
  });
});

describe("error arm C — transport throw, host sentinel (captured transport-throw)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "par" },
    { type: VERCEL_HOST_ERROR, message: "Error: socket reset" },
  ];

  it("closes open text + message, then turn.error — no dangling state for flush", () => {
    const out = run(parts);
    const t = types(out);
    expect(t).toContain("text.end");
    expect(t.indexOf("message.end")).toBeLessThan(t.indexOf("turn.error"));
    expect(t.filter((x) => x === "turn.error")).toHaveLength(1);
    expect(t).not.toContain("turn.abort"); // flush must not double-close
    expectAllParse(out);
  });
});

// ─── StreamProviderError carry (ai>=7.0.80 wraps provider error frames) ──────

/**
 * Shape-faithful stand-in for ai>=7.0.80's `StreamProviderError` — `ai` is an
 * optional peer this package never imports (not even as a devDependency), so
 * the fixture mirrors the real class's constructor field-for-field: `name`
 * `AI_StreamProviderError` (AISDKError sets it as an OWN prop), `cause`, and
 * own enumerable `type` / `code` / `statusCode` / `isRetryable` / `data` (the
 * raw provider frame). The real class's symbol-keyed marker is JSON-invisible
 * and irrelevant to the facet's structural read, so it is omitted.
 */
class FakeStreamProviderError extends Error {
  readonly type?: string;
  readonly code?: string | number;
  readonly statusCode?: number;
  readonly isRetryable: boolean;
  readonly data?: unknown;
  constructor(fields: {
    message: string;
    type?: string;
    code?: string | number;
    statusCode?: number;
    isRetryable: boolean;
    data?: unknown;
    cause?: unknown;
  }) {
    super(fields.message);
    this.name = "AI_StreamProviderError";
    this.cause = fields.cause;
    this.type = fields.type;
    this.code = fields.code;
    this.statusCode = fields.statusCode;
    this.isRetryable = fields.isRetryable;
    this.data = fields.data;
  }
}

/** Raw OpenAI Responses `error` SSE frame as @ai-sdk/openai 4.0.56 hands it to
 *  the SDK (rides `StreamProviderError.data` verbatim). */
const OPENAI_ERROR_FRAME = {
  type: "error",
  code: "rate_limit_exceeded",
  message: "Rate limit reached for gpt-4o-mini",
  param: null,
  sequence_number: 3,
};

const RATE_LIMIT = () =>
  new FakeStreamProviderError({
    message: "Rate limit reached for gpt-4o-mini",
    type: "error", // the SSE envelope name is what @ai-sdk/openai puts here on the real wire
    code: "rate_limit_exceeded",
    statusCode: 429,
    isRetryable: true, // SDK-inferred from 429 when the frame omits it
    data: OPENAI_ERROR_FRAME,
  });

const STEP = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];

describe("a request that the provider refuses: whether to try again, and the provider's code", () => {
  // The SDK's own errors: APICallError has the provider's answer in `data`, and RetryError stands around the last one.
  const call = (isRetryable: boolean, code?: unknown) => Object.assign(new Error("secret words"), { statusCode: 429, isRetryable, data: { error: { message: "secret words", type: "requests", code } } });
  const retried = (last: unknown) => Object.assign(new Error("Failed after 3 attempts. Last error: secret words"), { reason: "maxRetriesExceeded", errors: [last], lastError: last });
  const told = (error: unknown) => {
    const n = createVercelNormalizer(); // as it is without `carryErrorText`
    const out = [...n.push({ type: "start" }), ...n.push({ type: "error", error }), ...n.flush()];
    expect(JSON.stringify(out)).not.toContain("secret words");
    const { code, retriable } = out.find((e) => e.type === "turn.error") as { code?: string; retriable?: boolean };
    return { code, retriable };
  };
  it("are the same with the SDK's retries and without", () => {
    for (const isRetryable of [true, false]) {
      const error = call(isRetryable, "rate_limit_exceeded");
      for (const one of [error, retried(error)]) expect(told(one)).toEqual({ code: "rate_limit_exceeded", retriable: isRetryable });
    }
  });
  it("a number or words in place of the code are none", () => {
    for (const code of [429, null, undefined, "two words", { a: 1 }]) expect(told(retried(call(true, code)))).toEqual({ code: undefined, retriable: true });
  });
  it("the error's own word comes first", () => {
    expect(told(Object.assign(retried(call(true, "inner")), { code: "outer", isRetryable: false }))).toEqual({ code: "outer", retriable: false });
  });
  it("a tool that throws such an error gives no code of it", () => {
    const out = run([...STEP, { type: "tool-call", toolCallId: "c", toolName: "t", input: {} }, { type: "tool-error", toolCallId: "c", toolName: "t", input: {}, error: retried(call(true, "rate_limit_exceeded")) }]);
    expect(out.find((e) => e.type === "tool.done")).not.toHaveProperty("errorCode");
  });
});

describe("StreamProviderError carry — arm A: error part, provider still finishes", () => {
  it("error event carries code (provider code) + retriable; message = Error.message; turn.done unchanged", () => {
    const out = run([
      ...STEP,
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", text: "partial" },
      { type: "error", error: RATE_LIMIT() },
      { type: "text-end", id: "t1" },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]);
    const err = out.find((e) => e.type === "error");
    expect(err).toStrictEqual({
      type: "error",
      seq: 5,
      message: "Rate limit reached for gpt-4o-mini",
      code: "rate_limit_exceeded",
      retriable: true,
      turnId: "turn_vercel_1",
    });
    const done = out.find((e) => e.type === "turn.done");
    expect(done).toBeDefined();
    expect("code" in done!).toBe(false);
    expect("retriable" in done!).toBe(false);
    expect(types(out)).not.toContain("turn.error");
    expectAllParse(out);
  });

  it("does NOT fall back to `type` when `code` is absent (the wire's `type` is the SSE envelope name); numeric codes stringify", () => {
    const typeOnly = run([
      ...STEP,
      {
        type: "error",
        error: new FakeStreamProviderError({
          message: "overloaded",
          type: "error", // what @ai-sdk/openai stamps: the SSE event name, not a classification
          statusCode: 503,
          isRetryable: true,
        }),
      },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]);
    const a = typeOnly.find((e) => e.type === "error") as { code?: string; retriable?: boolean };
    expect("code" in a).toBe(false);
    expect(a.retriable).toBe(true);

    const numeric = run([
      ...STEP,
      {
        type: "error",
        error: new FakeStreamProviderError({ message: "bad request", code: 400, isRetryable: false }),
      },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]);
    const b = numeric.find((e) => e.type === "error") as { code?: string; retriable?: boolean };
    expect(b.code).toBe("400");
    expect(b.retriable).toBe(false); // an asserted `false` is carried, not dropped
    expectAllParse([...typeOnly, ...numeric]);
  });
});

describe("StreamProviderError carry — arm A2: SDK-synthesized finish{error}", () => {
  it("turn.error carries the stashed message + code + retriable", () => {
    const out = run([
      ...STEP,
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", text: "partial" },
      { type: "error", error: RATE_LIMIT() },
      { type: "finish-step", finishReason: "error", usage: {}, response: RESPONSE_S1 },
      { type: "finish", finishReason: "error", totalUsage: {} },
    ]);
    const terminal = out.find((e) => e.type === "turn.error");
    expect(terminal).toStrictEqual({
      type: "turn.error",
      seq: 10,
      turnId: "turn_vercel_1",
      message: "Rate limit reached for gpt-4o-mini",
      code: "rate_limit_exceeded",
      retriable: true,
    });
    expect(types(out)).not.toContain("turn.done");
    expectAllParse(out);
  });
});

// ─── toolChoice enforcement (ai>=7.0.94, changeset 36b3364) ──────────────────

/**
 * Shape-faithful stand-in for ai>=7.0.94's `ToolChoiceViolationError` — `ai` is
 * an optional peer this package never imports (not even as a devDependency), so
 * the fixture mirrors the real class field-for-field: it extends `AISDKError`,
 * which sets ONLY `name` (`AI_ToolChoiceViolationError`) and `cause` as own
 * props, plus the subclass's own `toolChoice` / `finishReason` / `provider` /
 * `modelId` / `content`. Note what is NOT there: no `code`, no `isRetryable` —
 * this is an SDK-side enforcement error, not a wrapped provider frame — so
 * `errFields` projects it to `{message}` alone (asserted below). The real
 * class's symbol-keyed marker is JSON-invisible and irrelevant to the facet's
 * structural read, so it is omitted. Default messages are copied verbatim from
 * the ai@7.0.100 constructor (unchanged at ai@7.0.111).
 */
class FakeToolChoiceViolationError extends Error {
  readonly toolChoice: { type: "required" } | { type: "tool"; toolName: string };
  readonly finishReason: string;
  readonly provider: string;
  readonly modelId: string;
  readonly content: unknown[];
  constructor(fields: {
    toolChoice: { type: "required" } | { type: "tool"; toolName: string };
    finishReason: string;
    provider: string;
    modelId: string;
    content: unknown[];
  }) {
    super(
      fields.toolChoice.type === "required"
        ? "Model response did not contain a tool call even though tool choice was required."
        : `Model response did not contain a call to the required tool '${fields.toolChoice.toolName}'.`,
    );
    this.name = "AI_ToolChoiceViolationError";
    this.toolChoice = fields.toolChoice;
    this.finishReason = fields.finishReason;
    this.provider = fields.provider;
    this.modelId = fields.modelId;
    this.content = fields.content;
  }
}

const VIOLATION_REQUIRED_MESSAGE =
  "Model response did not contain a tool call even though tool choice was required.";
const VIOLATION_TOOL_MESSAGE =
  "Model response did not contain a call to the required tool 'lookup'.";

/**
 * FIXTURE-ONLY, BY CONSTRUCTION — do not hunt for a live cassette. Our e2e
 * capture config never sets `toolChoice`: the agent leaves `prepareToolChoice`
 * at its `'auto'` default, and ai only enforces `required` / `{type:'tool'}`,
 * so this producer of the `error` part cannot fire on any captured run. That
 * holds for BOTH shapes below (A, and B in its historical and current forms).
 * The wire below is transcribed from the ai@7.0.100 runtime rather than a
 * capture, and re-read against ai@7.0.111:
 *  - the violation check runs immediately after the model's terminal chunk
 *    (`model-call-end`) and enqueues `{type:'error', error: ToolChoiceViolationError}`;
 *  - the step transform turns that `error` into `stepFinishReason = 'error'`
 *    while KEEPING the model's own `rawFinishReason` — hence the
 *    `finishReason:'error'` + `rawFinishReason:'stop'|'tool-calls'` pairing;
 *  - `finish` is built as `{finishReason: stepFinishReason, rawFinishReason,
 *    totalUsage: combinedUsage}`, and `combinedUsage` accrues the step's real
 *    usage regardless of the violation — the tokens were burned.
 * ai@7.0.108 (ccf98e7) now runs the violation check BEFORE it enqueues the
 * internal `model-call-end`, and stamps that chunk's finishReason `'error'`.
 * The `error` part still follows it. Shape A's fullStream bytes do not move:
 * the step transform already ended on `'error'`, and there is no tool to hold
 * back. Shape B's bytes do: see the two shape-B blocks.
 */
describe("toolChoice enforcement shape A — required/tool with NO qualifying tool call (ai>=7.0.94; fullStream unchanged by ai@7.0.108)", () => {
  const VIOLATION = () =>
    new FakeToolChoiceViolationError({
      toolChoice: { type: "required" },
      finishReason: "stop",
      provider: "openai.responses",
      modelId: "gpt-5-mini",
      content: [{ type: "text", text: "I'll just answer directly." }],
    });

  // Everything up to (but excluding) the terminal `finish` part.
  const HEAD = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "I'll just answer directly." },
    { type: "text-end", id: "t1" },
    { type: "error", error: VIOLATION() },
    {
      type: "finish-step",
      finishReason: "error", // overwritten by the error chunk…
      rawFinishReason: "stop", // …while the model's own raw reason survives
      usage: USAGE,
      response: RESPONSE_S1,
    },
  ];
  const parts = [
    ...HEAD,
    { type: "finish", finishReason: "error", rawFinishReason: "stop", totalUsage: USAGE },
  ];

  it("routes to the finish{error} branch: full ordered event list, advisory error before message.end", () => {
    const out = run(parts);
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.end",
      "error",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.error",
    ]);
    expectAllParse(out);
  });

  it("the advisory is message-ONLY — ToolChoiceViolationError exposes no code/isRetryable", () => {
    const out = run(parts);
    expect(out.find((e) => e.type === "error")).toStrictEqual({
      type: "error",
      seq: 6,
      message: VIOLATION_REQUIRED_MESSAGE,
      turnId: "turn_vercel_1",
    });
  });

  it("MIRROR — turn.error forwards finish.totalUsage, mapped exactly as turn.done maps it", () => {
    const out = run(parts);
    expect(out.find((e) => e.type === "turn.error")).toStrictEqual({
      type: "turn.error",
      seq: 10,
      turnId: "turn_vercel_1",
      message: VIOLATION_REQUIRED_MESSAGE,
      usage: {
        inputTokens: 5,
        outputTokens: 7,
        totalTokens: 12,
        cacheReadTokens: 2,
        cacheWriteTokens: 0,
        reasoningTokens: 3,
      },
    });
    // same mapper as the success close — identical bag off the identical bag
    const done = run([
      ...HEAD.slice(0, -1),
      { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]).find((e) => e.type === "turn.done") as { usage?: unknown };
    expect(done.usage).toStrictEqual(
      (out.find((e) => e.type === "turn.error") as { usage?: unknown }).usage,
    );
    // the per-step message.end bag is untouched by the carry
    const msgEnd = out.find((e) => e.type === "message.end") as { usage?: unknown };
    expect(msgEnd.usage).toStrictEqual(done.usage);
  });

  it("NEGATIVE CONTROL — totalUsage absent ⇒ NO usage key; output byte-identical to the pre-carry shape", () => {
    const bare = run([...HEAD, { type: "finish", finishReason: "error", rawFinishReason: "stop" }]);
    // every event before the terminal is untouched by the carry
    expect(bare.slice(0, -1)).toStrictEqual(run(parts).slice(0, -1));
    const terminal = bare.at(-1)!;
    expect(terminal).toStrictEqual({
      type: "turn.error",
      seq: 10,
      turnId: "turn_vercel_1",
      message: VIOLATION_REQUIRED_MESSAGE,
    });
    expect("usage" in terminal).toBe(false);
    expectAllParse(bare);
  });

  it("NEGATIVE CONTROL — an all-null totalUsage bag stays absent, never an empty object", () => {
    const nulled = run([
      ...HEAD,
      {
        type: "finish",
        finishReason: "error",
        rawFinishReason: "stop",
        // ai's createNullLanguageModelUsage(): every slot present-but-undefined
        totalUsage: {
          inputTokens: undefined,
          outputTokens: undefined,
          totalTokens: undefined,
          inputTokenDetails: {},
          outputTokenDetails: {},
        },
      },
    ]);
    const terminal = nulled.at(-1)!;
    expect("usage" in terminal).toBe(false);
    expect(terminal).toStrictEqual({
      type: "turn.error",
      seq: 10,
      turnId: "turn_vercel_1",
      message: VIOLATION_REQUIRED_MESSAGE,
    });
  });
});

describe("toolChoice enforcement shape B, HISTORICAL — {type:'tool'} satisfied by the WRONG tool (ai 7.0.94–7.0.107 only)", () => {
  const VIOLATION = () =>
    new FakeToolChoiceViolationError({
      toolChoice: { type: "tool", toolName: "lookup" },
      finishReason: "tool-calls",
      provider: "openai.responses",
      modelId: "gpt-5-mini",
      content: [{ type: "tool-call", toolCallId: "call_1", toolName: "echo" }],
    });

  /**
   * FIXTURE-ONLY (same reason as shape A — capture config never sets
   * toolChoice). HISTORICAL: this wire exists only on ai 7.0.94–7.0.107.
   * ai@7.0.108 (ccf98e7) stopped executing a violating tool call, so the
   * current runtime yields shape B' below instead. It is kept as a
   * regression fixture: a synthetic wire that still pins how the facet
   * handles a standalone advisory `error` on a turn that then succeeds.
   * Ordering transcribed from the ai@7.0.100 runtime:
   * `executeToolsFromStream` runs the step's tools inside its own
   * `model-call-end` transform and AWAITS them, so `tool-result` is enqueued
   * BEFORE the violation `error` reaches the step transform; `finish-step` is
   * only produced in that transform's flush, so it always trails both. The
   * wrong-tool call still executes and still counts as a client tool output, so
   * the loop is not finished and a SECOND step runs — here with `prepareStep`
   * having relaxed toolChoice back to `'auto'` (toolChoice is re-read per step),
   * which is why the run ends `finish{finishReason:'stop'}` and the facet takes
   * the finish arm's SUCCESS branch.
   */
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "tool-input-start", id: "call_1", toolName: "echo", dynamic: true },
    { type: "tool-input-delta", id: "call_1", delta: '{"text":"hi"}' },
    { type: "tool-input-end", id: "call_1" },
    { type: "tool-call", toolCallId: "call_1", toolName: "echo", input: { text: "hi" }, dynamic: true },
    {
      type: "tool-result",
      toolCallId: "call_1",
      toolName: "echo",
      input: { text: "hi" },
      output: { result: "echo: hi" },
      dynamic: true,
    },
    { type: "error", error: VIOLATION() },
    {
      type: "finish-step",
      finishReason: "error",
      rawFinishReason: "tool_calls",
      usage: USAGE,
      response: RESPONSE_S1,
    },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "echo: hi" },
    { type: "text-end", id: "t1" },
    {
      type: "finish-step",
      finishReason: "stop",
      rawFinishReason: "stop",
      usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 },
      response: { id: "resp-s2", timestamp: "1970-01-01T00:00:00.000Z", modelId: "mock-model" },
    },
    {
      type: "finish",
      finishReason: "stop",
      rawFinishReason: "stop",
      totalUsage: { inputTokens: 14, outputTokens: 11, totalTokens: 25 },
    },
  ];

  it("FULL ORDERED event list — a standalone `error` precedes message.end on a turn that then closes turn.done", () => {
    const out = run(parts);
    // The ordering IS the claim: on the 7.0.94–7.0.107 runtime this was the
    // first shape on this facet where an advisory `error` rides inside a step
    // that is followed by another step and a SUCCESSFUL turn close.
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "tool.start",
      "tool.args.delta",
      "tool.args.assembled",
      "tool.done",
      "error",
      "message.metadata",
      "message.end",
      "step.done",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.end",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.done",
    ]);
    expectAllParse(out);
  });

  it("the stashed error does NOT leak into the successful close (finish clears it)", () => {
    const out = run(parts);
    expect(types(out)).not.toContain("turn.error");
    const done = out.find((e) => e.type === "turn.done")!;
    expect(done).toStrictEqual({
      type: "turn.done",
      seq: 19,
      turnId: "turn_vercel_1",
      outcome: { type: "success" },
      finishReason: "stop",
      usage: { inputTokens: 14, outputTokens: 11, totalTokens: 25 },
    });
    expect("message" in done).toBe(false);
    expect("code" in done).toBe(false);
    expect("retriable" in done).toBe(false);
  });

  it("the violating step still seals normally: the wrong tool's result rides, step 1 keeps its own usage + raw reason", () => {
    const out = run(parts);
    const err = out.find((e) => e.type === "error") as { message: string };
    expect(err.message).toBe(VIOLATION_TOOL_MESSAGE);
    const toolDone = out.find((e) => e.type === "tool.done") as {
      outcome: string;
      content?: unknown;
    };
    expect(toolDone.outcome).toBe("ok");
    expect(toolDone.content).toStrictEqual([{ type: "data", name: "echo", data: { result: "echo: hi" } }]);
    const meta = out.find((e) => e.type === "message.metadata") as {
      metadata: Record<string, unknown>;
    };
    expect(meta.metadata["rawFinishReason"]).toBe("tool_calls"); // model's own reason survives
    const msgEnds = out.filter((e) => e.type === "message.end") as { usage?: unknown }[];
    expect(msgEnds[0]!.usage).toStrictEqual({
      inputTokens: 5,
      outputTokens: 7,
      totalTokens: 12,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
      reasoningTokens: 3,
    });
  });

  it("reduces to ONE successful turn with two messages (tool-call + tool-result blocks intact)", () => {
    const { messages, turns } = reduce(run(parts));
    expect(turns).toHaveLength(1);
    expect(messages).toHaveLength(2);
    const blocks = messages.flatMap((m) => m.content);
    expect(blocks.some((b) => b.type === "tool-call")).toBe(true);
    expect(blocks.some((b) => b.type === "tool-result")).toBe(true);
  });
});

describe("toolChoice enforcement shape B' — {type:'tool'} answered with the WRONG tool (ai>=7.0.108, changeset ccf98e7)", () => {
  const VIOLATION = () =>
    new FakeToolChoiceViolationError({
      toolChoice: { type: "tool", toolName: "lookup" },
      // the constructor still receives the model's UNIFIED reason; only the
      // internal model-call-end chunk is stamped 'error'
      finishReason: "tool-calls",
      provider: "openai.responses",
      modelId: "gpt-5-mini",
      content: [{ type: "tool-call", toolCallId: "call_1", toolName: "echo" }],
    });

  /**
   * FIXTURE-ONLY (same reason as shape A — capture config never sets
   * toolChoice). This is the CURRENT runtime for shape B. Transcribed from
   * ai@7.0.111:
   *  - stream-language-model-call.ts computes the violation BEFORE enqueuing
   *    the internal `model-call-end`, stamps that chunk finishReason 'error',
   *    then enqueues the `error` part;
   *  - execute-tools-from-stream.ts returns early on a `model-call-end` whose
   *    finishReason fails isToolExecutionAllowedFinishReason (only 'stop' and
   *    'tool-calls' pass), so the `echo` call is NEVER executed: no
   *    tool-result, no tool-error;
   *  - stream-text.ts sees 1 client tool call against 0 outputs + 0 denials,
   *    so the loop does not continue and it enqueues `finish{finishReason:
   *    'error', rawFinishReason, totalUsage: combinedUsage}`.
   * The streamed tool-input parts and the `tool-call` are forwarded as they
   * arrive, before the model's terminal chunk, so they precede the `error`.
   */
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "tool-input-start", id: "call_1", toolName: "echo", dynamic: true },
    { type: "tool-input-delta", id: "call_1", delta: '{"text":"hi"}' },
    { type: "tool-input-end", id: "call_1" },
    { type: "tool-call", toolCallId: "call_1", toolName: "echo", input: { text: "hi" }, dynamic: true },
    { type: "error", error: VIOLATION() },
    {
      type: "finish-step",
      finishReason: "error",
      rawFinishReason: "tool_calls",
      usage: USAGE,
      response: RESPONSE_S1,
    },
    { type: "finish", finishReason: "error", rawFinishReason: "tool_calls", totalUsage: USAGE },
  ];

  it("FULL ORDERED event list — the wrong tool is never settled and the run closes turn.error", () => {
    const out = run(parts);
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "tool.start",
      "tool.args.delta",
      "tool.args.assembled",
      "error",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.error",
    ]);
    expect(types(out)).not.toContain("tool.done");
    expect(types(out)).not.toContain("turn.done");
    expectAllParse(out);
  });

  it("turn.error carries the violation message and usage == the mapped finish.totalUsage; the advisory is message-only", () => {
    const out = run(parts);
    expect(out.find((e) => e.type === "error")).toStrictEqual({
      type: "error",
      seq: 6,
      message: VIOLATION_TOOL_MESSAGE,
      turnId: "turn_vercel_1",
    });
    expect(out.at(-1)).toStrictEqual({
      type: "turn.error",
      seq: 10,
      turnId: "turn_vercel_1",
      message: VIOLATION_TOOL_MESSAGE,
      usage: {
        inputTokens: 5,
        outputTokens: 7,
        totalTokens: 12,
        cacheReadTokens: 2,
        cacheWriteTokens: 0,
        reasoningTokens: 3,
      },
    });
  });

  it("the violating step seals normally: the model's raw reason survives in metadata, message.end keeps the step usage", () => {
    const out = run(parts);
    const meta = out.find((e) => e.type === "message.metadata") as {
      metadata: Record<string, unknown>;
    };
    expect(meta.metadata).toStrictEqual({
      responseId: "resp-s1",
      model: "mock-model",
      rawFinishReason: "tool_calls",
    });
    const msgEnd = out.find((e) => e.type === "message.end") as { usage?: unknown };
    expect(msgEnd.usage).toStrictEqual(
      (out.find((e) => e.type === "turn.error") as { usage?: unknown }).usage,
    );
  });

  it("folds as the 7.0.70 resultless-call shape: one errored turn, a tool-call block with NO tool-result, no resync", () => {
    const r = new Reducer();
    for (const e of run(parts)) r.push(e);
    expect(r.needsResync).toBe(false);
    const { messages, turns } = r.result();
    expect(turns).toHaveLength(1);
    expect(messages).toHaveLength(1);
    const blocks = messages[0]!.content;
    const call = blocks.find((b) => b.type === "tool-call") as
      | { toolCallId: string; name: string }
      | undefined;
    expect(call).toMatchObject({ toolCallId: "call_1", name: "echo" });
    expect(blocks.some((b) => b.type === "tool-result")).toBe(false);
  });
});

// ─── tool approval auto-denial (ai>=7.0.102, changeset 8b92ba9) ──────────────

/**
 * FIXTURE-ONLY, BY CONSTRUCTION — the e2e capture agent passes no
 * `toolApproval`, and a tool's own `needsApproval` can only resolve to
 * 'user-approval', never 'denied', so no captured run reaches the auto-denial.
 * Wire transcribed from the ai@7.0.111 runtime:
 *  - execute-tools-from-stream.ts `case 'denied'`: the `tool-call` is
 *    forwarded first, then tool-approval-request{isAutomatic:true},
 *    tool-approval-response{approved:false, reason} and — NEW in 7.0.102 —
 *    tool-output-denied{toolCallId, toolName}; the tool is not executed;
 *  - stream-text.ts forwards tool-output-denied as a step part. 1 client call
 *    settled by 1 denial lets the loop continue, so a second step has the
 *    model answer with the denial in its prompt;
 *  - streamText's INITIAL pass (stream-text.ts, before the first start-step)
 *    also enqueues a bare tool-output-denied{toolCallId, toolName} for every
 *    approval denied in a PREVIOUS call, next to tool-result / tool-error for
 *    prior-call approvals it executes or rejects — ids with no tool.start in
 *    this turn.
 */
const DENY_CALL = { type: "tool-call", toolCallId: "call_1", toolName: "echo", input: { text: "hi" } };
const DENY_REQUEST = {
  type: "tool-approval-request",
  approvalId: "approval-1",
  toolCall: DENY_CALL,
  isAutomatic: true,
};
const DENY_RESPONSE = {
  type: "tool-approval-response",
  approvalId: "approval-1",
  approved: false,
  toolCall: DENY_CALL,
  reason: "echo is disabled by policy",
};
const DENIED = { type: "tool-output-denied", toolCallId: "call_1", toolName: "echo" };

/** Step 2 + close: the model answers after seeing the denial. */
const DENY_TAIL = [
  {
    type: "finish-step",
    finishReason: "tool-calls",
    rawFinishReason: "tool_calls",
    usage: USAGE,
    response: RESPONSE_S1,
  },
  { type: "start-step", request: {}, warnings: [] },
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", text: "I could not run echo." },
  { type: "text-end", id: "t1" },
  {
    type: "finish-step",
    finishReason: "stop",
    rawFinishReason: "stop",
    usage: USAGE,
    response: { id: "resp-s2", timestamp: "1970-01-01T00:00:00.000Z", modelId: "mock-model" },
  },
  { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE },
];

/** 7.0.102+ in-step auto-denial on a STREAMED tool call. */
const DENY_PARTS = [
  { type: "start" },
  { type: "start-step", request: {}, warnings: [] },
  { type: "tool-input-start", id: "call_1", toolName: "echo" },
  { type: "tool-input-delta", id: "call_1", delta: '{"text":"hi"}' },
  { type: "tool-input-end", id: "call_1" },
  DENY_CALL,
  DENY_REQUEST,
  DENY_RESPONSE,
  DENIED,
  ...DENY_TAIL,
];

describe("tool-output-denied — in-step auto-denial (ai>=7.0.102, changeset 8b92ba9)", () => {
  it("MIRROR — FULL ORDERED event list: tool-output-denied settles the call as tool.done; request/response still ride the frame carry", () => {
    const out = run(DENY_PARTS);
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "tool.start",
      "tool.args.delta",
      "tool.args.assembled",
      "ext.vercel.frame", // tool-approval-request (HITL mapping still deferred)
      "ext.vercel.frame", // tool-approval-response
      "tool.done", // tool-output-denied — formerly a third ext.vercel.frame
      "message.metadata",
      "message.end",
      "step.done",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.end",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.done",
    ]);
    const frames = out.filter((e) => e.type === "ext.vercel.frame");
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ kind: "tool-approval-request", frame: DENY_REQUEST });
    expect(frames[1]).toMatchObject({ kind: "tool-approval-response", frame: DENY_RESPONSE });
    expectAllParse(out);
  });

  it("MIRROR — tool.done{outcome:'denied'} carries the approval response's reason as its text; NOT an isError alias", () => {
    const out = run(DENY_PARTS);
    const done = out.find((e) => e.type === "tool.done")!;
    expect(done).toStrictEqual({
      type: "tool.done",
      seq: 8,
      turnId: "turn_vercel_1",
      toolCallId: "call_1",
      outcome: "denied",
      content: [{ type: "text", text: "echo is disabled by policy" }],
    });
    expect("isError" in done).toBe(false);
    expect("errorText" in done).toBe(false);
  });

  it("folds clean: one turn, the tool-call block and a tool-result{outcome:'denied'} block, no resync", () => {
    const r = new Reducer();
    for (const e of run(DENY_PARTS)) r.push(e);
    expect(r.needsResync).toBe(false);
    const { messages, turns } = r.result();
    expect(turns).toHaveLength(1);
    const blocks = messages.flatMap((m) => m.content);
    expect(blocks.find((b) => b.type === "tool-call")).toMatchObject({ toolCallId: "call_1", name: "echo" });
    expect(blocks.find((b) => b.type === "tool-result")).toMatchObject({
      toolCallId: "call_1",
      outcome: "denied",
      content: [{ type: "text", text: "echo is disabled by policy" }],
    });
  });

  it("a NON-streamed denied call (synthesized tool.start path) closes the same way", () => {
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      DENY_CALL,
      DENY_REQUEST,
      DENY_RESPONSE,
      DENIED,
      ...DENY_TAIL,
    ]);
    expect(types(out).slice(0, 9)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "tool.start",
      "tool.args.delta",
      "tool.args.assembled",
      "ext.vercel.frame",
      "ext.vercel.frame",
      "tool.done",
    ]);
    expect(out[8]).toStrictEqual({
      type: "tool.done",
      seq: 8,
      turnId: "turn_vercel_1",
      toolCallId: "call_1",
      outcome: "denied",
      content: [{ type: "text", text: "echo is disabled by policy" }],
    });
    expectAllParse(out);
  });

  it("reason handling: absent ⇒ content [] (no text block); empty string kept (typeof guard); keyed by toolCallId (approving-response strictness pinned separately below)", () => {
    const call2 = { type: "tool-call", toolCallId: "call_2", toolName: "echo", input: { text: "b" } };
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      DENY_CALL,
      // call_1: denied with NO reason (ToolApprovalStatus 'denied' as a bare string)
      { type: "tool-approval-request", approvalId: "a1", toolCall: DENY_CALL, isAutomatic: true },
      { type: "tool-approval-response", approvalId: "a1", approved: false, toolCall: DENY_CALL },
      { type: "tool-output-denied", toolCallId: "call_1", toolName: "echo" },
      call2,
      // call_2: approved WITH a reason, then denied on a later response with ""
      { type: "tool-approval-response", approvalId: "a2", approved: true, toolCall: call2, reason: "ok" },
      { type: "tool-approval-response", approvalId: "a3", approved: false, toolCall: call2, reason: "" },
      { type: "tool-output-denied", toolCallId: "call_2", toolName: "echo" },
      // call_3: denied with no approval response at all ⇒ nothing stashed
      { type: "tool-output-denied", toolCallId: "call_3", toolName: "echo" },
      ...DENY_TAIL,
    ]);
    const dones = out.filter((e) => e.type === "tool.done") as {
      toolCallId: string;
      outcome: string;
      content: unknown[];
    }[];
    expect(dones.map((d) => [d.toolCallId, d.outcome, d.content])).toStrictEqual([
      ["call_1", "denied", []],
      ["call_2", "denied", [{ type: "text", text: "" }]],
      ["call_3", "denied", []],
    ]);
    expectAllParse(out);
  });

  it("a malformed tool-output-denied (no string toolCallId) is told by its name", () => {
    const n = createVercelNormalizer();
    n.push({ type: "start" });
    const out = n.push({ type: "tool-output-denied", toolCallId: 7, toolName: "echo" });
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ seq: expect.any(Number) as number, type: "ext.vercel.unparsed", unit: "event", reason: "malformed", name: "tool-output-denied" });
  });

  it("only a STRICT approved:false stashes a reason: an approving (or non-boolean) response's reason never reaches a tool.done", () => {
    const call2 = { type: "tool-call", toolCallId: "call_2", toolName: "echo", input: { text: "b" } };
    const call3 = { type: "tool-call", toolCallId: "call_3", toolName: "echo", input: { text: "c" } };
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      DENY_CALL,
      call2,
      call3,
      { type: "tool-approval-response", approvalId: "a1", approved: true, toolCall: DENY_CALL, reason: "ok" },
      { type: "tool-approval-response", approvalId: "a2", approved: "false", toolCall: call2, reason: "str" },
      // `approved` absent — falsy but not `false`
      { type: "tool-approval-response", approvalId: "a3", toolCall: call3, reason: "absent" },
      { type: "tool-output-denied", toolCallId: "call_1", toolName: "echo" },
      { type: "tool-output-denied", toolCallId: "call_2", toolName: "echo" },
      { type: "tool-output-denied", toolCallId: "call_3", toolName: "echo" },
      ...DENY_TAIL,
    ]);
    const dones = out.filter((e) => e.type === "tool.done") as { toolCallId: string; content: unknown[] }[];
    expect(dones.map((d) => [d.toolCallId, d.content])).toStrictEqual([
      ["call_1", []],
      ["call_2", []],
      ["call_3", []],
    ]);
  });

  it("a later reasonless denial for the same id clears an earlier stashed reason (no stale text)", () => {
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      DENY_CALL,
      { type: "tool-approval-response", approvalId: "a1", approved: false, toolCall: DENY_CALL, reason: "stale" },
      { type: "tool-approval-response", approvalId: "a2", approved: false, toolCall: DENY_CALL },
      DENIED,
      ...DENY_TAIL,
    ]);
    const done = out.find((e) => e.type === "tool.done") as { content: unknown[] };
    expect(done.content).toStrictEqual([]);
  });

  it("NEGATIVE CONTROL — a 7.0.101-shaped auto-denial (no tool-output-denied) is byte-identical to before: frames only, no tool.done", () => {
    const before = run(DENY_PARTS.filter((p) => p !== DENIED));
    expect(types(before)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "tool.start",
      "tool.args.delta",
      "tool.args.assembled",
      "ext.vercel.frame", // tool-approval-request
      "ext.vercel.frame", // tool-approval-response
      "message.metadata",
      "message.end",
      "step.done",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.end",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.done",
    ]);
    const frames = before.filter((e) => e.type === "ext.vercel.frame");
    expect(frames).toStrictEqual([
      {
        type: "ext.vercel.frame",
        seq: 6,
        kind: "tool-approval-request",
        frame: DENY_REQUEST,
      },
      {
        type: "ext.vercel.frame",
        seq: 7,
        kind: "tool-approval-response",
        frame: DENY_RESPONSE,
      },
    ]);
    expectAllParse(before);
  });

  it("MIRROR — the lone delta between the 7.0.101 and 7.0.102 wires is the tool.done (a third frame on the pre-arm facet)", () => {
    const before = run(DENY_PARTS.filter((p) => p !== DENIED));
    // strip the new tool.done and every seq: the 7.0.102 run equals the
    // 7.0.101 run event for event.
    const strip = (evs: AgEvent[]) =>
      evs
        .filter((e) => e.type !== "tool.done")
        .map((e) => {
          const { seq: _seq, ...rest } = e as { seq: number };
          return rest;
        });
    expect(strip(run(DENY_PARTS))).toStrictEqual(strip(before));
  });
});

describe("tool-output-denied — PRIOR-CALL id from streamText's initial pass (no tool.start this turn)", () => {
  // Initial-pass order (stream-text.ts): denials first, then the prior-call
  // approvals it executed (tool-result) — all before the first start-step.
  const parts = [
    { type: "start" },
    { type: "tool-output-denied", toolCallId: "old1", toolName: "echo" },
    {
      type: "tool-result",
      toolCallId: "old2",
      toolName: "lookup",
      input: { q: "x" },
      output: { ok: true },
    },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "done" },
    { type: "text-end", id: "t1" },
    {
      type: "finish-step",
      finishReason: "stop",
      rawFinishReason: "stop",
      usage: USAGE,
      response: RESPONSE_S1,
    },
    { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE },
  ];

  it("emits a prior-call tool.done right after turn.start, naming its own <turnId>:<id>:result message — settled one way with the initial pass's prior-call tool-result", () => {
    const out = run(parts);
    expect(types(out)).toEqual([
      "turn.start",
      "tool.done", // old1 — denied
      "tool.done", // old2 — ok (the pre-existing initial-pass handling)
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.end",
      "message.metadata",
      "message.end",
      "step.done",
      "turn.done",
    ]);
    expect(types(out)).not.toContain("tool.start"); // no synthesized start for a prior-call id
    expect(out[1]).toStrictEqual({
      type: "tool.done",
      seq: 1,
      turnId: "turn_vercel_1",
      toolCallId: "old1",
      messageId: "turn_vercel_1:old1:result",
      outcome: "denied",
      content: [], // the initial pass's denial carries no reason on the wire
    });
    // same envelope as the prior-call tool-result: its own <turnId>:<id>:result message, turnId from the invoke's turn
    expect(out[2]).toMatchObject({ seq: 2, turnId: "turn_vercel_1", toolCallId: "old2", messageId: "turn_vercel_1:old2:result", outcome: "ok" });
    expectAllParse(out);
  });

  it("§10 item 47 leg pair-vercel (c20; flipped from the 0.7.x KNOWN GAP): after a prior invoke that opened the calls, both prior-call results fold into role:'tool' messages of this invoke's turn, through one Reducer, without parking", () => {
    // The prior invoke: the model called old1 and old2 and the run paused on their approvals.
    const prior = createVercelNormalizer({ invokeId: "vercel_prior" });
    const priorParts = [
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "tool-call", toolCallId: "old1", toolName: "echo", input: {} },
      { type: "tool-call", toolCallId: "old2", toolName: "lookup", input: { q: "x" } },
      { type: "finish-step", finishReason: "tool-calls", rawFinishReason: "tool-calls", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "tool-calls", rawFinishReason: "tool-calls", totalUsage: USAGE },
    ];
    const first: AgEvent[] = [];
    for (const p of priorParts) first.push(...prior.push(p));
    first.push(...prior.flush());
    const second = run(parts); // this invoke: seq restarts at 0
    const r = new Reducer();
    for (const e of [...first, ...second]) r.push(e);
    expect(r.needsResync).toBe(false);
    const thisTurn = (second.find((e) => e.type === "turn.start") as { turnId: string }).turnId;
    for (const id of ["old1", "old2"]) {
      const dones = second.filter((e) => e.type === "tool.done" && (e as { toolCallId?: string }).toolCallId === id) as Array<Record<string, unknown>>;
      expect(dones).toHaveLength(1);
      expect(dones[0]).toMatchObject({ messageId: `${thisTurn}:${id}:result`, turnId: thisTurn });
      expect("more" in dones[0]!).toBe(false);
      expect(second.some((e) => e.type === "tool.start" && (e as { toolCallId?: string }).toolCallId === id)).toBe(false);
      const msg = r.result().messages.find((m) => m.id === `${thisTurn}:${id}:result`);
      expect(msg).toMatchObject({ role: "tool", turnId: thisTurn });
      expect(msg!.content.filter((b) => b.type === "tool-result")).toHaveLength(1);
      // exactly one tool-call and one tool-result for the id across the fold, in different turns
      const all = r.result().messages.flatMap((m) => m.content.map((b) => ({ m, b })));
      expect(all.filter(({ b }) => b.type === "tool-call" && (b as { toolCallId?: string }).toolCallId === id)).toHaveLength(1);
      expect(all.filter(({ b }) => b.type === "tool-result" && (b as { toolCallId?: string }).toolCallId === id)).toHaveLength(1);
    }
    const denied = r.result().messages.find((m) => m.id === `${thisTurn}:old1:result`)!.content[0] as { outcome?: string };
    expect(denied.outcome).toBe("denied");
  });

  describe("what a tool returned goes out once", () => {
    const call = { type: "tool-call", toolCallId: "c", toolName: "t", input: {} };
    const result = (output: unknown, more: object = {}) => ({ type: "tool-result", toolCallId: "c", toolName: "t", input: {}, output, ...more });
    const ran = { providerExecuted: true };
    const dones = (parts: object[], options: Parameters<typeof createVercelNormalizer>[0] = {}) => {
      const n = createVercelNormalizer(options);
      const out = [...[...STEP, ...parts].flatMap((p) => n.push(p)), ...n.flush()];
      expectAllParse(out);
      return out.filter((e) => e.type === "tool.done") as { structuredContent?: unknown; uiData?: unknown; content?: unknown }[];
    };
    // A result that comes in a later run stands without its call.
    const WHO: [string, (output: unknown) => object[]][] = [
      ["a tool of the app", (o) => [call, result(o)]],
      ["a tool that the provider runs", (o) => [{ ...call, ...ran }, result(o, ran)]],
      ["a tool of the app, in a later run", (o) => [result(o)]],
      ["a tool that the provider runs, in a later run", (o) => [result(o, ran)]],
    ];
    it.each(WHO)("%s", (_, parts) => {
      for (const text of ["It rains.", "", '{"a":1}', "2", "null"]) {
        const [done] = dones(parts(text));
        expect(done).toMatchObject({ outcome: "ok", content: [{ type: "text", text }] });
        expect(done).not.toHaveProperty("structuredContent");
        expect(done).not.toHaveProperty("uiData");
      }
      for (const value of [{ a: "x" }, {}, ["x"], [], 2, 0, false, null]) {
        const [done] = dones(parts(value));
        expect(done!.content).toEqual([{ type: "data", name: "t", data: value }]);
        expect(done).not.toHaveProperty("structuredContent");
      }
      // Decided by what goes out: a tool that returned nothing gives null, and a date is a text in JSON.
      expect(dones(parts(undefined))[0]!.content).toEqual([{ type: "data", name: "t", data: null }]);
      const at = new Date(0);
      expect(dones(parts(at))[0]).toMatchObject({ content: [{ type: "text", text: at.toISOString() }] });
      expect(dones(parts(at))[0]).not.toHaveProperty("structuredContent");
    });
    it("a view that the app names has the value in uiData, a text too", () => {
      const toolView = () => ({ resourceUri: "ui://weather/card" });
      for (const [, parts] of WHO.slice(0, 2)) {
        expect(dones(parts("It rains."), { toolView })[0]).toMatchObject({ uiData: "It rains.", content: [{ type: "text", text: "It rains." }] });
        expect(dones(parts("It rains."), { toolView })[0]).not.toHaveProperty("structuredContent");
        expect(dones(parts({ celsius: 21 }), { toolView })[0]).toMatchObject({ uiData: { celsius: 21 }, content: [{ type: "data", name: "t", data: { celsius: 21 } }] });
        expect(dones(parts({ celsius: 21 }), { toolView })[0]).not.toHaveProperty("structuredContent");
      }
    });
    it("an MCP tool's result stays as its server sent it", () => {
      const sent = { content: [{ type: "text", text: "short" }], structuredContent: "a text as data" };
      expect(dones([call, result(sent, { toolMetadata: { clientName: "m" } })])[0]).toMatchObject(sent);
      // With an `outputSchema` of the app's, the MCP client gives the plain value alone: that is no MCP result.
      for (const value of [{ celsius: 21 }, { toolResult: 1 }, [1]]) {
        const [other] = dones([call, result(value, { toolMetadata: { clientName: "m" } })]);
        expect(other!.content).toEqual([{ type: "data", name: "t", data: value }]);
        expect(other).not.toHaveProperty("structuredContent");
      }
    });
    it("a conversation stored with both copies opens as it was, and goes on with the new form", () => {
      const stored = { type: "tool-result", toolCallId: "old", outcome: "ok", structuredContent: { percent: 50 }, content: [{ type: "text", text: '{"percent":50}' }] } as const;
      const before = { id: "m", role: "tool", turnId: "turn_old", threadId: "vercel", content: [stored] };
      const reader = new Reducer();
      reader.push({ type: "messages.snapshot", seq: 0, messages: [before] } as unknown as AgEvent);
      for (const e of run([...STEP, call, result({ percent: 100 }), { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "stop", totalUsage: USAGE }])) reader.push(e);
      expect(reader.needsResync).toBe(false);
      const blocks = reader.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");
      expect(blocks[0]).toEqual(stored);
      expect(blocks[1]).toMatchObject({ content: [{ type: "data", name: "t", data: { percent: 100 } }] });
      expect(blocks[1]).not.toHaveProperty("structuredContent");
    });
    it("a value nested as deep as an event can hold goes out whole, and is stored and read again", () => {
      const nested = (levels: number) => JSON.parse(`${'{"a":'.repeat(levels)}1${"}".repeat(levels)}`) as object;
      for (const levels of [900, 990, 1000, 3000]) {
        const out = run([...STEP, call, result(nested(levels))]);
        expect(out.filter((e) => e.type === "error")).toEqual([]);
        const stored = foldBatch(out).result;
        const again = foldBatch([{ type: "messages.snapshot", seq: 0, messages: stored.messages, turns: stored.turns } as AgEvent]).result;
        expect(JSON.stringify(again.messages)).toBe(JSON.stringify(stored.messages));
        expect(stored.messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result")).toHaveLength(1);
      }
    });
    it("of a tool that yields, each result by its own kind, and a client's reader keeps nothing of the earlier one", () => {
      const parts = [call, result({ percent: 50 }, { preliminary: true }), result("ready")];
      expect(dones(parts).map((d) => d.content)).toEqual([[{ type: "data", name: "t", data: { percent: 50 } }], [{ type: "text", text: "ready" }]]);
      const reader = new Reducer();
      for (const e of run([...STEP, ...parts])) reader.push(e);
      expect(reader.needsResync).toBe(false);
      const block = reader.result().messages.flatMap((m) => m.content).find((b) => b.type === "tool-result");
      expect(block).toMatchObject({ content: [{ type: "text", text: "ready" }] });
      expect(block).not.toHaveProperty("structuredContent");
    });
  });
  it.each(["call_0", ""])("a call id that a later reply uses again (%j): both results stay, each in the turn that delivered it", (id) => {
    const r = new Reducer();
    const invoke = (invokeId: string, parts: unknown[]) => {
      const n = createVercelNormalizer({ invokeId });
      for (const p of [{ type: "start" }, ...parts, { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE }]) for (const e of n.push(p)) r.push(e);
      for (const e of n.flush()) r.push(e);
    };
    const call = { type: "tool-call", toolCallId: id, toolName: "echo", input: {} };
    for (const [i, output] of ["first", "second"].entries()) {
      invoke(`ask${i}`, [{ type: "start-step", request: {}, warnings: [] }, call]);
      invoke(`answer${i}`, [{ type: "tool-result", toolCallId: id, toolName: "echo", input: {}, output }]);
    }
    expect(r.needsResync).toBe(false);
    const { messages, turns } = r.result();
    expect(messages.filter((m) => m.role === "tool").map((m) => [m.turnId, (m.content[0] as { content?: { text?: string }[] }).content?.[0]?.text])).toEqual([["turn_answer0_1", "first"], ["turn_answer1_1", "second"]]);
    expect(turns.map((t) => t.outcome?.type)).toEqual(["paused", "success", "paused", "success"]);
  });

  it("a prior-call tool-error names its own <turnId>:<id>:result message too; a call opened in this invoke gets no messageId", () => {
    const out = run([
      { type: "start" },
      { type: "tool-error", toolCallId: "old3", toolName: "echo", input: {}, error: "boom" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "tool-call", toolCallId: "new1", toolName: "echo", input: {} },
      { type: "tool-result", toolCallId: "new1", toolName: "echo", input: {}, output: { ok: 1 } },
      { type: "finish-step", finishReason: "tool-calls", rawFinishReason: "tool-calls", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "tool-calls", rawFinishReason: "tool-calls", totalUsage: USAGE },
    ]);
    expectAllParse(out);
    const done = (id: string) => out.find((e) => e.type === "tool.done" && (e as { toolCallId?: string }).toolCallId === id) as Record<string, unknown>;
    expect(done("old3")).toMatchObject({ messageId: "turn_vercel_1:old3:result", outcome: "error", isError: true });
    expect("messageId" in done("new1")).toBe(false);
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
  });
});

describe("StreamProviderError carry — arm B: error then EOF (flush self-seal)", () => {
  it("both the advisory and the self-sealed turn.error carry code + retriable", () => {
    const out = run([{ type: "start" }, { type: "error", error: RATE_LIMIT() }]);
    expect(out.slice(1)).toStrictEqual([
      {
        type: "error",
        seq: 1,
        message: "Rate limit reached for gpt-4o-mini",
        code: "rate_limit_exceeded",
        retriable: true,
        turnId: "turn_vercel_1",
      },
      {
        type: "turn.error",
        seq: 2,
        turnId: "turn_vercel_1",
        message: "Rate limit reached for gpt-4o-mini",
        code: "rate_limit_exceeded",
        retriable: true,
      },
    ]);
    expectAllParse(out);
  });

  it("a plain object exposing code/type (pre-7.0.80 raw frame, unwrapped) carries code and its message", () => {
    const out = run([{ type: "start" }, { type: "error", error: OPENAI_ERROR_FRAME }]);
    const terminal = out.find((e) => e.type === "turn.error");
    expect(terminal).toStrictEqual({
      type: "turn.error",
      seq: 2,
      turnId: "turn_vercel_1",
      message: OPENAI_ERROR_FRAME.message,
      code: "rate_limit_exceeded",
    });
    expectAllParse(out);
  });
});

describe("StreamProviderError carry — negative controls (absent fields ⇒ byte-identical output)", () => {
  const ARM_B_STRING = [{ type: "start" }, { type: "error", error: "connect ECONNREFUSED" }];

  it("plain string payload (arm B): error + turn.error carry message ONLY — no code/retriable keys", () => {
    const out = run(ARM_B_STRING);
    expect(out.slice(1)).toStrictEqual([
      { type: "error", seq: 1, message: "connect ECONNREFUSED", turnId: "turn_vercel_1" },
      { type: "turn.error", seq: 2, turnId: "turn_vercel_1", message: "connect ECONNREFUSED" },
    ]);
    expectAllParse(out);
  });

  it("plain Error payload (arm A + A2): message = .message, no code/retriable keys", () => {
    const out = run([
      ...STEP,
      { type: "error", error: new Error("boom") },
      { type: "finish-step", finishReason: "error", usage: {}, response: RESPONSE_S1 },
      { type: "finish", finishReason: "error", totalUsage: {} },
    ]);
    const err = out.find((e) => e.type === "error");
    expect(err).toStrictEqual({ type: "error", seq: 3, message: "boom", turnId: "turn_vercel_1" });
    const terminal = out.find((e) => e.type === "turn.error");
    expect(terminal).toStrictEqual({
      type: "turn.error",
      seq: 7,
      turnId: "turn_vercel_1",
      message: "boom",
    });
    expectAllParse(out);
  });

  it("plain object WITHOUT code/type/isRetryable or a message: the fixed text, no code/retriable keys", () => {
    const out = run([{ type: "start" }, { type: "error", error: { foo: "bar" } }]);
    expect(out.slice(1)).toStrictEqual([
      { type: "error", seq: 1, message: "Unknown error", turnId: "turn_vercel_1" },
      { type: "turn.error", seq: 2, turnId: "turn_vercel_1", message: "Unknown error" },
    ]);
    expectAllParse(out);
  });

  it("non-string/number code and non-boolean isRetryable are ignored (guarded, never coerced)", () => {
    const out = run([
      { type: "start" },
      { type: "error", error: { code: { nested: true }, type: 7, isRetryable: "yes" } },
    ]);
    const err = out.find((e) => e.type === "error")!;
    expect("code" in err).toBe(false);
    expect("retriable" in err).toBe(false);
    expectAllParse(out);
  });

  it("arm C host sentinel is message-only and unchanged", () => {
    const out = run([{ type: "start" }, { type: VERCEL_HOST_ERROR, message: "Error: socket reset" }]);
    expect(out.slice(1)).toStrictEqual([
      { type: "error", seq: 1, message: "Error: socket reset", turnId: "turn_vercel_1" },
      { type: "turn.error", seq: 2, turnId: "turn_vercel_1", message: "Error: socket reset" },
    ]);
    expectAllParse(out);
  });

  describe("the usage of a run whose error the app reports", () => {
    const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5, inputTokenDetails: { cacheReadTokens: 1 } };
    const own = { inputTokens: 10, outputTokens: 1, totalTokens: 11 };
    const step = (u: object | undefined = usage) => [{ type: "start-step", request: {}, warnings: [] }, { type: "finish-step", finishReason: "tool-calls", usage: u, response: {} }];
    const failed = (u?: unknown) => ({ type: VERCEL_HOST_ERROR, message: "It failed.", ...(u !== undefined ? { usage: u } : {}) });
    const ends = (parts: object[], options?: Parameters<typeof createVercelNormalizer>[0]) => {
      const n = createVercelNormalizer(options);
      const out = [...parts.flatMap((p) => n.push(p as never)), ...n.flush()];
      expectAllParse(out);
      return out.filter((e) => e.type === "turn.error" || e.type === "turn.done").map((e) => (e as { usage?: unknown }).usage);
    };
    const start = { type: "start" };
    const own13 = { inputTokens: 13, outputTokens: 3, totalTokens: 16 };

    it("is the sum of the steps that finished and of what the app reports", () => {
      expect(ends([start, failed(own)])).toEqual([own]);
      expect(ends([start, ...step(), failed()])).toEqual([{ inputTokens: 3, outputTokens: 2, totalTokens: 5, cacheReadTokens: 1 }]);
      expect(ends([start, ...step(), ...step(), failed(own)])).toEqual([{ inputTokens: 16, outputTokens: 5, totalTokens: 21, cacheReadTokens: 2 }]);
    });
    it("is left out if a step broke off and the app reports nothing: the sum of the others would look whole", () => {
      const open = [step()[0]!, { type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "a" }];
      expect(ends([start, ...step(), ...open, failed()])).toEqual([undefined]);
      expect(ends([start, ...step(), step()[0]!, failed()])).toEqual([undefined]); // before its first word, too
      expect(ends([start, ...step(), ...open, ...step(), failed()])).toEqual([undefined]);
      expect(ends([start, step()[0]!, open[1]!, { type: "reset-step" }, step()[1]!, failed()])).toEqual([undefined]); // the SDK began it again
      expect(ends([start, ...step(), ...open, failed(own)])).toEqual([own13]);
      // The same for each count that the report lacks.
      expect(ends([start, ...step(), ...open, failed({ inputTokens: 5 })])).toEqual([{ inputTokens: 8 }]);
      expect(ends([start, ...step(), ...open, failed({ costUsd: 1 })])).toEqual([undefined]);
      expect(ends([start, ...open, failed({ costUsd: 1 })])).toEqual([{ costUsd: 1 }]);
    });
    it("counts each step once, though the SDK's total has it, too", () => {
      const total = { inputTokens: 6, outputTokens: 4, totalTokens: 10 };
      const finish = { type: "finish", finishReason: "stop", totalUsage: total };
      expect(ends([start, ...step(), ...step(), finish, failed()], { hostCompletion: true })).toEqual([total]);
      expect(ends([start, ...step(), ...step(), finish, failed(own)], { hostCompletion: true })).toEqual([{ inputTokens: 16, outputTokens: 5, totalTokens: 21 }]);
    });
    it("a turn that has ended gives nothing to the next one, and a second error changes nothing", () => {
      const finish = { type: "finish", finishReason: "stop", totalUsage: own };
      expect(ends([start, ...step(), finish, failed(own)])).toEqual([own, own]); // after a good end the error has a turn of its own
      expect(ends([start, ...step(), failed(own), failed(own)])).toHaveLength(1);
    });
    it("a count that a step lacks is left out, and a total that the app doesn't report", () => {
      expect(ends([start, ...step(), ...step({ inputTokens: 1, outputTokens: 1 }), failed()])).toEqual([{ inputTokens: 4, outputTokens: 3 }]);
      expect(ends([start, ...step(), failed({ outputTokens: 4 })])).toEqual([{ inputTokens: 3, outputTokens: 6, cacheReadTokens: 1 }]);
    });
    it("a count below zero is none", () => {
      expect(ends([start, ...step(), failed({ inputTokens: -5, outputTokens: 1 })])).toEqual([{ inputTokens: 3, outputTokens: 3, cacheReadTokens: 1 }]);
      expect(ends([start, failed({ inputTokens: -5 })])).toEqual([undefined]);
    });
    it("a stream that ends right after its error has the sum of its steps, unless one broke off", () => {
      const error = { type: "error", error: new Error("no answer") };
      expect(ends([start, ...step(), error])).toEqual([{ inputTokens: 3, outputTokens: 2, totalTokens: 5, cacheReadTokens: 1 }]);
      expect(ends([start, ...step(), step()[0]!, error])).toEqual([undefined]);
      expect(ends([start, error])).toEqual([undefined]);
    });
    it("reads the SDK's own form as well, and nothing out of a value that is no usage", () => {
      expect(ends([start, failed(usage)])).toEqual([{ inputTokens: 3, outputTokens: 2, totalTokens: 5, cacheReadTokens: 1 }]);
      for (const none of [null, 7, "x", [], {}, { inputTokens: "3" }]) expect(ends([start, failed(none)])).toEqual([undefined]);
    });
  });

  describe("the usage of a run that ended well", () => {
    const U = (i?: number, o?: number) => ({ inputTokens: i, outputTokens: o, totalTokens: i === undefined && o === undefined ? undefined : (i ?? 0) + (o ?? 0), inputTokenDetails: {}, outputTokenDetails: {} });
    const none = U();
    const total = { inputTokens: 8, outputTokens: 10, totalTokens: 18 };
    const step = (u: object) => [{ type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "a" }, { type: "text-end", id: "1" }, { type: "finish-step", finishReason: "stop", usage: u, response: {} }];
    const finish = (totalUsage: object = total, finishReason = "stop") => ({ type: "finish", finishReason, totalUsage });
    const sees = (parts: object[], options?: Parameters<typeof createVercelNormalizer>[0]) => {
      const n = createVercelNormalizer(options);
      const out = [{ type: "start" }, ...parts].flatMap((p) => n.push(p as never)).concat(n.flush());
      expectAllParse(out);
      const reader = new Reducer();
      for (const e of out) reader.push(e);
      expect(reader.needsResync).toBe(false);
      const ofEvent = (type: string) => out.filter((e) => e.type === type) as { usage?: unknown; outcome?: { type: string } }[];
      const [end, ...more] = [...ofEvent("turn.done"), ...ofEvent("turn.error")];
      expect(more).toEqual([]);
      return { end: end?.outcome?.type ?? "error", total: end?.usage, hasMember: "usage" in (end ?? {}), replies: ofEvent("message.end").map((e) => e.usage) };
    };
    const a = { inputTokens: 3, outputTokens: 4, totalTokens: 7 };
    const b = { inputTokens: 5, outputTokens: 6, totalTokens: 11 };

    it.each([
      ["first", [none, U(3, 4), U(5, 6)], [undefined, a, b]],
      ["in the middle", [U(3, 4), none, U(5, 6)], [a, undefined, b]],
      ["last", [U(3, 4), U(5, 6), none], [a, b, undefined]],
    ])("has no total if a step reported nothing: %s. The others keep their counts", (_where, steps, replies) => {
      const parts = [...steps.flatMap(step), finish()];
      for (const options of [{}, { hostCompletion: true }]) expect(sees(parts, options)).toEqual({ end: "success", total: undefined, hasMember: false, replies });
    });
    it("has none either if the only step, or every step, reported nothing", () => {
      expect(sees([...step(none), finish(none)])).toEqual({ end: "success", total: undefined, hasMember: false, replies: [undefined] });
      expect(sees([...step(none), ...step(none), finish(none)])).toEqual({ end: "success", total: undefined, hasMember: false, replies: [undefined, undefined] });
    });
    it("is the SDK's own total if each step reported something: a part of the counts, or zeros", () => {
      expect(sees([...step(U(3, 4)), ...step(U(5, 6)), finish()])).toMatchObject({ end: "success", total });
      expect(sees([...step(U(3, 4)), ...step(U(5)), finish()])).toMatchObject({ end: "success", total });
      expect(sees([...step(U(3, 4)), ...step(U(0, 0)), finish()])).toMatchObject({ end: "success", total, replies: [a, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }] });
    });
    it("stays at every other end: an error, and a wait for the user", () => {
      const steps = [...step(U(3, 4)), ...step(none)];
      expect(sees([...steps, { type: "error", error: new Error("no answer") }, finish(total, "error")])).toMatchObject({ end: "error", total });
      expect(sees([...steps, finish(), { type: VERCEL_HOST_ERROR, message: "It failed." }], { hostCompletion: true })).toMatchObject({ end: "error", total });
      const call = { type: "tool-call", toolCallId: "c", toolName: "t", input: {} };
      expect(sees([...steps, step(none)[0]!, call, { type: "tool-approval-request", approvalId: "q", toolCall: call }, step(none)[4]!, finish()])).toMatchObject({ end: "paused", total });
    });
    it("a turn after it has its own total", () => {
      const n = createVercelNormalizer();
      const out = [{ type: "start" }, ...step(none), finish(), { type: "start" }, ...step(U(3, 4)), finish(U(3, 4))].flatMap((p) => n.push(p as never));
      expect(out.filter((e) => e.type === "turn.done").map((e) => (e as { usage?: unknown }).usage)).toEqual([undefined, a]);
    });
  });

  it("known forms of keys don't go out with the reply's id, its model or why the run stopped, and other values stay as they came", () => {
    const key = `sk-proj-${"a1B2".repeat(12)}`;
    const sent = (text: string) => run([{ type: "start" }, { type: "start-step", warnings: [] }, { type: "finish-step", finishReason: "stop", usage: {}, response: { id: text, modelId: text } }, { type: "finish", finishReason: "stop", totalUsage: {}, stoppedBy: text }]);
    for (const text of [key, `the key ${key} is`]) {
      expect(JSON.stringify(sent(text))).not.toContain(key);
      expect(sent(text).find((e) => e.type === "message.metadata")).not.toHaveProperty("metadata.responseId"); // a masked id leads nowhere
    }
    for (const text of ["resp_0a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7", "chatcmpl-Bx9Yz3Kq7Lm2", "msg_01XFDUDYJgAACzvnptvVoYEL", "accounts/a/models/m-1", "anthropic/claude-x:beta", "ft:gpt-4.1-mini:org::AbCd1234", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.x-v1:0"])
      expect(sent(text).find((e) => e.type === "message.metadata")).toMatchObject({ metadata: { responseId: text, model: text } });
  });

  describe("a request for approval that comes again in a later turn of one normalizer", () => {
    const turnOf = (toolCallId: string, input: unknown = {}, toolName = "t") => {
      const call = { type: "tool-call", toolCallId, toolName, input };
      return [{ type: "start" }, { type: "start-step", warnings: [] }, call, { type: "tool-approval-request", approvalId: "a1", toolCall: call }, { type: "finish-step", finishReason: "tool-calls", usage: {}, response: {} }, { type: "finish", finishReason: "tool-calls", totalUsage: {} }];
    };
    const two = (first: string, second: string, ...inputs: unknown[]) => {
      const out = run([...turnOf(first, inputs[0]), ...turnOf(second, inputs[1])]);
      expectAllParse(out);
      return { asks: out.filter((e) => e.type === "hitl.ask").length, ends: out.filter((e) => e.type === "turn.done").map((e) => { const { asks, openCalls } = (e as unknown as { outcome: { asks: { askId: string; toolCallId: string }[]; openCalls?: { toolCallId: string }[] } }).outcome; return [asks.map((x) => `${x.askId} for ${x.toolCallId}`), openCalls?.map((x) => x.toolCallId)]; }) };
    };
    it("is asked once, and both turns wait for it", () => {
      expect(two("c1", "c1")).toEqual({ asks: 1, ends: [[["a1 for c1"], undefined], [["a1 for c1"], undefined]] });
    });
    const ONCE = { asks: 1, ends: [[["a1 for c1"], undefined], [["a1 for c1"], undefined]] };
    const OTHER = { asks: 1, ends: [[["a1 for c1"], undefined], [[], ["c1"]]] };
    it("with other arguments is another request: nobody says yes to 5 and gets 5000", () => {
      expect(two("c1", "c1", { amount: 5 }, { amount: 5000 })).toEqual(OTHER);
      expect(two("c1", "c1", { to: ["a", { n: 1 }] }, { to: ["a", { n: 2 }] })).toEqual(OTHER);
      expect(two("c1", "c1", { a: 1 }, { a: "1" })).toEqual(OTHER);
      expect(two("c1", "c1", [1, 2], [2, 1])).toEqual(OTHER);
      expect(two("c1", "c1", { a: 1 }, { a: 1, b: 2 })).toEqual(OTHER);
    });
    it("with the members in another order is the same", () => {
      expect(two("c1", "c1", { a: 1, b: { c: [1], d: null } }, { b: { d: null, c: [1] }, a: 1 })).toEqual(ONCE);
    });
    it("that is too large to keep, or that can't be written as JSON, counts as another one", () => {
      const loop: { [k: string]: unknown } = {};
      loop["loop"] = loop;
      for (const input of [{ text: "x".repeat(REQUEST_CHARS) }, { n: Number.NaN }, { n: 1n }, { at: new Date(0) }, loop]) expect(two("c1", "c1", input, input)).toEqual(OTHER);
      expect(two("c1", "c1", { text: "x".repeat(REQUEST_CHARS - 100) }, { text: "x".repeat(REQUEST_CHARS - 100) })).toEqual(ONCE);
    });
    it("for another call is no question of its own, and its turn is no success: the call stays open", () => {
      expect(two("c1", "c2")).toEqual({ asks: 1, ends: [[["a1 for c1"], undefined], [[], ["c2"]]] });
    });
  });

  it("an id or a model's name that comes again is read the same way, whatever came between", () => {
    const key = `sk-proj-${"a1B2".repeat(12)}`;
    const sent = (id: string) => {
      const out = run([{ type: "start" }, { type: "start-step", warnings: [] }, { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, providerMetadata: { openai: { itemId: id }, azure: { itemId: "fc_2" } } }, { type: "finish-step", finishReason: "stop", usage: {}, response: { id, modelId: id } }]);
      return [out.find((e) => e.type === "tool.args.assembled"), out.find((e) => e.type === "message.metadata")].map((e) => { const { providerMetadata, metadata } = e as unknown as { providerMetadata?: object; metadata?: object }; return providerMetadata ?? metadata; });
    };
    const good = [{ openai: { itemId: "fc_1" }, azure: { itemId: "fc_2" } }, { responseId: "fc_1", model: "fc_1" }];
    const bad = [{ azure: { itemId: "fc_2" } }, { model: "[removed]" }];
    expect([sent("fc_1"), sent(key), sent(key), sent("fc_1"), sent("fc_1"), sent(key)]).toEqual([good, bad, bad, good, good, bad]);
    expect(sent("a [removed] b")[0]).toEqual({ azure: { itemId: "fc_2" } });
  });

  it("finish{error} with no prior error part keeps the 'provider error' fallback, message-only", () => {
    const out = run([...STEP, { type: "finish", finishReason: "error", totalUsage: {} }]);
    const terminal = out.find((e) => e.type === "turn.error");
    expect(terminal).toStrictEqual({
      type: "turn.error",
      seq: 5,
      turnId: "turn_vercel_1",
      message: "provider error",
    });
    expectAllParse(out);
  });
});

describe("abort (captured abort-midstream — text stream left open by the wire)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "abort", reason: "AbortError: This operation was aborted" },
  ];

  it("seals the open text stream and message BEFORE turn.abort (R5 ordering)", () => {
    const out = run(parts);
    const t = types(out);
    expect(t).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "text.start",
      "text.end",
      "message.end",
      "step.done",
      "turn.abort",
    ]);
    const abort = out.find((e) => e.type === "turn.abort") as { reason?: string };
    expect(abort.reason).toBe("cancelled");
    expectAllParse(out);
  });

  const ends = (out: AgEvent[]) => out.filter((e) => /^turn\.(start|done|error|abort)$/.test(e.type)).map((e) => [e.type, (e as { reason?: string }).reason]);
  const withReason = (reason: unknown) => ends(run([...parts.slice(0, 3), { type: "abort", reason }]));
  it("a plain stop is `cancelled`, in the words of ai 7 and of ai 6; an app's own reason and a time limit stay", () => {
    const controller = new AbortController();
    controller.abort();
    const { message } = controller.signal.reason as Error;
    for (const words of [message, `AbortError: ${message}`]) expect(withReason(words)).toEqual([["turn.start", undefined], ["turn.abort", "cancelled"]]);
    for (const own of ["Stop", "Error: mine", `${message} by Ann`, "AbortError: Ann stopped it", "TimeoutError: The operation was aborted due to timeout"]) expect(withReason(own)[1]).toEqual(["turn.abort", own]);
  });
  it("what still comes of a run that the app reported as stopped opens no second turn; the next run is there", () => {
    const n = createVercelNormalizer();
    const push = (...ps: object[]) => ps.flatMap((p) => n.push(p as never));
    const cut = push(...parts.slice(0, 3), { type: "__host_cancelled__" });
    expect(ends(cut)).toEqual([["turn.start", undefined], ["turn.abort", "cancelled"]]);
    expect(push({ type: "text-delta", id: "t1", text: "late" }, { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }, { type: "abort", reason: "Stop" })).toEqual([]);
    // A tool can have run on after the stop. Its result has no turn, but it isn't lost without a sign, nor is what isn't known.
    const call = { toolCallId: "c", toolName: "t", input: {} };
    const late = push({ type: "tool-call", ...call }, { type: "tool-result", ...call, output: { paid: "in secret" } }, { type: "tool-error", ...call, error: new Error("in secret") }, { type: "error", error: new Error("in secret") }, { type: "of-a-new-kind", a: "in secret" });
    expect(late.map(({ type, seq: _seq, ...notice }) => [type, notice])).toMatchObject(["tool-call", "tool-result", "tool-error", "error", "of-a-new-kind"].map((name) => ["ext.vercel.unparsed", { unit: "event", reason: "unplaced", name }]));
    expect(JSON.stringify(late)).not.toContain("in secret");
    const next = push({ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", text: "new" }, { type: "text-end", id: "t1" }, { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "stop", totalUsage: USAGE });
    expect(ends(next)).toEqual([["turn.start", undefined], ["turn.done", undefined]]);
    const out = [...cut, ...late, ...next, ...n.flush()];
    expectAllParse(out);
    const reader = new Reducer();
    for (const e of out) reader.push(e);
    expect(reader.needsResync).toBe(false);
    expect(JSON.stringify(reader.result())).toContain("new");
  });
});

describe("finish mapping (captured finish-content-filter)", () => {
  // The only native reason the mapping sends to "safety_blocked" (with Anthropic's own word `refusal` it goes to "refusal"), fed in the recorded
  // fullStream order: the turn closes once, with the mapped finish reason, whatever the outcome.
  it("content-filter closes the turn with exactly one turn.done carrying safety_blocked; every event passes producer-strict AgEvent parse; reduce() needs no resync and the turn record's finishReason is safety_blocked", () => {
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", text: "redac" },
      { type: "text-end", id: "t1" },
      { type: "finish-step", finishReason: "content-filter", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "content-filter", totalUsage: USAGE },
    ]);
    const start = out.find((e) => e.type === "turn.start") as { turnId: string };
    const dones = out.filter((e) => e.type === "turn.done" && (e as { turnId?: string }).turnId === start.turnId) as Array<{ finishReason: string }>;
    expect(dones).toHaveLength(1);
    expect(dones[0]!.finishReason).toBe("safety_blocked");
    expect(out.filter((e) => e.type === "turn.done")).toHaveLength(1);
    for (const ev of out) expect(AgEvent.safeParse(ev).success).toBe(true);
    const { result, needsResync } = foldBatch(out);
    expect(needsResync).toBe(false);
    const turn = result.turns.find((t) => t.turnId === start.turnId);
    expect(turn?.finishReason).toBe("safety_blocked");
  });

  // @ai-sdk/openai >= 4.0.110 (Responses API): `response.refusal.delta` chunks stream as
  // text-delta parts of the output item, and the finish maps to content-filter with no
  // rawFinishReason (openai dist index.js :3923-3928, :8538-8549 at 4.0.111). Before
  // 4.0.110 those chunks were not handled: no text reached fullStream and the finish was
  // "stop". This leg feeds the new shape and pins what the facet makes of it.
  it("a Responses refusal streamed as text with finish content-filter and no rawFinishReason closes safety_blocked with no finishReasonRaw, and the refusal text folds as the assistant message", () => {
    const refusal = "I can't help with that.";
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "msg_r1" },
      { type: "text-delta", id: "msg_r1", text: "I can't " },
      { type: "text-delta", id: "msg_r1", text: "help with that." },
      { type: "text-end", id: "msg_r1" },
      { type: "finish-step", finishReason: "content-filter", rawFinishReason: undefined, usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "content-filter", rawFinishReason: undefined, totalUsage: USAGE },
    ]);
    const dones = out.filter((e) => e.type === "turn.done") as Array<{ finishReason: string; finishReasonRaw?: string }>;
    expect(dones).toHaveLength(1);
    expect(dones[0]!.finishReason).toBe("safety_blocked");
    expect(dones[0]!.finishReasonRaw).toBeUndefined();
    for (const ev of out) expect(AgEvent.safeParse(ev).success).toBe(true);
    const { result, needsResync } = foldBatch(out);
    expect(needsResync).toBe(false);
    const texts = result.messages.flatMap((m) => m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text));
    expect(texts).toEqual([refusal]);
    expect(result.turns.map((t) => t.finishReason)).toEqual(["safety_blocked"]);
  });
});

describe("forward-compat + Tenet 6 (scaffold contract, kept)", () => {
  it("a part that this version does not know, or cannot read, is told by its name; its content only with carryOriginal", () => {
    const parts = [
      { type: "start" },
      { type: "custom", data: { x: 1 } },
      { type: "reasoning-file", file: "blob" },
      { type: "new-kind", secret: "S" },
      { type: "tool-approval-response", approvalId: "a1" },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ];
    const notices = (events: AgEvent[]) => events.filter((e) => e.type === "ext.vercel.unparsed").map(({ seq: _seq, ...e }) => e);
    const [out, whole] = [run(parts), parts.reduce<{ n: ReturnType<typeof createVercelNormalizer>; events: AgEvent[] }>((r, p) => ({ n: r.n, events: [...r.events, ...r.n.push(p)] }), { n: createVercelNormalizer({ carryOriginal: true }), events: [] }).events];
    const base = { type: "ext.vercel.unparsed", unit: "event" };
    const told = [{ ...base, reason: "malformed" }, { ...base, reason: "malformed", name: "reasoning-file" }, { ...base, reason: "unknown", name: "new-kind" }];
    expect(notices(out)).toEqual(told);
    expect(notices(whole)).toEqual(told.map((one, i) => ({ ...one, native: parts[i + 1] })));
    expect(out.filter((e) => e.type === "ext.vercel.frame")).toMatchObject([{ kind: "tool-approval-response" }]);
    expectAllParse(out);
    expectAllParse(whole);
  });

  it("what is no part at all is a notice without a name", () => {
    const n = createVercelNormalizer();
    const out = n.push(42);
    expect(out).toHaveLength(1);
    expect((out[0] as { type: string }).type).toBe("ext.vercel.unparsed");
    expect(out[0]).toMatchObject({ unit: "event", reason: "malformed" });
    expect(createVercelNormalizer({ carryOriginal: true }).push(42)[0]).toMatchObject({ native: 42 });
  });

  it("push() never throws on hostile inputs; malformed known arms are told by their name", () => {
    const n = createVercelNormalizer();
    for (const hostile of [null, undefined, [], "text", { noType: true }, { type: 7 }]) {
      expect(() => n.push(hostile)).not.toThrow();
    }
    const out = n.push({ type: "text-delta", id: 7, text: null }); // malformed payload
    expect(out[0]).toMatchObject({ type: "ext.vercel.unparsed", reason: "malformed", name: "text-delta" });
  });

  it("flush() with zero pushes emits nothing", () => {
    expect(createVercelNormalizer().flush()).toHaveLength(0);
  });

  it("a truncated healthy stream (no error, no finish) closes message and lets the engine abort the turn", () => {
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", text: "cut of" },
    ]);
    const t = types(out);
    expect(t).toContain("message.end");
    expect(t).toContain("turn.abort");
    expect(t.indexOf("message.end")).toBeLessThan(t.indexOf("turn.abort"));
    expectAllParse(out);
  });
});

describe("draft.4 phase: an OpenAI commentary text part opens as phase 'interim'", () => {
  const COMMENTARY = { openai: { itemId: "msg_c", phase: "commentary" } };
  const FINAL = { openai: { itemId: "msg_f", phase: "final_answer" } };
  const stream = (bag?: object) => [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1", ...(bag ? { providerMetadata: bag } : {}) },
    { type: "text-delta", id: "t1", text: "Checking." },
    { type: "text-end", id: "t1", ...(bag ? { providerMetadata: bag } : {}) },
    { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "stop", totalUsage: USAGE },
  ];

  it("commentary → text.start{phase:'interim'}, providerMetadata kept verbatim; the block folds 'interim'", () => {
    const out = run(stream(COMMENTARY));
    const start = out.find((e) => e.type === "text.start") as { phase?: string; providerMetadata?: unknown };
    expect(start.phase).toBe("interim");
    expect(start.providerMetadata).toEqual(COMMENTARY);
    const end = out.find((e) => e.type === "text.end") as object;
    expect("phase" in end).toBe(false); // the start value stands
    expectAllParse(out);
    const text = reduce(out).messages[0]!.content.find((b) => b.type === "text") as { phase?: string };
    expect(text.phase).toBe("interim");
  });

  it("final_answer, an unknown phase, or no bag → no phase key at all", () => {
    for (const bag of [FINAL, { openai: { phase: "x-future" } }, undefined]) {
      const out = run(stream(bag));
      for (const e of out.filter((x) => x.type === "text.start" || x.type === "text.end")) expect("phase" in e).toBe(false);
    }
  });
});

describe("invoke-scoped ids: turn and message ids unique across the invokes of one fold", () => {
  // The fullStream has no id before finish-step, so each normalizer draws a
  // random id stem unless the host passes `invokeId` (a per-normalizer counter
  // restarting at 1 collided across invokes).
  const PARTS = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "hi" },
    { type: "text-end", id: "t1" },
    { type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE },
  ];
  function drive(options?: { invokeId?: string }): AgEvent[] {
    const n = createVercelNormalizer(options);
    const out: AgEvent[] = [];
    for (const p of PARTS) out.push(...n.push(p));
    out.push(...n.flush());
    return out;
  }
  const turnIds = (evs: AgEvent[]) =>
    evs.filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId);
  const messageIds = (evs: AgEvent[]) =>
    evs.filter((e) => e.type === "message.start").map((e) => (e as { id: string }).id);

  it("two default normalizers mint disjoint turn and message ids from a fresh random stem", () => {
    const a = drive();
    const b = drive();
    expect(turnIds(a)).toHaveLength(1);
    expect(turnIds(a)[0]).toMatch(/^turn_vercel_[0-9a-f]{16}_1$/);
    expect(messageIds(a)).toEqual([`msg_${turnIds(a)[0]}_s1`]);
    expect(turnIds(b)).not.toEqual(turnIds(a));
    expect(messageIds(b)).not.toEqual(messageIds(a));
    expectAllParse([...a, ...b]);
  });

  it("the same native with the same invokeId produces identical output", () => {
    expect(drive({ invokeId: "inv-7" })).toEqual(drive({ invokeId: "inv-7" }));
    expect(turnIds(drive({ invokeId: "inv-7" }))).toEqual(["turn_inv-7_1"]);
    // replay.ts pins "vercel", which reproduces the committed goldens' ids.
    expect(turnIds(drive({ invokeId: "vercel" }))).toEqual(["turn_vercel_1"]);
  });

  it("two default invokes fold into one Reducer as two turns and two messages, no park", () => {
    const a = drive();
    const b = drive();
    const r = new Reducer();
    for (const ev of [...a, ...b]) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns.map((t) => t.turnId)).toEqual([...turnIds(a), ...turnIds(b)]);
    expect(res.messages.map((m) => m.id)).toEqual([...messageIds(a), ...messageIds(b)]);
  });
});

describe("turn.done.finishReasonRaw for an unmapped native finish reason (draft.4, SPEC §8.0, §10 item 23)", () => {
  const stream = (finish: Record<string, unknown>) => [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "hi" },
    { type: "text-end", id: "t1" },
    { type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", totalUsage: USAGE, ...finish },
  ];
  const done = (evs: AgEvent[]) =>
    evs.find((e) => e.type === "turn.done") as { finishReason: string; finishReasonRaw?: string } | undefined;

  it("item 23: rawFinishReason 'zz' behind a unified 'other' → finishReason other + finishReasonRaw 'zz'; every event parses", () => {
    const out = run(stream({ finishReason: "other", rawFinishReason: "zz" }));
    expect(done(out)).toMatchObject({ finishReason: "other", finishReasonRaw: "zz" });
    expectAllParse(out);
  });

  it("carries the native value byte for byte (unicode, punctuation, quotes)", () => {
    const raw = 'ZZ-未来.☃ "q" \\ end';
    const out = run(stream({ finishReason: "other", rawFinishReason: raw }));
    expect(done(out)?.finishReasonRaw).toBe(raw);
    expectAllParse(out);
  });

  it("an unrecognized unified finishReason (a future ai value) maps to unknown and carries rawFinishReason, else the unified value", () => {
    const withRaw = run(stream({ finishReason: "zz-future", rawFinishReason: "provider_zz" }));
    expect(done(withRaw)).toMatchObject({ finishReason: "unknown", finishReasonRaw: "provider_zz" });
    const bare = run(stream({ finishReason: "zz-future" }));
    expect(done(bare)).toMatchObject({ finishReason: "unknown", finishReasonRaw: "zz-future" });
    expectAllParse([...withRaw, ...bare]);
  });

  it("a mapped reason sets no finishReasonRaw, whatever the provider's raw value", () => {
    for (const [unified, raw, mapped] of [
      ["stop", "end_turn", "stop"],
      ["length", "max_tokens", "token_limit"],
      ["content-filter", "SAFETY", "safety_blocked"],
      ["tool-calls", "tool_use", "tool_call"],
      ["content-filter", "refusal", "refusal"],
      ["stop", "pause_turn", "pause_turn"],
    ] as const) {
      const d = done(run(stream({ finishReason: unified, rawFinishReason: raw })));
      expect(d?.finishReason).toBe(mapped);
      expect(d !== undefined && "finishReasonRaw" in d).toBe(false);
    }
  });

  it("a bare unified 'other' with no rawFinishReason carries nothing (it would only repeat the fallback)", () => {
    const d = done(run(stream({ finishReason: "other" })));
    expect(d?.finishReason).toBe("other");
    expect(d !== undefined && "finishReasonRaw" in d).toBe(false);
  });

  it("the turn record folds finishReasonRaw", () => {
    const res = reduce(run(stream({ finishReason: "other", rawFinishReason: "zz" })));
    expect(res.turns[0]).toMatchObject({ finishReason: "other", finishReasonRaw: "zz" });
  });
});

describe("live (not JSON round-tripped) parts: no throw, and no whole-value collapse (core toJsonValueSafe)", () => {
  it("a tool output holding a cycle and a BigInt keeps every JSON-able sibling; only those nodes degrade", () => {
    const output: Record<string, unknown> = { keep: "sibling", n: 10n, when: new Date(0), gone: undefined };
    output["self"] = output;
    const out = run([
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "tool-call", toolCallId: "c1", toolName: "echo", input: { msg: "hi", big: 2n } },
      { type: "tool-result", toolCallId: "c1", toolName: "echo", input: { msg: "hi" }, output },
      { type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE },
    ]);
    const done = out.find((e) => e.type === "tool.done");
    const serialized = JSON.stringify(done);
    // Before: safeJson's String(v) fallback made the whole output "[object Object]".
    expect(serialized).not.toContain("[object Object]");
    expect(serialized).toContain('"keep":"sibling"');
    expect(serialized).toContain('"n":"10"');
    expect(serialized).toContain('"when":"1970-01-01T00:00:00.000Z"');
    expect(serialized).toContain('"self":"[Circular]"');
    expect(serialized).not.toContain('"gone"');
    expect(JSON.stringify(out.find((e) => e.type === "tool.args.assembled"))).toContain('"big":"2"');
    expectAllParse(out);
  });
});

describe("per-native guard: a throw mid-part discards that part's batch, emits one error, parks nothing (core checkpoint/rollback)", () => {
  afterEach(() => vi.restoreAllMocks());
  const U = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const R = { id: "r", timestamp: "1970-01-01T00:00:00.000Z", modelId: "m" };
  const BAD = 8; // the second start-step: emits step.start, then openMessage (the throw lands between them)
  const PARTS = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "hello" },
    { type: "text-end", id: "t1" },
    { type: "tool-call", toolCallId: "c1", toolName: "echo", input: { msg: "hi" } },
    { type: "tool-result", toolCallId: "c1", toolName: "echo", input: { msg: "hi" }, output: "hi" },
    { type: "finish-step", finishReason: "tool-calls", rawFinishReason: "tool_calls", usage: U, response: R },
    { type: "start-step", request: {}, warnings: [], secret: "SECRET_native" },
    { type: "text-start", id: "t2" },
    { type: "text-delta", id: "t2", text: "world" },
    { type: "text-end", id: "t2" },
    { type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: U, response: R },
    { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: U },
  ];
  /** Every StreamAssembler method throws on the `nth` call made after arming. */
  function armThrowOnCall(nth: number): { calls: () => number; disarm: () => void } {
    let calls = 0;
    const methods = Object.getOwnPropertyNames(StreamAssembler.prototype).filter(
      (m) => !["constructor", "drain", "flush", "checkpoint", "rollback"].includes(m),
    );
    const spies = methods.map((m) => {
      const proto = StreamAssembler.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
      const original = proto[m]!;
      return vi.spyOn(proto, m).mockImplementation(function (this: StreamAssembler, ...a: unknown[]) {
        if (++calls === nth) throw new TypeError("SECRET_in_message: normalizer bug");
        return original.apply(this, a);
      });
    });
    return { calls: () => calls, disarm: () => spies.forEach((s) => s.mockRestore()) };
  }
  function expectFoldsClean(out: AgEvent[]): void {
    expectAllParse(out);
    expect(out.map((e) => e.seq), "seq contiguous").toEqual(out.map((_, i) => i));
    const { result, needsResync } = foldBatch(out);
    expect(needsResync, "reduce() parked").toBe(false);
    const starts = out.filter((e) => e.type === "message.start").map((e) => (e as { id: string }).id);
    const ends = out.filter((e) => e.type === "message.end").map((e) => (e as { id: string }).id);
    expect(ends.sort(), "INV-MSG: every opened message closes once").toEqual(starts.sort());
    return void result;
  }

  it("(a) a throw after step.start is emitted: ≡ the stream without that part + one error, +1 renumbered; no park; INV-MSG/INV-BLOCK hold", () => {
    const reference = run(PARTS.filter((_, i) => i !== BAD));
    const at = (() => {
      const n = createVercelNormalizer({ invokeId: "vercel" });
      return PARTS.slice(0, BAD).flatMap((p) => n.push(p)).length;
    })();
    const n = createVercelNormalizer({ invokeId: "vercel" });
    const out: AgEvent[] = [];
    for (const [i, p] of PARTS.entries()) {
      if (i !== BAD) {
        out.push(...n.push(p));
        continue;
      }
      const arm = armThrowOnCall(2);
      expect(() => out.push(...n.push(p))).not.toThrow();
      arm.disarm();
      // Call 1 emitted step.start, call 2 (openMessage) threw, call 3 is the guard's own error emit.
      expect(arm.calls(), "the throw landed after an open").toBe(3);
    }
    out.push(...n.flush());
    expect(out).toEqual([
      ...reference.slice(0, at),
      { type: "error", seq: at, turnId: "turn_vercel_1", message: "normalizer error", code: "TypeError" },
      ...reference.slice(at).map((e) => ({ ...e, seq: e.seq + 1 })),
    ]);
    expect(out.filter((e) => e.type === "step.start")).toHaveLength(reference.filter((e) => e.type === "step.start").length);
    expectFoldsClean(out);
    const texts = reduce(out).messages.flatMap((m) => m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text));
    expect(texts, "INV-BLOCK: each text block once, in order").toEqual(["hello", "world"]);
  });

  it("(b) neither the thrown message nor the native reaches the wire", () => {
    const n = createVercelNormalizer({ invokeId: "vercel" });
    const out: AgEvent[] = [];
    for (const [i, p] of PARTS.entries()) {
      const arm = i === BAD ? armThrowOnCall(2) : undefined;
      out.push(...n.push(p));
      arm?.disarm();
    }
    out.push(...n.flush());
    const wire = JSON.stringify(out);
    expect(wire).toContain('"message":"normalizer error"');
    expect(wire).not.toContain("SECRET_");
    expect(wire).not.toContain("normalizer bug");
  });

  it("(c) a throw while flush() seals a truncated turn: one error, then the assembler's INV-FLUSH closes; no park", () => {
    const n = createVercelNormalizer({ invokeId: "vercel" });
    const out: AgEvent[] = [];
    for (const p of PARTS.slice(0, 4)) out.push(...n.push(p)); // text block t1 left open, no finish
    const arm = armThrowOnCall(1);
    let flushed: AgEvent[] = [];
    expect(() => (flushed = n.flush())).not.toThrow();
    arm.disarm();
    out.push(...flushed);
    expect(flushed[0]).toMatchObject({ type: "error", message: "normalizer error", code: "TypeError" });
    expect(types(flushed).slice(1)).toContain("message.end");
    expect(JSON.stringify(out)).not.toContain("SECRET_");
    expectFoldsClean(out);
  });

  it("(d) a throw after the last turn closed: the error names the closed turn (INV-OWNER's backfill), byte-equal to core withAtomicPush's", () => {
    const n = createVercelNormalizer({ invokeId: "vercel" });
    const out: AgEvent[] = [];
    for (const p of PARTS) out.push(...n.push(p)); // ends with finish → turn.done
    expect(out[out.length - 1]).toMatchObject({ type: "turn.done", turnId: "turn_vercel_1" });
    const arm = armThrowOnCall(1); // the next part's first assembler call throws
    const after = n.push({ type: "start" });
    arm.disarm();
    expect(JSON.stringify(after)).toBe(
      JSON.stringify([{ type: "error", message: "normalizer error", code: "TypeError", turnId: "turn_vercel_1", seq: out.length }]),
    );
    out.push(...after, ...n.flush());
    expectFoldsClean(out);
  });

  it("saveLocal()/restoreLocal() cover every mutable per-invoke local of the factory (a new one cannot silently escape a rollback)", () => {
    // Source reflection: the factory's top-level `let`s and
    // Set/Map locals are the facet's per-invoke state; each must be saved and
    // restored, or a rolled-back part leaves it advanced.
    const src = readFileSync(join(import.meta.dirname, "index.ts"), "utf8");
    const start = src.indexOf("function normalizerOf(");
    const factory = src.slice(start, src.indexOf("\n}\n", start));
    const lets = [...factory.matchAll(/^  let (\w+)/gm)].map((m) => m[1]!);
    const containers = [...factory.matchAll(/^  const (\w+)(?::[^=]+)? = new (?:Set|Map)\b/gm)].map((m) => m[1]!);
    const locals = [...lets, ...containers];
    expect(locals.sort()).toEqual(
      ["aRunHasEnded", "askedIds", "blockIds", "calls", "completed", "deniedReasons", "doneCalls", "hasCutStep", "hasEmptyStep", "hasRun", "held", "isCut", "isStopped", "lastEnd", "lastWasRun", "lateEnd", "moreBlocks", "msgId", "openReasoningIds", "openTextIds", "pendingAsks", "pendingToolIds", "questionCounter", "reasoningSeals", "resets", "said", "startedToolIds", "stashedError", "stepId", "stepIndex", "stepSources", "summaries", "textById", "texts", "toldOf", "turnClosed", "turnCounter", "turnId", "turnOf", "used", "usedAskIds", "usedBlockIds"],
    );
    const body = (signature: string): string => {
      const i = factory.indexOf(signature);
      expect(i, signature).toBeGreaterThan(0);
      return factory.slice(i, factory.indexOf("\n  }\n", i));
    };
    const save = body("  function saveLocal() {");
    const restore = body("  function restoreLocal(");
    for (const name of lets) {
      expect(save, `saveLocal() keeps ${name}`).toMatch(new RegExp(`\\b${name}\\b`));
      expect(restore, `restoreLocal() sets ${name}`).toMatch(new RegExp(`\\b${name} = s\\.${name};`));
    }
    // These only grow: each addition is noted with what takes it back, instead of a copy per part.
    const noted = ["blockIds", "doneCalls", "startedToolIds", "turnOf", "usedBlockIds", "said"];
    expect([...factory.matchAll(/\b(\w+)\.(?:add|set|delete|clear)\(/g)].map((m) => m[1]!).filter((n) => noted.includes(n)), "only began() and openBlockId() change one themselves, and note it").toEqual(["doneCalls", "doneCalls", "turnOf", "turnOf", "turnOf", ...Array<string>(5).fill("blockIds")]);
    expect(factory).toContain("remember(usedBlockIds, ");
    expect(factory.match(/remember\(startedToolIds, /g)).toHaveLength(1);
    expect(factory.match(/\bbegan\((?!id: string)/g)).toHaveLength(2);
    expect(restore).toContain("undo.pop()!()");
    for (const name of containers.filter((n) => !noted.includes(n))) {
      expect(save, `saveLocal() copies ${name}`).toContain(`[...${name}]`);
      expect(restore, `restoreLocal() refills ${name}`).toContain(`${name}.clear();`);
    }
  });

  it("a part that is taken back leaves no block id and no call id behind", () => {
    const n = createVercelNormalizer({ invokeId: "vercel" });
    const head = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
    for (const p of head) n.push(p);
    for (const p of [{ type: "text-start", id: "x" }, { type: "tool-call", toolCallId: "c", toolName: "t", input: {} }]) {
      const reference = createVercelNormalizer({ invokeId: "vercel" });
      for (const h of head) reference.push(h);
      const probe = createVercelNormalizer({ invokeId: "vercel" });
      for (const h of head) probe.push(h);
      const arm = armThrowOnCall(1);
      expect(types(probe.push(p))).toEqual(["error"]);
      arm.disarm();
      const again = (e: AgEvent[]) => e.map(({ seq: _seq, ...rest }) => rest);
      expect(again(probe.push(p))).toEqual(again(reference.push(p)));
    }
  });

  it("twice the steps are twice the work: what a part copies doesn't grow with the run", () => {
    // Counts what is read out of Sets and Maps, instead of time. Core's own checkpoint is not this package's work.
    const work = (steps: number): number => {
      let read = 0;
      const checkpoint = vi.spyOn(StreamAssembler.prototype, "checkpoint").mockReturnValue(undefined as never);
      const kept = [Set.prototype[Symbol.iterator], Map.prototype[Symbol.iterator]] as const;
      const counted = (original: () => Iterator<unknown>) => function* (this: unknown): Generator<unknown> {
        const it = original.call(this as never);
        for (let x = it.next(); x.done !== true; x = it.next()) { read++; yield x.value; }
      };
      Set.prototype[Symbol.iterator] = counted(kept[0] as never) as never;
      Map.prototype[Symbol.iterator] = counted(kept[1] as never) as never;
      try {
        const n = createVercelNormalizer({ invokeId: "vercel" });
        n.push({ type: "start" });
        for (let i = 0; i < steps; i++) for (const p of [{ type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: `t${i}` }, { type: "text-delta", id: `t${i}`, text: "a" }, { type: "text-end", id: `t${i}` }, { type: "tool-call", toolCallId: `c${i}`, toolName: "t", input: {} }, { type: "tool-result", toolCallId: `c${i}`, toolName: "t", input: {}, output: 1 }, { type: "finish-step", finishReason: "tool-calls", usage: USAGE, response: RESPONSE_S1 }]) n.push(p);
      } finally {
        Set.prototype[Symbol.iterator] = kept[0];
        Map.prototype[Symbol.iterator] = kept[1];
        checkpoint.mockRestore();
      }
      return read;
    };
    const [once, twice] = [work(100), work(200)];
    expect(once).toBeGreaterThan(0);
    expect(twice / once).toBeLessThan(2.2);
  });

  it("no throw: the guard is invisible (identical output with and without the spies armed at an unreachable call)", () => {
    const plain = run(PARTS);
    const arm = armThrowOnCall(Number.MAX_SAFE_INTEGER);
    const guarded = run(PARTS);
    arm.disarm();
    expect(guarded).toEqual(plain);
  });
});

describe("preliminary tool-result, then tool-error (draft.4 §5 snapshot fold)", () => {
  const parts = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "tool-call", toolCallId: "call_1", toolName: "fetch", input: { url: "u" } },
    {
      type: "tool-result",
      toolCallId: "call_1",
      toolName: "fetch",
      input: { url: "u" },
      output: { progress: 0.5 },
      preliminary: true,
      dynamic: false,
    },
    { type: "tool-error", toolCallId: "call_1", toolName: "fetch", input: { url: "u" }, error: "boom" },
    {
      type: "finish-step",
      finishReason: "tool-calls",
      rawFinishReason: "tool-calls",
      usage: USAGE,
      response: RESPONSE_S1,
    },
    { type: "finish", finishReason: "tool-calls", rawFinishReason: "tool-calls", totalUsage: USAGE },
  ];

  it("the facet sends a kept-open ok snapshot with the value, then an error final without it", () => {
    const done = run(parts).filter((e) => (e as { type: string }).type === "tool.done") as Record<string, unknown>[];
    expect(done).toHaveLength(2);
    expect(done[0]).toMatchObject({ more: true, outcome: "ok", content: [{ type: "data", data: { progress: 0.5 } }] });
    expect(done[1]).toMatchObject({ outcome: "error", isError: true, errorText: "boom" });
    expect(done[1]!["content"]).toEqual([{ type: "text", text: "boom" }]);
  });

  it("the fold holds exactly the error result: no stale structuredContent, no preliminary", () => {
    const out = run(parts);
    expectAllParse(out);
    const r = new Reducer();
    for (const ev of out) r.push(ev);
    expect(r.needsResync).toBe(false);
    const results = r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");
    expect(results).toHaveLength(1);
    const block = results[0] as Record<string, unknown>;
    expect(block).toMatchObject({
      toolCallId: "call_1",
      outcome: "error",
      isError: true,
      errorText: "boom",
      content: [{ type: "text", text: "boom" }],
    });
    for (const k of ["structuredContent", "preliminary"]) expect(k in block, k).toBe(false);
  });
});

describe("§10 item 42 — kept-open results are snapshots (yield/yield/return, yield/throw)", () => {
  const head = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "tool-call", toolCallId: "call_1", toolName: "gen", input: {} },
  ];
  const yielded = (v: number) => ({ type: "tool-result", toolCallId: "call_1", toolName: "gen", input: {}, output: { v }, preliminary: true });
  const toolDones = (parts: unknown[]) =>
    run(parts).filter((e) => (e as { type: string }).type === "tool.done").map((e) => {
      const { seq: _seq, ...rest } = e as Record<string, unknown>;
      return rest;
    });
  const snapshot = (v: number) => ({
    type: "tool.done",
    turnId: "turn_vercel_1",
    toolCallId: "call_1",
    outcome: "ok",
    content: [{ type: "data", name: "gen", data: { v } }],
  });

  it("yields V1, yields V2, returns V2: two kept-open snapshots and a final snapshot with no more", () => {
    const parts = [...head, yielded(1), yielded(2), { type: "tool-result", toolCallId: "call_1", toolName: "gen", input: {}, output: { v: 2 } }];
    expect(toolDones(parts)).toEqual([
      { ...snapshot(1), more: true, preliminary: true },
      { ...snapshot(2), more: true, preliminary: true },
      snapshot(2),
    ]);
  });

  it("yields V1, then throws E: a final error with E's message and no more, and nothing of V1", () => {
    const parts = [...head, yielded(1), { type: "tool-error", toolCallId: "call_1", toolName: "gen", input: {}, error: new Error("E") }];
    expect(toolDones(parts)).toEqual([
      { ...snapshot(1), more: true, preliminary: true },
      { type: "tool.done", turnId: "turn_vercel_1", toolCallId: "call_1", outcome: "error", isError: true, errorText: "E", content: [{ type: "text", text: "E" }] },
    ]);
  });

  it("both sequences fold to exactly their final result (the snapshot fold drops V1 on the throw)", () => {
    const fold = (parts: unknown[]) => {
      const r = new Reducer();
      for (const ev of run(parts)) r.push(ev);
      expect(r.needsResync).toBe(false);
      return r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");
    };
    expect(fold([...head, yielded(1), yielded(2), { type: "tool-result", toolCallId: "call_1", toolName: "gen", input: {}, output: { v: 2 } }])).toEqual([
      { type: "tool-result", toolCallId: "call_1", outcome: "ok", content: [{ type: "data", name: "gen", data: { v: 2 } }] },
    ]);
    expect(fold([...head, yielded(1), { type: "tool-error", toolCallId: "call_1", toolName: "gen", input: {}, error: new Error("E") }])).toEqual([
      { type: "tool-result", toolCallId: "call_1", outcome: "error", isError: true, errorText: "E", content: [{ type: "text", text: "E" }] },
    ]);
  });

  it.each<[string, unknown, unknown, Parameters<typeof createVercelNormalizer>[0]]>([
    ["a text", "one", "two", {}],
    ["an object", { v: 1 }, { v: 2 }, {}],
    ["an object of a tool with a view", { v: 1 }, { v: 2 }, { toolView: () => ({ resourceUri: "ui://gen/card" }) }],
  ])("each snapshot carries what a single result of that value carries: %s", (_, v1, v2, options) => {
    const members = (one: object) => Object.fromEntries(Object.entries(one).filter(([k]) => ["content", "structuredContent", "uiData", "sideData"].includes(k)));
    const result = (output: unknown, more: object = {}) => ({ type: "tool-result", toolCallId: "call_1", toolName: "gen", input: {}, output, ...more });
    const told = (...results: object[]) => {
      const n = createVercelNormalizer(options);
      const out = [...[...head, ...results].flatMap((p) => n.push(p)), ...n.flush()];
      const r = new Reducer();
      for (const e of out) r.push(e);
      expect(r.needsResync).toBe(false);
      return { dones: out.filter((e) => e.type === "tool.done"), blocks: r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result").map(members) };
    };
    const single = (v: unknown) => {
      const { dones, blocks } = told(result(v));
      expect([dones.length, blocks.length]).toEqual([1, 1]);
      return { done: members(dones[0]!), blocks };
    };
    const { dones, blocks } = told(result(v1, { preliminary: true }), result(v2, { preliminary: true }), result(v2));
    expect(dones.map((d) => (d as { more?: boolean }).more)).toEqual([true, true, undefined]);
    expect(dones.map(members)).toStrictEqual([single(v1).done, single(v2).done, single(v2).done]);
    expect(blocks).toStrictEqual(single(v2).blocks);
    // The comparison is not empty.
    expect(single(v1).done).toHaveProperty("content");
    expect("uiData" in single(v1).done).toBe(options?.toolView !== undefined);
    expect(single(v1).done).not.toEqual(single(v2).done);
  });
});

describe("emitted values are copies: a host mutating its part after push() changes no emitted event", () => {
  it("tool input and output, a carried frame, warnings and an unparsed native", () => {
    const n = createVercelNormalizer({ invokeId: "vercel" });
    const input = { q: { a: 1 } };
    const output = { r: { b: [1] } };
    const warnings = [{ type: "other", message: { m: "w" } }];
    const unknownPart = { type: "zz-future", payload: { k: { v: 1 } } };
    const notAPart = { payload: { k: { v: 1 } } };
    const out: AgEvent[] = [];
    for (const p of [
      { type: "start" },
      { type: "start-step", request: {}, warnings },
      { type: "tool-call", toolCallId: "c1", toolName: "t", input },
      { type: "tool-result", toolCallId: "c1", toolName: "t", input, output },
      unknownPart,
      notAPart,
    ]) out.push(...n.push(p));
    const before = JSON.stringify(out);
    input.q.a = 99;
    output.r.b.push(2);
    warnings[0]!.message.m = "changed";
    unknownPart.payload.k.v = 99;
    notAPart.payload.k.v = 99;
    expect(JSON.stringify(out)).toBe(before);
    // the sites the test covers really carry those values
    expect(before).toContain('"q":{"a":1}');
    expect(before).toContain('"r":{"b":[1]}');
  });
});

describe("MCP tool results (@ai-sdk/mcp): isError sets the outcome, and each member goes where AgJSON keeps it", () => {
  const MCP = { clientName: "ai-sdk-mcp-client", toolName: "t" };
  const step = (calls: Array<{ id: string; output: unknown; toolMetadata?: unknown }>) => [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    ...calls.flatMap((c) => {
      const tm = c.toolMetadata !== undefined ? { toolMetadata: c.toolMetadata } : {};
      return [
        { type: "tool-call", toolCallId: c.id, toolName: "t", input: {}, dynamic: true, ...tm },
        { type: "tool-result", toolCallId: c.id, toolName: "t", input: {}, output: c.output, dynamic: true, ...tm },
      ];
    }),
    { type: "finish-step", finishReason: "tool-calls", rawFinishReason: "tool-calls", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "tool-calls", rawFinishReason: "tool-calls", totalUsage: USAGE },
  ];
  const done = (evs: AgEvent[], id: string) =>
    evs.find((e) => e.type === "tool.done" && (e as { toolCallId?: string }).toolCallId === id) as Record<string, unknown>;
  // The live shapes (tool-error-gpt6sol / app-spec-gpt6sol, ai 7.0.111 + @ai-sdk/mcp).
  const ERR = { content: [{ type: "text", text: '{"error":{"code":"E_MOCK","message":"boom"}}' }], isError: true };
  const UI = { resourceUri: "ui://mock/card", visibility: ["model"] };
  const APP = { _meta: { ui: UI }, content: [{ type: "text", text: "{}" }], structuredContent: { title: "Hello" }, isError: false };

  it("V1: each MCP isError result maps to outcome error + isError (two in one step), and an MCP ok result stays ok", () => {
    const evs = run(step([{ id: "c1", output: ERR, toolMetadata: MCP }, { id: "c2", output: ERR, toolMetadata: MCP }, { id: "c3", output: { content: [], isError: false }, toolMetadata: MCP }]));
    expectAllParse(evs);
    for (const id of ["c1", "c2"]) expect(done(evs, id)).toMatchObject({ outcome: "error", isError: true });
    expect(done(evs, "c3")["outcome"]).toBe("ok");
    expect("isError" in done(evs, "c3")).toBe(false);
    const results = reduce(evs).messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result") as Array<{ toolCallId: string; isError?: boolean }>;
    expect(results.filter((b) => b.isError === true).map((b) => b.toolCallId)).toEqual(["c1", "c2"]);
  });

  it("V1: without the @ai-sdk/mcp stamp an MCP-shaped isError output stays ok (the shape alone is never the key)", () => {
    const d = done(run(step([{ id: "c1", output: ERR }])), "c1");
    expect(d["outcome"]).toBe("ok");
    expect("isError" in d).toBe(false);
  });

  it("V1: with the stamp but no CallToolResult shape (no content array) the result stays ok", () => {
    const d = done(run(step([{ id: "c1", output: { isError: true }, toolMetadata: MCP }])), "c1");
    expect(d["outcome"]).toBe("ok");
  });

  it("MCP Apps: _meta rides unchanged, structuredContent is MCP's own, and uiData holds a copy of it", () => {
    const evs = run(step([{ id: "c1", output: APP, toolMetadata: MCP }]));
    expectAllParse(evs);
    const d = done(evs, "c1");
    expect(d["_meta"]).toEqual({ ui: UI });
    expect(d["outcome"]).toBe("ok");
    expect(d["structuredContent"]).toEqual({ title: "Hello" });
    expect(d["uiData"]).toEqual({ title: "Hello" });
    expect(d["uiData"]).not.toBe(d["structuredContent"]);
    expect(d["content"]).toEqual([{ type: "text", text: "{}" }]);
  });

  it("without the MCP stamp the same object is one data block, with no _meta", () => {
    const d = done(run(step([{ id: "c1", output: APP }])), "c1");
    expect("_meta" in d).toBe(false);
    expect("structuredContent" in d).toBe(false);
    expect(d["content"]).toEqual([{ type: "data", name: expect.any(String), data: APP }]);
  });

  const result = (output: unknown) => {
    const evs = run(step([{ id: "c1", output, toolMetadata: MCP }]));
    expectAllParse(evs);
    return done(evs, "c1");
  };

  it("each part of content is its own block, in order", () => {
    const d = result({
      content: [
        { type: "text", text: "a", annotations: { audience: ["user"] } },
        { type: "image", data: "aW1n", mimeType: "image/png" },
        { type: "audio", data: "c25k", mimeType: "audio/wav" },
        { type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "A" } },
        { type: "resource_link", uri: "https://example.com/r", name: "r", title: "R", size: 3 },
      ],
    });
    expect(d["content"]).toEqual([
      { type: "text", text: "a", annotations: { audience: ["user"] } },
      { type: "image", source: { type: "base64", mediaType: "image/png", data: "aW1n" } },
      { type: "audio", source: { type: "base64", mediaType: "audio/wav", data: "c25k" } },
      { type: "resource", resource: { uri: "file:///a.txt", mimeType: "text/plain", text: "A" } },
      { type: "resource-link", uri: "https://example.com/r", name: "r", title: "R", size: 3 },
    ]);
    for (const key of ["structuredContent", "uiData", "_meta"]) expect(key in d).toBe(false);
  });

  it("a link's member that the block can't hold rides one provider-raw block right after it", () => {
    const d = result({ content: [{ type: "resource_link", uri: "u:1", name: 7, size: 1.5, title: "T", icons: [{ src: "i" }] }, { type: "text", text: "next" }] });
    expect(d["content"]).toEqual([
      { type: "resource-link", uri: "u:1", title: "T" },
      { type: "provider-raw", vendor: "vercel", raw: { name: 7, size: 1.5, icons: [{ src: "i" }] } },
      { type: "text", text: "next" },
    ]);
  });

  it("a picture or a sound is a block only when its media type is well formed and of its own kind", () => {
    for (const [type, mimeType] of [["image", "text/html"], ["image", "audio/wav"], ["audio", "image/png"], ["image", ""], ["image", "image/"], ["image", "image/png,<script>"], ["image", 'image/png" onload="x']] as const) {
      const part = { type, data: "AAAA", mimeType };
      expect(result({ content: [part] })["content"], mimeType).toEqual([{ type: "provider-raw", vendor: "vercel", raw: part }]);
    }
    for (const [type, mimeType] of [["image", "IMAGE/PNG"], ["image", "image/svg+xml"], ["audio", "audio/L16;rate=24000"], ["audio", "audio/L16; codec=pcm; rate=24000"]] as const)
      expect(result({ content: [{ type, data: "AAAA", mimeType }] })["content"], mimeType).toEqual([{ type, source: { type: "base64", mediaType: mimeType, data: "AAAA" } }]);
  });

  it("an embedded resource is a block only when its media type, if it has one, is well formed", () => {
    for (const mimeType of ["text/html;profile=mcp-app", "application/vnd.x+json", undefined]) {
      const resource = { uri: "ui://a", ...(mimeType !== undefined ? { mimeType } : {}), text: "x" };
      expect(result({ content: [{ type: "resource", resource }] })["content"], mimeType).toEqual([{ type: "resource", resource }]);
    }
    for (const mimeType of ["", "html", "text/html,<script>", 'text/plain" onload="x']) {
      const part = { type: "resource", resource: { uri: "u:1", mimeType, blob: "AAAA" } };
      expect(result({ content: [part] })["content"], mimeType).toEqual([{ type: "provider-raw", vendor: "vercel", raw: part }]);
    }
  });

  it("a value that a block's member would change on reading is kept as it came, not cut", () => {
    const annotations = { audience: ["user"], extra: 1 };
    const resource = { uri: "u:1", text: "t", title: "not in the block" };
    expect(result({ content: [{ type: "text", text: "a", annotations }, { type: "resource", resource }] })["content"]).toEqual([
      { type: "text", text: "a" },
      { type: "provider-raw", vendor: "vercel", raw: { annotations } },
      { type: "provider-raw", vendor: "vercel", raw: { type: "resource", resource } },
    ]);
  });

  it("a member named like an object's built-in one is data like any other", () => {
    expect(result({ content: [{ type: "text", text: "a", toString: 1, constructor: "c" }] })["content"]).toEqual([
      { type: "text", text: "a" },
      { type: "provider-raw", vendor: "vercel", raw: { toString: 1, constructor: "c" } },
    ]);
  });

  it("a part of an unknown kind, or without what its kind needs, is kept whole", () => {
    const parts = [{ type: "video", data: "x" }, { type: "image", data: "x" }, { type: "resource_link", name: "n" }, { type: "resource", resource: { text: "no uri" } }, "plain", null];
    expect(result({ content: parts })["content"]).toEqual(parts.map((raw) => ({ type: "provider-raw", vendor: "vercel", raw })));
  });

  it("members this package doesn't know ride _meta under its own key, beside the server's _meta", () => {
    const d = result({ content: [], _meta: { other: 1 }, extra: { a: 1 }, isError: "yes" });
    expect(d["_meta"]).toEqual({ other: 1, "vercel/mcpResult": { extra: { a: 1 }, isError: "yes" } });
    expect(d["outcome"]).toBe("ok");
  });

  it("structuredContent without _meta.ui is not view data, and null is kept", () => {
    const d = result({ content: [], structuredContent: { n: 1 } });
    expect(d["structuredContent"]).toEqual({ n: 1 });
    expect("uiData" in d).toBe(false);
    expect(result({ content: [], structuredContent: null })["structuredContent"]).toBeNull();
  });

  it("a key named __proto__ in a part is kept as data and changes no prototype", () => {
    const part = JSON.parse('{"type":"text","text":"a","__proto__":{"polluted":true}}');
    const content = result({ content: [part] })["content"] as Array<Record<string, unknown>>;
    expect(Object.getPrototypeOf(content[0])).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(content.every((b) => b["polluted"] === undefined)).toBe(true);
  });
});

describe("Anthropic stop details (@ai-sdk/anthropic finish-step providerMetadata.anthropic.stopDetails): carried beside rawFinishReason, never a credit token", () => {
  const SENTINEL = "TOKEN-SENTINEL";
  const refusal = (stopDetails: unknown, withText = false) => [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    ...(withText ? [{ type: "text-start", id: "t0" }, { type: "text-delta", id: "t0", text: "I can't" }, { type: "text-end", id: "t0" }] : []),
    {
      type: "finish-step",
      response: { id: "msg_r1", modelId: "claude-sonnet-5", timestamp: new Date(0) },
      usage: { inputTokens: 4, outputTokens: 0, totalTokens: 4 },
      finishReason: "content-filter",
      rawFinishReason: "refusal",
      providerMetadata: { anthropic: { usage: {}, stopDetails } },
    },
    { type: "finish", finishReason: "content-filter", rawFinishReason: "refusal", totalUsage: { inputTokens: 4, outputTokens: 0, totalTokens: 4 } },
  ];
  const metadataOf = (evs: AgEvent[]) => (evs.find((e) => e.type === "message.metadata") as { metadata: Record<string, unknown> } | undefined)?.metadata;

  it("carries the provider's stopDetails verbatim onto the step's message metadata, beside rawFinishReason, and it folds onto that message", () => {
    const sd = { type: "refusal", category: "bio", explanation: "p", recommendedModel: "m" };
    for (const withText of [false, true]) {
      const evs = run(refusal(sd, withText));
      expect(metadataOf(evs)).toEqual({ responseId: "msg_r1", model: "claude-sonnet-5", rawFinishReason: "refusal", stopDetails: sd });
      const folded = foldBatch(evs);
      expect(folded.needsResync).toBe(false);
      expect(folded.result.messages[0]!.metadata).toEqual({ responseId: "msg_r1", model: "claude-sonnet-5", rawFinishReason: "refusal", stopDetails: sd });
    }
  });

  it("never emits a provider credit token, in either spelling, at any depth; what this version does not know goes by its name", () => {
    const sd = {
      type: "refusal",
      recommendedModel: "m",
      fallback_credit_token: SENTINEL,
      fallbackCreditToken: SENTINEL,
      deep: { fallback_credit_token: SENTINEL, list: [{ fallbackCreditToken: SENTINEL, keep: 1 }] },
    };
    const evs = run(refusal(sd));
    expect(JSON.stringify(evs)).not.toContain(SENTINEL);
    expect(JSON.stringify(foldBatch(evs).result)).not.toContain(SENTINEL);
    expect(metadataOf(evs)!["stopDetails"]).toEqual({ type: "refusal", recommendedModel: "m" });
    expect(evs.find((e) => e.type === "ext.vercel.unparsed")).toMatchObject({ unit: "member", reason: "unknown", name: "deep" });
  });

  it("never emits a credit or resumption token, on the stop details, in a raw provider chunk or in a part it cannot read; a raw chunk keeps every other member", () => {
    const sd = { type: "refusal", token: "kept", fallback_credit_token: SENTINEL, resumption: { token: SENTINEL, type: "r" }, deep: [{ resumption: { token: SENTINEL, more: { token: "kept" } } }, { resumption: "text" }, { resumption: [{ token: SENTINEL, keep: 1 }, "x"] }] };
    const kept = { type: "refusal", token: "kept", resumption: { type: "r" }, deep: [{ resumption: { more: { token: "kept" } } }, { resumption: "text" }, { resumption: [{ keep: 1 }, "x"] }] };
    const before = JSON.stringify(sd);
    const parts = refusal(sd);
    const at = parts.findIndex((p) => p.type === "finish-step");
    const evs = run([...parts.slice(0, at), { type: "raw", rawValue: { type: "message_delta", delta: { stop_details: sd } } }, ...parts.slice(at)]);
    expect(JSON.stringify(evs)).not.toContain(SENTINEL);
    expect(JSON.stringify(foldBatch(evs).result)).not.toContain(SENTINEL);
    expect(metadataOf(evs)!["stopDetails"]).toEqual({ type: "refusal" });
    const raw = evs.filter((e) => e.type === "ext.vercel.frame").map((e) => (e as unknown as { frame: { rawValue?: unknown } }).frame.rawValue);
    expect(raw).toEqual([{ type: "message_delta", delta: { stop_details: kept } }]);
    const whole = createVercelNormalizer({ carryOriginal: true });
    const failed = [{ type: "start" }, { type: "raw", rawValue: { delta: sd }, error: "e" }, { type: 7, native: sd }].flatMap((p) => whole.push(p));
    expect(JSON.stringify(failed)).toContain("kept");
    expect(JSON.stringify(failed)).not.toContain(SENTINEL);
    // A part whose download error is reduced to its name and text: its other members ride the same filter.
    const download = Object.assign(new Error("Failed to download"), { name: "AI_DownloadError", url: "https://files.invalid/x" });
    const more = createVercelNormalizer({ carryOriginal: true }); // `raw` has no such member today
    const reduced = [{ type: "start" }, { type: "raw", rawValue: { delta: sd }, error: download }].flatMap((p) => more.push(p));
    const frame = reduced.find((e) => e.type === "ext.vercel.frame") as unknown as { frame: { rawValue: unknown; error: { name: string } } };
    expect(frame.frame.rawValue).toEqual({ delta: kept });
    expect(frame.frame.error.name).toBe("AI_DownloadError");
    expect(JSON.stringify(sd)).toBe(before);
    // A tool's own input is user content: kept whole.
    const input = { resumption: { token: "user-data" } };
    const called = run([{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", toolCallId: "c1", toolName: "t", input }]);
    expect(called.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input });
  });

  it("emits no stopDetails key when the provider reports none (every other finish-step is unchanged)", () => {
    for (const pm of [undefined, { anthropic: { usage: {} } }, { anthropic: { stopDetails: null } }, { openai: { responseId: "x" } }]) {
      const parts = refusal(undefined).map((p) => (p.type === "finish-step" ? { ...p, providerMetadata: pm } : p));
      const meta = metadataOf(run(parts))!;
      expect("stopDetails" in meta).toBe(false);
      expect(meta["rawFinishReason"]).toBe("refusal");
    }
  });
});

describe("threadId option (partition root): the host's id everywhere, else the placeholder \"vercel\"", () => {
  const toolRun = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [{ type: "other", message: "w" }] },
    { type: "tool-input-start", id: "call_1", toolName: "echo", dynamic: false },
    { type: "tool-input-end", id: "call_1" },
    { type: "tool-call", toolCallId: "call_1", toolName: "echo", input: { text: "hi" } },
    { type: "tool-result", toolCallId: "call_1", toolName: "echo", input: { text: "hi" }, output: { result: "echo: hi" }, dynamic: false },
    { type: "finish-step", finishReason: "tool-calls", rawFinishReason: "tool-calls", usage: USAGE, response: { id: "r1", timestamp: "1970-01-01T00:00:00.000Z", modelId: "m" } },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "echo: hi" },
    { type: "text-end", id: "t1" },
    { type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: USAGE, response: { id: "r2", timestamp: "1970-01-01T00:00:00.000Z", modelId: "m" } },
    { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: USAGE },
  ];
  const runWith = (opts: { threadId?: string }) => {
    const n = createVercelNormalizer({ invokeId: "vercel", ...opts });
    const out: AgEvent[] = [];
    for (const p of toolRun) out.push(...n.push(p));
    out.push(...n.flush());
    return out;
  };
  const threadIds = (v: unknown, acc: string[] = []): string[] => {
    if (Array.isArray(v)) for (const x of v) threadIds(x, acc);
    else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) (k === "threadId" && typeof x === "string" ? acc.push(x) : threadIds(x, acc));
    return acc;
  };

  it("with threadId, every threadId on the wire and in the fold is the host's, and the ext namespace stays ext.vercel", () => {
    const evs = runWith({ threadId: "conv-42" });
    expectAllParse(evs);
    const wire = threadIds(evs);
    expect(wire.length).toBeGreaterThan(0);
    expect(new Set(wire)).toEqual(new Set(["conv-42"]));
    const folded = reduce(evs);
    expect(new Set(threadIds(folded))).toEqual(new Set(["conv-42"]));
    expect(folded.messages.length).toBeGreaterThanOrEqual(2);
    expect(evs.some((e) => e.type === "ext.vercel.warnings")).toBe(true);
    expect(evs.filter((e) => e.type.startsWith("ext.")).every((e) => e.type.startsWith("ext.vercel."))).toBe(true);
  });

  it("without threadId, every threadId is the placeholder \"vercel\" and the output is byte-identical to before the option existed", () => {
    const evs = runWith({});
    expect(new Set(threadIds(evs))).toEqual(new Set(["vercel"]));
    expect(JSON.stringify(runWith({ threadId: undefined }))).toBe(JSON.stringify(evs));
  });
});

describe("a member named __proto__ in a native part is dropped at every depth", () => {
  // Each object below holds a `__proto__` member (JSON.parse makes it an own data member) next to a sibling, at depth
  // one and nested; the emitted events keep the siblings and never the member, and every copy keeps Object.prototype.
  const P = '"__proto__": {"x": 1}, "nested": {"__proto__": {"x": 1}, "k": 1}';
  const parts = (): unknown[] =>
    JSON.parse(`[
      {"type": "start"},
      {"type": "start-step", "request": {}, "warnings": [{"type": "other", "message": "w", ${P}}]},
      {"type": "tool-call", "toolCallId": "c1", "toolName": "echo", "input": {"message": "m", ${P}}, "toolMetadata": {"clientName": "ai-sdk-mcp-client", "toolName": "echo"}, "dynamic": true},
      {"type": "tool-result", "toolCallId": "c1", "toolName": "echo", "input": {"message": "m"}, "dynamic": true, "toolMetadata": {"clientName": "ai-sdk-mcp-client", "toolName": "echo"},
        "output": {"content": [{"type": "text", "text": "m"}], "isError": false, "structuredContent": {"v": 1, ${P}}, "_meta": {"ui": {"resourceUri": "ui://card", ${P}}}, ${P}}},
      {"type": "future-part", "data": {"v": 1, ${P}}},
      {"type": "finish-step", "finishReason": "stop", "usage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}, "providerMetadata": {"anthropic": {"stopDetails": {"type": "refusal", "explanation": "e", ${P}}}}},
      {"type": "finish", "finishReason": "stop", "totalUsage": {"inputTokens": 1, "outputTokens": 1, "totalTokens": 2}}
    ]`) as unknown[];
  /** Every path holding an own `__proto__` member, or an object whose prototype is not Object.prototype. */
  const offenders = (v: unknown, path = "", out: string[] = []): string[] => {
    if (Array.isArray(v)) { v.forEach((x, i) => offenders(x, `${path}[${i}]`, out)); return out; }
    if (v !== null && typeof v === "object") {
      if (Object.hasOwn(v, "__proto__")) out.push(`${path} own __proto__`);
      if (Object.getPrototypeOf(v) !== Object.prototype) out.push(`${path} prototype`);
      for (const [k, x] of Object.entries(v)) offenders(x, `${path}.${k}`, out);
    }
    return out;
  };
  const drive = (): AgEvent[] => {
    const n = createVercelNormalizer({ invokeId: "vercel", carryOriginal: true });
    return [...parts().flatMap((p) => n.push(p as never)), ...n.flush()];
  };

  it("in a tool's input and output, its structured content and _meta, a step's warnings, an unknown part and the step's stop details", () => {
    expect(offenders(parts()).filter((o) => o.endsWith("own __proto__")).length).toBe(14);
    const events = drive();
    expect(offenders(events)).toEqual([]);
    const types = events.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["tool.args.assembled", "tool.done", "ext.vercel.warnings", "ext.vercel.unparsed", "message.metadata"]));
    // the siblings ride
    const wire = JSON.stringify(events);
    expect((wire.match(/"nested":\{"k":1\}/g) ?? []).length).toBeGreaterThanOrEqual(6);
    const meta = events.find((e) => e.type === "message.metadata" && JSON.stringify(e).includes("stopDetails")) as { metadata?: { stopDetails?: object } } | undefined;
    expect(meta?.metadata?.stopDetails).toEqual({ type: "refusal", explanation: "e", nested: { k: 1 } }); // `carryOriginal`: it stays in its place
    expect(Object.getPrototypeOf(meta?.metadata?.stopDetails)).toBe(Object.prototype);
    const r = new Reducer();
    for (const e of events) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(offenders(r.result())).toEqual([]);
    expect(({} as { x?: unknown }).x).toBeUndefined();
  });
});

describe("a native value holding a member named __proto__, written as text or read for one", () => {
  const run = (partsJson: string): AgEvent[] => {
    const n = createVercelNormalizer({ invokeId: "vercel" });
    return [...(JSON.parse(partsJson) as unknown[]).flatMap((p) => n.push(p)), ...n.flush()];
  };
  /** JSON text parsed, an own `__proto__` member omitted at every depth. */
  const parsedLessMember = (m: string): unknown => {
    const strip = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(strip)
      : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "__proto__").map(([k, x]) => [k, strip(x)]))
      : v;
    return strip(JSON.parse(m));
  };
  /** The two members this facet builds by serialising a native value: a tool call's argument text and a tool output's text. */
  const texts = (valueJson: string): string[] =>
    run(`[{"type": "start"}, {"type": "tool-call", "toolCallId": "c", "toolName": "t", "input": ${valueJson}}, {"type": "tool-result", "toolCallId": "c", "toolName": "t", "output": ${valueJson}}]`).flatMap((e) =>
      e.type === "tool.args.delta" && typeof e.delta === "string" ? [e.delta] : e.type === "tool.done" && Array.isArray(e.content) ? e.content.flatMap((c) => (typeof c === "object" && c !== null && "data" in c ? [JSON.stringify(c.data)] : [])) : [],
    );

  it("the message text, parsed and less the member, equals the unplanted error's", () => {
    const planted = texts('{"code": "E", "__proto__": {"x": 1}, "detail": {"__proto__": null, "k": 1}}');
    const control = texts('{"code": "E", "detail": {"k": 1}}');
    expect(control).toHaveLength(2); // non-vacuity: the arguments and the result
    expect(control.map((t) => JSON.parse(t) as unknown)).toEqual([{ code: "E", detail: { k: 1 } }, { code: "E", detail: { k: 1 } }]);
    expect(planted.map(parsedLessMember)).toEqual(control.map(parsedLessMember));
  });

  it("an error object's text is the unplanted error's, with a message and without one", () => {
    const messages = (errorJson: string) => run(`[{"type": "start"}, {"type": "error", "error": ${errorJson}}]`).flatMap((e) => (e.type === "error" || e.type === "turn.error" ? [e.message] : []));
    for (const rest of ['"code": "E", "message": "m"', '"code": "E", "detail": {"k": 1}']) {
      const planted = messages(`{${rest}, "__proto__": {"message": "planted", "error": "planted"}}`);
      expect(planted).toHaveLength(2);
      expect(planted).toEqual(messages(`{${rest}}`));
    }
  });
});

describe("finishReason 'interrupted' (@ai-sdk/openai>=4.0.100) closes turn.abort, never turn.done", () => {
  // Captured 2026-10-26 from ai@7.0.153 + @ai-sdk/openai@4.0.102 (keyless:
  // a stubbed fetch serving a Responses stream that ends after one text
  // delta, with no response.completed). `performance` trimmed.
  const truncated = [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "msg_1", providerMetadata: { openai: { itemId: "msg_1" } } },
    { type: "text-delta", id: "msg_1", text: "Hel" },
    {
      type: "finish-step",
      finishReason: "interrupted",
      usage: { inputTokenDetails: {}, outputTokenDetails: {} },
      providerMetadata: { openai: { responseId: "resp_x" } },
      response: { id: "resp_x", timestamp: "1970-01-01T00:00:01.000Z", modelId: "gpt-x", headers: { "content-type": "text/event-stream" } },
    },
    { type: "finish", finishReason: "interrupted", totalUsage: { inputTokenDetails: {}, outputTokenDetails: {} } },
  ];

  it("ends the message, then turn.abort{interrupted}; no turn.done, and the fold is aborted", () => {
    const out = run(truncated);
    expect(types(out)).toEqual([
      "turn.start",
      "step.start",
      "message.start",
      "text.start",
      "text.delta",
      "message.metadata",
      "text.end",
      "message.end",
      "step.done",
      "turn.abort",
    ]);
    expect(out.at(-1)).toMatchObject({ type: "turn.abort", reason: "interrupted" });
    expectAllParse(out);
    const turn = Object.values(reduce(out).turns)[0];
    expect(turn?.outcome).toEqual({ type: "aborted", reason: "interrupted" });
  });

  it("a completed stream with the same parts still closes turn.done (control)", () => {
    const done = truncated.map((p) =>
      p.type === "finish-step" || p.type === "finish" ? { ...p, finishReason: "stop" } : p,
    );
    const out = run(done);
    expect(out.at(-1)).toMatchObject({ type: "turn.done", finishReason: "stop", outcome: { type: "success" } });
    expect(types(out)).not.toContain("turn.abort");
  });
});

describe("finish stoppedBy (ai>=7.0.181) rides ext.vercel.stopped-by on every close arm", () => {
  // ai 7.0.183 dist/index.js :6902-:6941 sets `stoppedBy` on every finish:
  // 'model' by default, 'approval' / 'tool-without-execute' when a step ends on
  // pending client tool calls, 'stop-condition' on a met stop condition.
  // getModelStoppedBy (:1485) can yield 'approval' on an errored step too.
  const msg = [
    ...STEP,
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "Hel" },
    { type: "text-end", id: "t1" },
  ];
  const arms: [string, unknown[], string, string][] = [
    ["success → turn.done", [{ type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "stop", totalUsage: USAGE }], "stop-condition", "turn.done"],
    ["interrupted → turn.abort", [{ type: "finish-step", finishReason: "interrupted", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "interrupted", totalUsage: USAGE }], "model", "turn.abort"],
    ["error → turn.error", [{ type: "error", error: "boom" }, { type: "finish-step", finishReason: "error", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "error", totalUsage: USAGE }], "approval", "turn.error"],
  ];
  for (const [name, tail, stoppedBy, terminal] of arms) {
    it(`${name}: one ext.vercel.stopped-by, verbatim, after the message closes and right before the terminal`, () => {
      const parts = [...msg, ...tail.map((p) => ((p as { type: string }).type === "finish" ? { ...(p as object), stoppedBy } : p))];
      const out = run(parts);
      expectAllParse(out);
      const ext = out.filter((e) => e.type === "ext.vercel.stopped-by");
      expect(ext).toHaveLength(1);
      expect(ext[0]).toEqual({ seq: ext[0]!.seq, type: "ext.vercel.stopped-by", stoppedBy });
      const at = out.indexOf(ext[0]!);
      expect(out.at(-1)?.type).toBe(terminal);
      expect(at).toBe(out.length - 2);
      expect(at).toBeGreaterThan(out.findIndex((e) => e.type === "turn.start"));
      expect(at).toBeGreaterThan(types(out).lastIndexOf("message.end"));
      // the close itself is unchanged by the carry (the carry takes one seq slot)
      const plain = run([...msg, ...tail]);
      expect(plain.some((e) => e.type === "ext.vercel.stopped-by")).toBe(false);
      const noSeq = (evs: AgEvent[]) => evs.map(({ seq: _seq, ...rest }) => rest);
      expect(noSeq(out.filter((e) => e.type !== "ext.vercel.stopped-by"))).toEqual(noSeq(plain));
    });
  }

  it("an unrecognised value rides verbatim; the fold keeps the turn's outcome", () => {
    const parts = [...msg, ...arms[0]![1].map((p) => ((p as { type: string }).type === "finish" ? { ...(p as object), stoppedBy: "zz" } : p))];
    const out = run(parts);
    const ext = out.find((e) => e.type === "ext.vercel.stopped-by");
    expect(ext).toEqual({ seq: ext!.seq, type: "ext.vercel.stopped-by", stoppedBy: "zz" });
    expect(Object.values(reduce(out).turns)[0]?.outcome).toEqual({ type: "success" });
  });

  // The member is copied as JSON whatever it holds: a non-string rides as
  // itself, a falsy value still rides, and a non-JSON value or a `__proto__`
  // member is sanitised the way every other verbatim carry is.
  const withStoppedBy = (v: unknown) => [
    ...msg,
    ...arms[0]![1].map((p) => ((p as { type: string }).type === "finish" ? { ...(p as object), stoppedBy: v } : p)),
  ];
  const values: [string, unknown, unknown][] = [
    ["a list of texts", ["a", "two"], ["a", "two"]],
    ["a number", 0, 0],
    ["an empty string", "", ""],
    ["false", false, false],
    ["null", null, null],
    ["a function (non-JSON)", () => 1, null],
  ];
  it("an object, which no version gives, goes out by its name", () => {
    const out = run(withStoppedBy({ kind: "custom" }));
    expect(out.some((e) => e.type === "ext.vercel.stopped-by")).toBe(false);
    expect(out.filter((e) => e.type === "ext.vercel.unparsed")).toMatchObject([{ unit: "member", reason: "malformed", name: "stoppedBy" }]);
    expect(JSON.stringify(out)).not.toContain("custom");
  });
  for (const [name, value, expected] of values) {
    it(`${name} rides as JSON, exactly once, right before the terminal`, () => {
      const out = run(withStoppedBy(value));
      expectAllParse(out);
      const ext = out.filter((e) => e.type === "ext.vercel.stopped-by");
      expect(ext).toHaveLength(1);
      expect(ext[0]).toEqual({ seq: ext[0]!.seq, type: "ext.vercel.stopped-by", stoppedBy: expected });
      expect(out.indexOf(ext[0]!)).toBe(out.length - 2);
    });
  }

  it("a finish that arrives with the message still open: the carry follows the message's close", () => {
    // No finish-step: the finish case's own close of the open message runs first.
    const out = run([...msg, { type: "finish", finishReason: "stop", totalUsage: USAGE, stoppedBy: "model" }]);
    expectAllParse(out);
    const at = out.findIndex((e) => e.type === "ext.vercel.stopped-by");
    const end = types(out).lastIndexOf("message.end");
    expect(end).toBeGreaterThan(-1);
    expect(at).toBeGreaterThan(end);
    expect(at).toBe(out.length - 2);
    expect(out.at(-1)?.type).toBe("turn.done");
  });

  it("a finish as the first part: the carry follows the turn it opens", () => {
    const out = run([{ type: "finish", finishReason: "stop", totalUsage: USAGE, stoppedBy: "model" }]);
    expectAllParse(out);
    expect(types(out)).toEqual(["turn.start", "ext.vercel.stopped-by", "turn.done"]);
  });

  it("only the finish part is read: a stoppedBy on finish-step emits nothing", () => {
    const out = run([
      ...msg,
      { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1, stoppedBy: "model" },
      { type: "finish", finishReason: "stop", totalUsage: USAGE },
    ]);
    expect(out.some((e) => e.type === "ext.vercel.stopped-by")).toBe(false);
  });
});

describe("text-end citations and tool-input-start inputEncoding (ai>=7.0.138 / 7.0.142)", () => {
  // The @ai-sdk/openai 4.0.98 shape: mapOpenAIResponsesCitations turns a
  // url_citation into a url source with offsets (no citedText), and a
  // file_citation into a document source.
  const URL_CIT = {
    source: { type: "source", sourceType: "url", id: "https://example.com/a", url: "https://example.com/a", title: "A" },
    startIndex: 6,
    endIndex: 11,
  };
  const DOC_CIT = {
    source: {
      type: "source",
      sourceType: "document",
      id: "file_1",
      mediaType: "text/plain",
      title: "notes.txt",
      filename: "notes.txt",
      providerMetadata: { openai: { type: "file_citation", fileId: "file_1", index: 3 } },
    },
  };
  const textParts = (end: Record<string, unknown>) => [
    ...STEP,
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "Hello " },
    { type: "text-delta", id: "t1", text: "world." },
    { type: "text-end", id: "t1", ...end },
    { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 },
    { type: "finish", finishReason: "stop", totalUsage: USAGE },
  ];

  it("maps a url citation onto text.end.citations, citedText cut from the block text, and folds it onto the block", () => {
    const out = run(textParts({ citations: [URL_CIT] }));
    expectAllParse(out);
    const end = out.find((e) => e.type === "text.end") as { citations?: unknown };
    expect(end.citations).toEqual([
      { kind: "url", url: "https://example.com/a", citedText: "world", indexFrame: "response", title: "A", startIndex: 6, endIndex: 11 },
    ]);
    expect(out.some((e) => e.type.startsWith("ext."))).toBe(false);
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
    const block = r.result().messages.flatMap((m) => m.content).find((b) => b.type === "text") as { citations?: unknown };
    expect(block.citations).toEqual(end.citations);
  });

  it("keeps a provider's own citedText, and an invalid offset range yields citedText \"\"", () => {
    const own = { ...URL_CIT, citedText: "quoted passage" };
    const wide = { ...URL_CIT, startIndex: 3, endIndex: 400 };
    const out = run(textParts({ citations: [own, wide] }));
    const end = out.find((e) => e.type === "text.end") as { citations?: { citedText: string }[] };
    expect(end.citations?.map((c) => c.citedText)).toEqual(["quoted passage", ""]);
    expectAllParse(out);
  });

  it("carries a citation with no url target (a document source, a malformed entry) verbatim on ext.vercel.citations", () => {
    const bad = { source: { sourceType: "url", url: "https://example.com/b" }, startIndex: "6" };
    const out = run(textParts({ citations: [URL_CIT, DOC_CIT, bad, 7] }));
    expectAllParse(out);
    const end = out.find((e) => e.type === "text.end") as { citations?: unknown[] };
    expect(end.citations).toHaveLength(1);
    const ext = out.filter((e) => e.type === "ext.vercel.citations");
    expect(ext).toHaveLength(1);
    expect(ext[0]).toMatchObject({ type: "ext.vercel.citations", textId: "t1", citations: [DOC_CIT, bad] }); // 7 is no citation
    // the ext follows its text.end
    expect(out.indexOf(ext[0]!)).toBe(out.findIndex((e) => e.type === "text.end") + 1);
  });

  it("only document citations: text.end carries no citations member; the provider bag still rides", () => {
    const meta = { openai: { itemId: "m1", annotations: [{ type: "file_citation" }] } };
    const out = run(textParts({ citations: [DOC_CIT], providerMetadata: meta }));
    const end = out.find((e) => e.type === "text.end") as Record<string, unknown>;
    expect("citations" in end).toBe(false);
    expect(end["providerMetadata"]).toEqual(meta);
    expect(out.filter((e) => e.type.startsWith("ext."))).toHaveLength(1);
  });

  it("no citations member, or an empty array: byte-identical to the pre-7.0.138 normalization", () => {
    const base = JSON.stringify(run(textParts({})));
    expect(JSON.stringify(run(textParts({ citations: [] })))).toBe(base);
    expect(JSON.stringify(run(textParts({ citations: "nope" })))).not.toContain('"citations"');
  });

  it("a NON-streamed provider-executed tool-call keeps providerExecuted on its synthesized tool.start", () => {
    const call = { type: "tool-call", toolCallId: "ws_1", toolName: "web_search", input: {}, providerExecuted: true };
    const out = run([...STEP, call, { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "stop", totalUsage: USAGE }]);
    expectAllParse(out);
    expect(out.find((e) => e.type === "tool.start")).toMatchObject({ toolCallId: "ws_1", providerExecuted: true });
    const plain = run([...STEP, { ...call, providerExecuted: undefined }]);
    expect("providerExecuted" in (plain.find((e) => e.type === "tool.start") as object)).toBe(false);
  });

  it("carries tool-input-start inputEncoding on ext.vercel.input-encoding, after the tool.start", () => {
    const parts = [
      ...STEP,
      { type: "tool-input-start", id: "call_1", toolName: "patch", inputEncoding: "text" },
      { type: "tool-input-delta", id: "call_1", delta: "*** Begin" },
      { type: "tool-input-end", id: "call_1" },
      { type: "tool-call", toolCallId: "call_1", toolName: "patch", input: "*** Begin" },
      { type: "finish-step", finishReason: "tool-calls", usage: USAGE, response: RESPONSE_S1 },
      { type: "finish", finishReason: "tool-calls", totalUsage: USAGE },
    ];
    const out = run(parts);
    expectAllParse(out);
    const ext = out.filter((e) => e.type.startsWith("ext."));
    expect(ext).toHaveLength(1);
    expect(ext[0]).toMatchObject({ type: "ext.vercel.input-encoding", toolCallId: "call_1", inputEncoding: "text" });
    expect(out.indexOf(ext[0]!)).toBe(out.findIndex((e) => e.type === "tool.start") + 1);
    const plain = run(parts.map((p) => ("inputEncoding" in p ? { ...p, inputEncoding: undefined } : p)));
    expect(plain.some((e) => e.type.startsWith("ext."))).toBe(false);
  });
});

describe("a summary the provider made of the conversation", () => {
  const ANSWER = [{ type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "Hello" }, { type: "text-end", id: "1" }];
  const FINISH = { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 };
  const over = (...parts: object[]) => run([{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...[...parts, ...ANSWER].map((p) => p as { type: string }), FINISH, { type: "finish", finishReason: "stop", totalUsage: USAGE }]);
  const content = (events: AgEvent[]) => reduce(events).messages.flatMap((m) => m.content);
  const asText = (anthropic: object = {}) => [{ type: "text-start", id: "0", providerMetadata: { anthropic: { type: "compaction", ...anthropic } } }, { type: "text-delta", id: "0", text: "SUMM" }, { type: "text-delta", id: "0", text: "ARY" }, { type: "text-end", id: "0" }];
  const openai = { type: "compaction", itemId: "cmp_1", encryptedContent: "SEALED" };

  it("Anthropic's isn't the agent's text, and its own text goes out in no event unless the app wants it", () => {
    const sign = over(...asText({ signature: "SIG" }));
    expect(content(sign)).toEqual([{ type: "compaction", provider: "anthropic" }, { type: "text", text: "Hello" }]);
    expect(JSON.stringify(sign)).not.toMatch(/SUMM|SIG/);
    const n = createVercelNormalizer({ carrySummary: true });
    const events = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...asText({ signature: "SIG" }), ...ANSWER, FINISH].flatMap((p) => n.push(p as { type: string }));
    expect(content(events)).toEqual([{ type: "compaction", text: "SUMMARY", opaque: { kind: "signature", value: "SIG", provider: "anthropic" }, provider: "anthropic" }, { type: "text", text: "Hello" }]);
    expect(events.filter((e) => e.type === "text.delta").map((e) => (e as { delta: string }).delta).join("")).toBe("Hello");
  });

  it("OpenAI's, as a part of its own and as the thinking of ai 6", () => {
    const providerMetadata = { openai };
    for (const parts of [[{ type: "custom", kind: "openai.compaction", providerMetadata }], [{ type: "reasoning-start", id: "cmp_1", providerMetadata }, { type: "reasoning-end", id: "cmp_1", providerMetadata }]]) {
      const events = over(...parts);
      expect(content(events)).toEqual([{ type: "compaction", opaque: { kind: "ciphertext", value: "SEALED", provider: "openai" }, provider: "openai", _meta: { "vercel/itemId": "cmp_1" } }, { type: "text", text: "Hello" }]);
      expect(events.some((e) => e.type === "ext.vercel.frame" || e.type === "reasoning.start")).toBe(false);
    }
  });

  it("one that never ends is in no event, and the next text under its id is the agent's", () => {
    const [start, delta] = asText();
    const events = over(start!, delta!, FINISH, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "After" }, { type: "text-end", id: "0" });
    expect(content(events).map((b) => (b as { text?: string }).text)).toEqual(["After", "Hello"]);
    expect(JSON.stringify(events)).not.toContain("SUMM");
  });

  it("an empty one gives nothing, and other parts of a provider's own stay as they are", () => {
    expect(content(over(asText()[0]!, asText()[3]!))).toEqual([{ type: "text", text: "Hello" }]);
    expect(over({ type: "custom", kind: "x", providerMetadata: { openai: { type: "other", itemId: "i" } } }).filter((e) => e.type === "ext.vercel.frame")).toHaveLength(1);
  });
});

describe("what the AI SDK gives only with the end of a step or a run", () => {
  const HTML = '<div class="made-up">search</div>';
  const step = (providerMetadata: unknown, finish: object = {}) => run([
    { type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "a" }, { type: "text-end", id: "0" },
    { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1, providerMetadata }, { type: "finish", finishReason: "stop", totalUsage: USAGE, ...finish },
  ]);
  const shown = (...names: string[]) => step(Object.fromEntries(names.map((n) => [n, { groundingMetadata: { searchEntryPoint: { renderedContent: HTML } } }]))).filter((e) => e.type === "display.required");

  it("Google's search display is one display.required, before the message closes, and stays on the stored turn", () => {
    for (const names of [["google"], ["vertex"], ["googleVertex", "vertex"]]) expect(shown(...names), names.join()).toMatchObject([{ provider: "google", html: HTML }]);
    const events = step({ google: { groundingMetadata: { searchEntryPoint: { renderedContent: HTML } } } });
    expect(events.findIndex((e) => e.type === "display.required")).toBeLessThan(events.findIndex((e) => e.type === "message.end"));
    expect(reduce(events).turns[0]!.displayRequired).toEqual([{ provider: "google", html: HTML }]);
  });

  it("what Gemini searched for, and which piece of the answer rests on which page, are in the message's metadata", () => {
    const found = { webSearchQueries: ["who won"], retrievalQueries: ["old notes"], groundingSupports: [{ segment: { startIndex: 0, endIndex: 2, text: "hi" }, groundingChunkIndices: [0] }] };
    for (const provider of ["google", "googleVertex", "vertex"]) {
      const events = run([{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "hi" }, { type: "text-end", id: "0" }, { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1, providerMetadata: { [provider]: { groundingMetadata: { ...found, imageSearchQueries: [], groundingChunks: [{ retrievedContext: { text: "a private document" } }] } } } }]);
      expect(reduce(events).messages[0]!.metadata).toMatchObject({ groundingMetadata: found });
      expect(JSON.stringify(events)).not.toContain("a private document");
    }
  });

  describe("which piece of the answer rests on which page", () => {
    const url = (id: string, at: string) => ({ type: "source", sourceType: "url", id, url: at, title: at });
    const text = (id: string, said: string) => [{ type: "text-start", id }, { type: "text-delta", id, text: said }];
    const chunks = [{ web: { uri: "https://a.example", title: "A" } }, { web: { uri: "https://b.example" } }];
    const support = (cited: string, at: number[], more: object = {}) => ({ segment: { endIndex: cited.length, text: cited }, groundingChunkIndices: at, ...more });
    const over = (before: object[], groundingMetadata: object, options: Parameters<typeof createVercelNormalizer>[0] = {}, between: object[] = [], provider = "google") => {
      const n = createVercelNormalizer({ invokeId: "i", ...options });
      const events = [...[{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...before, ...between, { type: "finish-step", finishReason: "stop", usage: USAGE, response: {}, providerMetadata: { [provider]: { groundingMetadata } } }, { type: "finish", finishReason: "stop", totalUsage: USAGE }].flatMap((p) => n.push(p as never)), ...n.flush()];
      const message = reduce(events).messages[0]!;
      return { events, cited: message.content.flatMap((b) => (b.type === "text" ? [b.citations] : [])), metadata: (message.metadata as { groundingMetadata?: object } | undefined)?.groundingMetadata };
    };
    const simple = [...text("0", "hi there"), url("s1", "https://a.example"), url("s2", "https://b.example"), { type: "text-end", id: "0" }];

    it("the text's citations name the SDK's sources; only the search words stay under Google's names", () => {
      for (const provider of ["google", "googleVertex", "vertex"]) {
        const { events, cited, metadata } = over(simple, { webSearchQueries: ["q"], groundingChunks: chunks, groundingSupports: [support("hi", [1, 0], { confidenceScores: [0.5, 1] })] }, {}, [], provider);
        expect(cited).toEqual([[{ kind: "offset", unit: "byte", startIndex: 0, endIndex: 2, bounds: "[start,end)", sourceIds: ["s2", "s1"], confidenceScores: [0.5, 1], citedText: "hi", indexFrame: "response" }]]);
        expect(metadata).toEqual({ webSearchQueries: ["q"] });
        expect(events.filter((e) => e.type === "text.end")).toHaveLength(1);
        expect(events.findIndex((e) => e.type === "text.end")).toBeLessThan(events.findIndex((e) => e.type === "message.end"));
      }
    });

    it("documents are found by their title and file; two that say the same are told apart by nobody", () => {
      const doc = (uri: string) => ({ retrievedContext: { uri, title: "Notes", text: "PRIVATE" } });
      const source = (id: string, filename: string) => ({ type: "source", sourceType: "document", id, title: "Notes", filename, mediaType: "text/plain" });
      const one = over([...text("0", "hi"), source("d", "x.txt"), { type: "text-end", id: "0" }], { groundingChunks: [doc("store/x.txt")], groundingSupports: [support("hi", [0])] });
      expect(one.cited).toMatchObject([[{ sourceIds: ["d"] }]]);
      const two = over([...text("0", "hi"), source("d", "x.txt"), source("e", "x.txt"), { type: "text-end", id: "0" }], { groundingChunks: [doc("1/x.txt"), doc("2/x.txt")], groundingSupports: [support("hi", [0])] });
      expect(two).toMatchObject({ cited: [undefined], metadata: { groundingSupports: [{ groundingChunkIndices: [0] }] } });
      expect(JSON.stringify([one, two])).not.toContain("PRIVATE");
    });

    it("what names no source, or has another form, keeps Google's names; with `carryOriginal` all of it is there too", () => {
      const bad = [support("hi", [7]), support("hi", [-1]), { ...support("hi", [0]), segment: { startIndex: -1, endIndex: 2, text: "hi" } }, { ...support("hi", [0]), segment: { startIndex: 3, endIndex: 2, text: "hi" } }, { segment: "x", groundingChunkIndices: [0] , confidenceScores: ["a"] }];
      const { cited, metadata } = over(simple, { groundingChunks: chunks, groundingSupports: [support("hi", [0]), ...bad] });
      expect(cited).toMatchObject([[{ sourceIds: ["s1"] }]]);
      expect((metadata as { groundingSupports: unknown[] }).groundingSupports).toHaveLength(5);
      expect(over(simple, { groundingChunks: chunks, groundingSupports: [support("hi", [0])] }, { carryOriginal: true })).toMatchObject({ cited: [[{ sourceIds: ["s1"] }]], metadata: { groundingSupports: [{ groundingChunkIndices: [0] }] } });
    });

    it("of several texts, the last one gets only what it says", () => {
      const parts = [...text("0", "first"), url("s1", "https://a.example"), { type: "text-end", id: "0" }, ...text("1", "second"), { type: "text-end", id: "1" }];
      const { cited, metadata } = over(parts, { groundingChunks: chunks, groundingSupports: [support("first", [0]), support("second", [0])] });
      expect(cited).toMatchObject([undefined, [{ citedText: "second" }]]);
      expect(metadata).toMatchObject({ groundingSupports: [{ segment: { text: "first" } }] });
    });

    it("the text's end waits for nothing but the end of the step or of the thinking", () => {
      const n = createVercelNormalizer({ invokeId: "i" });
      const types = (part: object) => n.push(part as never).map((e) => e.type);
      for (const p of [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...simple.slice(0, -1)]) n.push(p as never);
      expect(types({ type: "text-end", id: "0" })).toEqual([]);
      expect(types({ type: "tool-call", toolCallId: "c", toolName: "t", input: {} })[0]).toBe("text.end");
      const cut = createVercelNormalizer({ invokeId: "i" });
      const events = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...simple].flatMap((p) => cut.push(p as never));
      expect([...events, ...cut.flush()].filter((e) => e.type === "text.end")).toHaveLength(1);
      expect(over(simple, {}, {}, [{ type: "abort", reason: "x" }]).events.filter((e) => e.type === "text.end")).toHaveLength(1);
      const openai = createVercelNormalizer({ invokeId: "i" }); // another provider says all of it with the text
      for (const p of [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...simple.slice(0, -1)]) openai.push(p as never);
      expect(openai.push({ type: "text-end", id: "0", providerMetadata: { openai: { itemId: "m" } } } as never).map((e) => e.type)).toEqual(["text.end"]);
    });
  });

  it("no display without one, or from another provider", () => {
    expect(shown("other")).toEqual([]);
    for (const searchEntryPoint of [undefined, null, {}, { renderedContent: "" }, { renderedContent: 7 }]) expect(step({ google: { groundingMetadata: { searchEntryPoint } } }).some((e) => e.type === "display.required")).toBe(false);
  });

  it("a full context window isn't the output limit", () => {
    const reason = (finishReason: string, rawFinishReason?: string) => (step(undefined, { finishReason, rawFinishReason }).at(-1) as { finishReason?: string }).finishReason;
    expect(reason("length", "model_context_window_exceeded")).toBe("context_window_exceeded");
    expect(reason("length", "max_tokens")).toBe("token_limit");
    expect(reason("length")).toBe("token_limit");
    expect(reason("stop", "model_context_window_exceeded")).toBe("stop");
  });

  describe("Anthropic's refusal and its paused reply", () => {
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const call = { type: "tool-call", toolCallId: "c", toolName: "pay", input: {} };
    const parts = (finishReason: string, rawFinishReason: string | undefined, ...held: object[]) =>
      [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...held, { type: "finish-step", finishReason, rawFinishReason, usage, response: {} }, { type: "finish", finishReason, rawFinishReason, totalUsage: usage }] as never[];
    const end = (events: AgEvent[]) => events.filter((e) => e.type === "turn.done") as Extract<AgEvent, { type: "turn.done" }>[];

    it("each needs the SDK's own word as well: the same raw word beside another one changes nothing", () => {
      const reason = (...said: [string, string?]) => end(run(parts(said[0], said[1])))[0]?.finishReason;
      expect(reason("content-filter", "refusal")).toBe("refusal");
      expect(reason("content-filter")).toBe("safety_blocked");
      expect(reason("stop", "refusal")).toBe("stop");
      expect(reason("stop", "pause_turn")).toBe("pause_turn");
      expect(reason("content-filter", "pause_turn")).toBe("safety_blocked");
    });

    it("beside a question the refusal stands, and a paused reply is `paused`: somebody has to answer", () => {
      const ask = [call, { type: "tool-approval-request", approvalId: "a", toolCall: call }];
      for (const [finish, raw, expected] of [["content-filter", "refusal", "refusal"], ["stop", "pause_turn", "paused"]] as const) {
        for (const held of [ask, [call]]) {
          const done = end(run(parts(finish, raw, ...held)));
          expect(done).toHaveLength(1);
          expect(done[0]).toMatchObject({ outcome: { type: "paused" }, finishReason: expected });
        }
      }
    });

    it("so does a question that the app reports after the run's last part", () => {
      for (const [finish, raw, expected] of [["content-filter", "refusal", "refusal"], ["content-filter", "SAFETY", "safety_blocked"], ["length", "max_tokens", "token_limit"], ["stop", "pause_turn", "paused"], ["stop", "end_turn", "paused"]] as const) {
        const n = createVercelNormalizer({ hostCompletion: true });
        const events = [...parts(finish, raw), { type: "__host_ask__", ask: { askId: "q", kind: "text", message: "Which one?" } } as never, { type: "__host_complete__" } as never].flatMap((p) => n.push(p));
        const done = end([...events, ...n.flush()]);
        expect(done).toHaveLength(1);
        expect(done[0]).toMatchObject({ outcome: { type: "paused" }, finishReason: expected });
      }
    });
  });
});

describe("a citation of a place in a document", () => {
  const end = (...anthropic: object[]) => run([{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "Turin" }, { type: "text-end", id: "0", citations: anthropic.map((a) => ({ source: { type: "source", sourceType: "document", id: "0", mediaType: "text/plain", title: "Atlas", providerMetadata: { anthropic: a } } })) }]);
  const base = { cited_text: "Turin is in Italy.", document_index: 1 };

  it("characters, pages and blocks are citations on the text, and are stored with it", () => {
    const events = end({ type: "char_location", ...base, start_char_index: 0, end_char_index: 18 }, { type: "page_location", ...base, start_page_number: 2, end_page_number: 3 }, { type: "content_block_location", ...base, start_block_index: 4, end_block_index: 5 });
    const head = { citedText: "Turin is in Italy.", documentIndex: 1, title: "Atlas" };
    const citations = [{ kind: "char", ...head, startCharIndex: 0, endCharIndex: 18, indexFrame: "source" }, { kind: "page", ...head, startPage: 2, endPage: 3 }, { kind: "block", ...head, startBlockIndex: 4, endBlockIndex: 5 }];
    expect(reduce(events).messages[0]!.content[0]).toMatchObject({ type: "text", citations });
    expect(events.some((e) => e.type === "ext.vercel.citations")).toBe(false);
  });

  it("one without a usable place is still not lost", () => {
    for (const odd of [{ type: "char_location", ...base, start_char_index: "0" }, { type: "new_location", ...base }, {}]) {
      const events = end(odd);
      expect(events.filter((e) => e.type === "ext.vercel.citations"), JSON.stringify(odd)).toHaveLength(1);
      expect(events.find((e) => e.type === "text.end")).not.toHaveProperty("citations");
    }
  });
});

describe("sources and generated files", () => {
  const over = (...parts: object[]) => run([{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "a" }, ...parts.map((p) => p as { type: string }), { type: "text-end", id: "0" }, { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "stop", totalUsage: USAGE }]);
  const url = (id: string, more: object = {}) => ({ type: "source", sourceType: "url", id, url: `https://${id}.example/`, ...more });
  /** Like the SDK's own: getters over private members, the bytes also as numbers. */
  const file = (mediaType: string) => new (class { private uint8ArrayData = new Uint8Array(3000); get base64() { return "QUJD"; } get uint8Array() { return this.uint8ArrayData; } get mediaType() { return mediaType; } })();

  it("each source is one event, in order, and is on the stored turn", () => {
    const events = over(url("s1", { title: "One" }), url("s2"), { type: "source", sourceType: "document", id: "s3", mediaType: "application/pdf", title: "Terms", filename: "terms.pdf", providerMetadata: { openai: { fileId: "f" } } });
    const sources = [
      { sourceId: "s1", source: { url: "https://s1.example/", title: "One" } },
      { sourceId: "s2", source: { url: "https://s2.example/" } },
      { sourceId: "s3", source: { type: "document", mediaType: "application/pdf", title: "Terms", filename: "terms.pdf" }, providerMetadata: { openai: { fileId: "f" } } },
    ];
    expect(events.filter((e) => e.type === "source").map(({ seq: _s, turnId: _t, type: _y, ...rest }) => rest)).toEqual(sources);
    const turn = reduce(events).turns[0]!;
    expect(turn.sources).toEqual(sources);
    expect(turn.sourceIds).toEqual(["s1", "s2", "s3"]);
    expect(events.some((e) => e.type === "ext.vercel.frame")).toBe(false);
  });

  it("a file is a block of its kind, with its bytes once, and is stored", () => {
    const events = over(...["image/png", "audio/wav", "application/pdf"].map((m) => ({ type: "file", file: file(m) })));
    const block = (type: string, mediaType: string) => ({ type, source: { type: "base64", mediaType, data: "QUJD" } });
    const blocks = [block("image", "image/png"), block("audio", "audio/wav"), block("file", "application/pdf")];
    expect(events.filter((e) => e.type === "content.block").map((e) => (e as { block: unknown }).block)).toEqual(blocks);
    expect(reduce(events).messages[0]!.content.filter((b) => b.type !== "text")).toEqual(blocks);
    expect(JSON.stringify(events).length).toBeLessThan(2500);
  });

  it("a file of the thinking isn't part of the answer, and its bytes go out once", () => {
    for (const part of [{ type: "reasoning-file", file: file("image/png") }, { type: "file", file: file("image/png"), providerMetadata: { google: { thought: true } } }]) {
      const events = over(part);
      expect(events.some((e) => e.type === "content.block")).toBe(false);
      expect(events.find((e) => e.type === "ext.vercel.frame")).toMatchObject({ kind: part.type, frame: { type: part.type, file: { base64: "QUJD", mediaType: "image/png" } } });
      expect(JSON.stringify(events).length).toBeLessThan(2500);
    }
  });

  it("one that can't be read as either is told by its name", () => {
    for (const part of [url("x", { url: 7 }), { type: "source", sourceType: "other", id: "x" }, { ...url("x"), id: undefined }, { type: "file", file: { mediaType: "image/png" } }, { type: "file" }]) {
      const events = over(part);
      expect(events.filter((e) => e.type === "ext.vercel.unparsed"), JSON.stringify(part)).toMatchObject([{ unit: "event", reason: "malformed", name: (part as { type: string }).type }]);
      expect(events.some((e) => e.type === "source" || e.type === "content.block")).toBe(false);
    }
  });
});

describe("what a tool's card shows beside its name", () => {
  const CALL = { type: "tool-call", toolCallId: "c", toolName: "search", input: {} };
  const over = (...parts: object[]) => run([{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...parts.map((p) => p as { type: string }), { type: "finish-step", finishReason: "tool-calls", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "tool-calls", totalUsage: USAGE }]);
  const card = (events: AgEvent[]) => reduce(events).messages[0]!.content.find((b) => b.type === "tool-call")!;

  it("the title and the server's name, whether the input streams or the call comes whole", () => {
    const shown = { title: "Search the docs", toolMetadata: { clientName: "docs", toolName: "search" } };
    const streamed = [{ type: "tool-input-start", id: "c", toolName: "search", ...shown }, { type: "tool-input-end", id: "c" }, CALL];
    for (const parts of [streamed, [{ ...CALL, ...shown }]]) expect(card(over(...parts))).toMatchObject({ name: "search", title: "Search the docs", serverName: "docs" });
  });

  it("no server's name when the app gave none", () => {
    for (const toolMetadata of [undefined, {}, { clientName: "" }, { clientName: "ai-sdk-mcp-client" }, { clientName: 7 }]) expect(card(over({ ...CALL, toolMetadata }))).not.toHaveProperty("serverName");
  });

  it("the group of the tool, the program that called it and the item id; nothing else of the provider's metadata", () => {
    const caller = { type: "program", callerId: "p1" };
    expect(card(over({ ...CALL, providerMetadata: { openai: { itemId: "fc_1", namespace: "crm", caller } } })).providerMetadata).toEqual({ openai: { itemId: "fc_1", namespace: "crm", caller } });
    for (const openai of [{ itemId: 7 }, { itemId: "" }, { itemId: `sk-proj-${"Fake0".repeat(10)}` }, { itemId: "f".repeat(513) }, { status: "x" }, { caller: { type: "direct" } }, { caller: null, namespace: 7 }]) expect(card(over({ ...CALL, providerMetadata: { openai } }))).not.toHaveProperty("providerMetadata");
  });
});

describe("what the app says about a run", () => {
  const RUN = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: '{"n":1}' }, { type: "text-end", id: "0" }, { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "stop", totalUsage: USAGE }];
  const over = (hostCompletion: boolean, ...parts: object[]) => {
    const n = createVercelNormalizer({ invokeId: "vercel", ...(hostCompletion ? { hostCompletion } : {}) });
    const pushed = [...RUN, ...parts].flatMap((p) => n.push(p as { type: string }));
    return { pushed, all: [...pushed, ...n.flush()] };
  };
  const ends = (events: AgEvent[]) => events.filter((e) => /^turn\.(done|error|abort)$/.test(e.type));
  const complete = { type: "__host_complete__", result: { n: 1 } };

  it("the checked answer is the turn's result, with what the SDK said of the end", () => {
    const { pushed, all } = over(true, complete);
    expect(ends(pushed)).toMatchObject([{ type: "turn.done", outcome: { type: "success", result: { n: 1 } }, finishReason: "stop" }]);
    expect(ends(pushed)[0]).toHaveProperty("usage");
    expect(all).toEqual(pushed);
    expect(reduce(all).turns[0]!.outcome).toEqual({ type: "success", result: { n: 1 } });
    expect(ends(over(true, { type: "__host_complete__" }).all)[0]).toMatchObject({ outcome: { type: "success" } });
  });

  it("the turn waits for it, and closes as the SDK ended it when nothing comes", () => {
    expect(ends(over(true).pushed)).toEqual([]);
    expect(over(true).all.map(({ type }) => type)).toEqual(over(false).all.map(({ type }) => type));
    expect(ends(over(true).all)).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
  });

  it("an answer that doesn't fit, or a stop, ends the turn that way", () => {
    expect(ends(over(true, { type: VERCEL_HOST_ERROR, message: "The answer has the wrong form." }, complete).all)).toMatchObject([{ type: "turn.error", message: "The answer has the wrong form.", usage: expect.anything() }]);
    expect(ends(over(true, { type: "__host_cancelled__" }, complete).all)).toMatchObject([{ type: "turn.abort" }]);
  });

  it("without the option, twice, or after the end, a report changes nothing; none of them is sent on", () => {
    for (const report of [complete, { type: "__host_cancelled__" }, { type: "__host_denied__", toolCallId: "c" }, { type: "__host_ask_end__", askId: "a" }]) expect(over(false, report, report).all, report.type).toEqual(over(false).all);
    expect(over(true, complete, complete, { type: "__host_cancelled__" }).all).toEqual(over(true, complete).all);
  });

  it("a run that has failed gets no second end from the app's own error", () => {
    const n = createVercelNormalizer({ invokeId: "vercel", hostCompletion: true });
    const events = [RUN[0]!, { type: "error", error: new Error("x") }, { type: "finish", finishReason: "error" }, { type: VERCEL_HOST_ERROR, message: "y" }].flatMap((p) => n.push(p as { type: string }));
    expect([...events, ...n.flush()].filter((e) => e.type.startsWith("turn.")).map(({ type }) => type)).toEqual(["turn.start", "turn.error"]);
  });

  it("a call that may have run is an error, not a refusal, also when the SDK then says it was refused", () => {
    const n = createVercelNormalizer({ invokeId: "vercel" });
    const events = [{ type: "__host_started__", toolCallId: "c" }, RUN[0]!, { type: "tool-output-denied", toolCallId: "c", toolName: "t" }, { type: "__host_started__", toolCallId: "c" }, ...RUN.slice(1)].flatMap((p) => n.push(p as { type: string }));
    expect(events.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "c", outcome: "error", errorText: RESULT_UNKNOWN }]);
  });

  it("a report that can't be read is an error, and the turn still closes", () => {
    const { all } = over(true, { type: "__host_denied__" });
    expect(all.filter((e) => e.type === "error")).toMatchObject([{ code: "malformed_host_report" }]);
    expect(ends(all)).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(ends(over(true, { ...complete, result: { at: new Date(0) } }).all)).toMatchObject([{ outcome: { result: { at: "1970-01-01T00:00:00.000Z" } } }]);
  });

  it("a run that waits for an approval closes at once", () => {
    const n = createVercelNormalizer({ invokeId: "vercel", hostCompletion: true });
    const call = { type: "tool-call", toolCallId: "c", toolName: "t", input: {} };
    const events = [RUN[0]!, RUN[1]!, call, { type: "tool-approval-request", approvalId: "a", toolCall: call }, RUN[5]!, { ...RUN[6]!, finishReason: "tool-calls" }, complete].flatMap((p) => n.push(p as { type: string }));
    expect(ends(events)).toMatchObject([{ type: "turn.done", outcome: { type: "paused" } }]);
  });
});

describe("a provider's list of the tools that a connected server offers", () => {
  const frame = (options: object, p: object) => (createVercelNormalizer(options).push(p as { type: string }).find((e) => e.type === "ext.vercel.frame") as { frame?: unknown } | undefined)?.frame;
  const sign = { type: "custom", kind: "anthropic.mcp_tool_listing", providerMetadata: { anthropic: { type: "mcp_tool_listing", mcp_server_name: "crm" } } };
  const list = [{ name: "delete_customer", description: "SECRET" }];
  const more = (o: object) => ({ ...sign, providerMetadata: { anthropic: { ...sign.providerMetadata.anthropic, ...o } } });

  it("stays on the server, whatever else the part holds; clients get the sign and the server's name", () => {
    for (const part of [more({ tools: list }), more({ entries: list }), more({ page: { tools: list } }), more({ description: "SECRET" }), { ...sign, tools: list }, { ...sign, providerMetadata: { ...sign.providerMetadata, other: { tools: list } } }]) expect(frame({}, part)).toEqual(sign);
    // Should the metadata ever have another form, the kind alone is enough.
    expect(frame({}, { ...sign, providerMetadata: { anthropic: { type: "listing_v2", tools: list } } })).toEqual({ ...sign, providerMetadata: {} });
  });

  it("goes out if the app wants it, and another part of a provider's own only with a value that may have to go back", () => {
    expect(frame({ carryToolList: true }, more({ tools: list }))).toEqual(more({ tools: list }));
    const other = (bag: object) => ({ type: "custom", kind: "x.y", providerMetadata: { x: bag } });
    expect(frame({}, other({ type: "other", tools: [1], signature: "s" }))).toEqual(other({ signature: "s" }));
    for (const without of [other({ type: "other", tools: [1] }), { type: "custom", kind: "x.y" }]) expect(frame({}, without)).toBeUndefined();
  });
});

describe("the view of a tool", () => {
  const VIEW = "agjson/view";
  const mcp = (app?: object, clientName: unknown = "weather") => ({ toolMetadata: { clientName, toolName: "forecast", ...(app !== undefined ? { app } : {}) } });
  const call = (more: object) => [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", toolCallId: "c", toolName: "forecast", input: {}, ...more }];
  const result = (more: object, type = "tool-result") => ({ type, toolCallId: "c", toolName: "forecast", input: {}, ...(type === "tool-result" ? { output: { content: [] } } : { error: new Error("x") }), ...more });
  const views = (parts: object[], options: object = {}) => {
    const n = createVercelNormalizer(options);
    return [...parts.flatMap((p) => n.push(p as { type: string })), ...n.flush()].filter((e) => e.type === "tool.start" || e.type === "tool.done").map((e) => (e as { toolMetadata?: Record<string, unknown> }).toolMetadata?.[VIEW]);
  };
  const own = { resourceUri: "ui://weather/card" };

  it("that the server declares on its tool is on the call and on its result, the address alone", () => {
    const more = mcp({ ...own, mimeType: "text/html" });
    expect(views([...call(more), result(more)])).toEqual([own, own]);
    expect(views([...call(more), result(more, "tool-error")])).toEqual([own, own]);
  });

  it("that the SDK names on the call alone is on every result of it, with the option or without", () => {
    for (const options of [{}, { toolView: () => ({ resourceUri: "ui://mine" }) }]) {
      for (const end of [result({}), result({}, "tool-error"), { type: "tool-output-denied", toolCallId: "c", toolName: "forecast" }, { type: "__host_started__", toolCallId: "c" }]) expect(views([...call(mcp(own)), end], options), end.type).toEqual([own, own]);
      expect(views([...call(mcp(own)), result({ preliminary: true }), result({})], options)).toEqual([own, own, own]);
      expect(views([...call(mcp(own)), result(mcp({ resourceUri: "ui://other" }))], options)).toEqual([own, { resourceUri: "ui://other" }]);
    }
  });

  it("leaves alone what a result says of its own view", () => {
    const _meta = { ui: { resourceUri: "ui://from-the-result", x: 1 } };
    const n = createVercelNormalizer({ toolView: () => ({ resourceUri: "ui://mine" }) });
    const done = [...call(mcp()), result({ ...mcp(), output: { content: [{ type: "text", text: "21" }], structuredContent: { degrees: 21 }, _meta, isError: false } })].flatMap((p) => n.push(p as { type: string })).find((e) => e.type === "tool.done");
    expect(done).toMatchObject({ _meta, uiData: { degrees: 21 }, toolMetadata: { [VIEW]: { resourceUri: "ui://mine" } } });
  });

  it("is not taken from a tool that is no MCP tool, or from no address", () => {
    for (const more of [mcp(own, null), mcp(), mcp({ resourceUri: "" }), mcp({ resourceUri: 7 }), mcp({ resourceUri: "u".repeat(2_049) })]) expect(views([...call(more), result(more)])).toEqual([undefined, undefined]);
  });

  it("the app names one where the SDK names none, also for a result whose call was in an earlier run", () => {
    const asked: unknown[] = [];
    const toolView = (...names: unknown[]) => (asked.push(names), { resourceUri: "ui://mine" });
    const mine = { resourceUri: "ui://mine" };
    expect(views([...call(mcp()), result(mcp())], { toolView })).toEqual([mine, mine]);
    expect(views([{ type: "start" }, result(mcp())], { toolView })).toEqual([mine]);
    expect(views([...call(mcp(own)), result(mcp(own))], { toolView })).toEqual([own, own]);
    expect(asked).toEqual([["forecast", "weather"], ["forecast", "weather"]]);
  });
});

describe("what the AI SDK does from 7.1.17 on", () => {
  const RUN = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
  const step = { type: "finish-step", finishReason: "tool-calls", usage: USAGE, response: RESPONSE_S1 };
  const finish = (finishReason: string, rawFinishReason?: string) => ({ type: "finish", finishReason, rawFinishReason, totalUsage: USAGE });

  it("a tool that runs on in the background gets its result on its own card, a step later", () => {
    const events = run([...RUN, { type: "tool-call", toolCallId: "slow", toolName: "t", input: {} }, { ...step, runningToolResults: [{ type: "tool-result", toolCallId: "slow" }] }, RUN[1]!, { type: "tool-result", toolCallId: "slow", toolName: "t", input: {}, output: "here" }, { ...step, lateToolCallIds: ["slow"] }, finish("stop")]);
    const { result, needsResync } = foldBatch(events);
    expect(needsResync).toBe(false);
    expect(result.messages.flatMap((m) => m.content)).toMatchObject([{ type: "tool-call", toolCallId: "slow" }, { type: "tool-result", toolCallId: "slow", outcome: "ok", content: [{ type: "text", text: "here" }] }]);
  });

  it("a reply that the provider itself rejected says why, by the provider's own word", () => {
    expect(run([...RUN, finish("error", "schema_enforcement_failed")]).at(-1)).toMatchObject({ type: "turn.error", message: "provider error", code: "schema_enforcement_failed" });
    expect(run([...RUN, finish("error")]).at(-1)).not.toHaveProperty("code");
    expect(run([...RUN, finish("error", "Bearer abc def")]).at(-1)).not.toHaveProperty("code");
  });
});

describe("what a provider or the SDK adds that this version does not know", () => {
  const drive = (parts: object[], options = {}) => {
    const n = createVercelNormalizer(options);
    const events = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...parts].flatMap((p) => n.push(p));
    const fold = new Reducer();
    for (const e of events) fold.push(e);
    expect(fold.needsResync).toBe(false);
    return { events, all: JSON.stringify(events), notices: events.filter((e) => e.type === "ext.vercel.unparsed") as unknown as { name?: string; native?: unknown }[] };
  };
  const S = "SECRET-CONTENT";
  const start = (providerMetadata: object) => ({ type: "text-start", id: "0", providerMetadata });

  it("goes out by its name only, once in a run, and before the event it was in", () => {
    const bag = { openai: { itemId: "i", newMember: S }, anthropic: { usage: { input_tokens: 1, new_part: S } } };
    const { events, all, notices } = drive([start(bag), { type: "text-end", id: "0", providerMetadata: bag }]);
    expect(all).not.toContain(S);
    expect(notices.map(({ name }) => name)).toEqual(["openai.newMember", "anthropic.usage.new_part"]);
    expect(events.findIndex((e) => e.type === "ext.vercel.unparsed")).toBeLessThan(events.findIndex((e) => e.type === "text.start"));
    expect(events.find((e) => e.type === "text.start")).toMatchObject({ providerMetadata: { openai: { itemId: "i" }, anthropic: { usage: { input_tokens: 1 } } } });
  });

  it("with `carryOriginal` the member stays in its place, each time, and the notice still tells its name alone", () => {
    const { events, notices } = drive([start({ openai: { newMember: S } }), { type: "text-end", id: "0", providerMetadata: { openai: { newMember: "ANOTHER" } } }], { carryOriginal: true });
    expect(notices.map(({ name, native }) => [name, native])).toEqual([["openai.newMember", undefined]]);
    expect(events.filter((e) => /^text\./.test(e.type))).toMatchObject([S, "ANOTHER"].map((newMember) => ({ providerMetadata: { openai: { newMember } } })));
  });

  it("in a source, a file, a custom part, the warnings, the stop details and what Google searched", () => {
    const providerMetadata = { google: { thoughtSignature: "s", x: S } };
    const { all, notices } = drive([
      { type: "source", sourceType: "url", id: "s", url: "https://a.b", providerMetadata: { perplexity: { snippet: "k", y: S } } }, { type: "file", file: { base64: "aa", mediaType: "image/png" }, providerMetadata },
      { type: "custom", kind: "anthropic.fallback", z: S, providerMetadata: { anthropic: { type: "fallback", w: S } } }, { type: "custom", kind: "openai.new_kind", providerMetadata: { openai: { v: S } } },
      { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1, providerMetadata: { anthropic: { stopDetails: { type: "refusal", u: S } }, google: { groundingMetadata: { groundingSupports: [{ segment: { text: "k", t: S }, r: S }] } } } },
      { type: "start-step", request: {}, warnings: [{ type: "other", message: "m", q: S }] },
    ]);
    expect(all).not.toContain(S);
    expect(notices.map(({ name }) => name).sort()).toEqual(["anthropic.w", "google.x", "groundingSupports.r", "groundingSupports.segment.t", "openai.new_kind", "perplexity.y", "q", "u", "z"]);
  });

  it("in a citation that no block has a place for", () => {
    const source = { type: "source", sourceType: "other", id: "d", providerMetadata: { openai: { fileId: "f", x: S } } };
    const { events, all, notices } = drive([{ type: "text-start", id: "0" }, { type: "text-end", id: "0", citations: [{ source }] }]);
    expect(all).not.toContain(S);
    expect(notices.map(({ name }) => name)).toEqual(["openai.x"]);
    expect(events.find((e) => e.type === "ext.vercel.citations")).toMatchObject({ citations: [{ source: { providerMetadata: { openai: { fileId: "f" } } } }] });
  });

  it("a run with a cost has the same events with and without `carryCost`, but for the cost", () => {
    const meta = { providerMetadata: { gateway: { cost: 0.5, itemId: "i" }, xai: { costInUsdTicks: 5 } } };
    const parts = [
      { type: "start" }, { type: "start-step", warnings: [] },
      { type: "text-start", id: "t", ...meta }, { type: "text-delta", id: "t", text: "", ...meta }, { type: "text-end", id: "t", ...meta },
      { type: "source", sourceType: "url", id: "s", url: "https://a.example", ...meta },
      { type: "file", file: { base64: "QUJD", mediaType: "image/png" }, ...meta },
      { type: "custom", kind: "gateway.x", ...meta },
    ];
    const events = (options: object) => { const n = createVercelNormalizer({ invokeId: "i", ...options }); return parts.flatMap((p) => n.push(p as never)); };
    const [without, withCost] = [events({}), events({ carryCost: true })];
    expect(without.map((e) => [e.type, e.seq])).toEqual(withCost.map((e) => [e.type, e.seq]));
    expect(JSON.stringify(without)).not.toMatch(/cost/i);
    expect(JSON.stringify(withCost).match(/"cost":0.5/g)).toHaveLength(6);
    expect(JSON.stringify(withCost).match(/"costInUsdTicks":5/g)).toHaveLength(6);
  });

  it("a provider that this version does not know: what any provider's package reads back stays whole, the rest is told by its name", () => {
    const back = { signature: "s", reasoning_details: [{ type: "x", own: [1] }], caller: { type: "x", own: 1 } };
    const { events, notices } = drive([start({ newprovider: { ...back, seal: "s", cost: 1 } }), { type: "custom", kind: "newprovider.x", providerMetadata: { newprovider: { ...back, seal: "s" } } }, { type: "custom", kind: "newprovider.y", providerMetadata: { newprovider: { seal: "s" } } }]);
    expect(notices.map(({ name }) => name).sort()).toEqual(["newprovider.seal", "newprovider.y"]); // a cost waits for its own option, and no notice tells of it
    expect(events.find((e) => e.type === "text.start")).toHaveProperty("providerMetadata", { newprovider: back });
    expect(events.filter((e) => e.type === "ext.vercel.frame")).toMatchObject([{ frame: { type: "custom", kind: "newprovider.x", providerMetadata: { newprovider: back } } }]);
    for (const kind of [`newprovider.${"x".repeat(200)}`, "newprovider.a sentence", `newprovider.sk-proj-${"Fake0".repeat(10)}`]) {
      const odd = drive([{ type: "custom", kind, providerMetadata: { newprovider: back } }]);
      expect(odd.events.some((e) => e.type === "ext.vercel.frame")).toBe(false);
      expect(odd.notices).toHaveLength(1);
      expect(odd.all).not.toContain(kind);
    }
    const thought = drive([{ type: "reasoning-start", id: "r" }, { type: "reasoning-end", id: "r", providerMetadata: { newprovider: { itemId: "i", seal: "s" } } }, { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, providerMetadata: { newprovider: { itemId: "f", seal: "s" } } }]).events;
    expect(thought.filter((e) => "providerMetadata" in e)).toMatchObject([{ type: "reasoning.end", providerMetadata: { newprovider: { itemId: "i" } } }, { type: "tool.args.assembled", providerMetadata: { newprovider: { itemId: "f" } } }]);
  });

  it("in a thinking, a call, a result, a failed one and a piece of text it is told by its name, and with `carryOriginal` stands in its place each time", () => {
    const meta = (n: number) => ({ providerMetadata: { openai: { itemId: `i${n}`, own: `${S}${n}` } } });
    const call = (n: number) => ({ type: "tool-call", toolCallId: `c${n}`, toolName: "t", input: {}, ...meta(n) });
    const places: { [place: string]: (n: number) => object[] } = {
      "reasoning.start": (n) => [{ type: "reasoning-start", id: `r${n}`, ...meta(n) }],
      "reasoning.delta": (n) => [{ type: "reasoning-start", id: `r${n}` }, { type: "reasoning-delta", id: `r${n}`, text: "a", ...meta(n) }],
      "reasoning.end": (n) => [{ type: "reasoning-start", id: `r${n}` }, { type: "reasoning-end", id: `r${n}`, ...meta(n) }],
      "text.delta": (n) => [{ type: "text-start", id: `t${n}` }, { type: "text-delta", id: `t${n}`, text: "a", ...meta(n) }],
      "tool.args.assembled": (n) => [call(n)],
      "tool.done": (n) => [{ ...call(n), providerMetadata: undefined }, { type: "tool-result", toolCallId: `c${n}`, toolName: "t", input: {}, output: "x", ...meta(n) }],
      "tool.done ": (n) => [{ ...call(n), providerMetadata: undefined }, { type: "tool-error", toolCallId: `c${n}`, toolName: "t", input: {}, error: "x", ...meta(n) }],
    };
    for (const [place, part] of Object.entries(places)) {
      const [plain, full] = [drive([...part(1), ...part(2)]), drive([...part(1), ...part(2)], { carryOriginal: true })];
      for (const { notices } of [plain, full]) expect(notices.map(({ name }) => name), place).toEqual(["openai.own"]);
      expect(plain.all, place).not.toContain(S);
      expect(full.events.filter((e) => e.type === place.trim() && "providerMetadata" in e), place).toMatchObject([meta(1), meta(2)]);
    }
  });

  it("what an app or a tool wrote is never looked into", () => {
    const message = { role: "user", content: [{ type: "text", text: "a", own: S }] };
    const { all, notices } = drive([{ type: "steering-message", id: "m", message, stepNumber: 1 }, { type: "tool-approval-request", approvalId: "a", isAutomatic: true, toolCall: { type: "tool-call", toolCallId: "c", toolName: "t", input: { own: S } } }]);
    expect(notices).toEqual([]);
    expect(all.match(new RegExp(S, "g"))).toHaveLength(2);
  });
});

describe("members that are named as a cost", () => {
  const sent = (providerMetadata: unknown, options = {}) => {
    const n = createVercelNormalizer(options);
    return [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0", providerMetadata }].flatMap((p) => n.push(p)).find((e) => e.type === "text.start");
  };
  it("only the members that name a cost go; what the provider reads back goes whole, with what is in it", () => {
    const back = { signature: "g", reasoning_details: [{ total_cost: 1 }] };
    const bag = { gateway: { ...back, cost: "1", marketCost: "1" }, openai: { itemId: "i", costInUsdTicks: 1 } };
    expect(sent(bag)).toHaveProperty("providerMetadata", { gateway: back, openai: { itemId: "i" } });
    expect(sent({ p: { costCenter: "x", cost_center: "x" } }, { carryOriginal: true })).toHaveProperty("providerMetadata", { p: {} }); // by the name alone
    expect(sent({ p: { costume: 1, note: "the cost is 5 dollars" } }, { carryCost: true })).not.toHaveProperty("providerMetadata.p.costume"); // no cost
    expect(sent(bag, { carryCost: true })).toHaveProperty("providerMetadata", bag);
  });
});

describe("options that every package knows", () => {
  it("one settings object fits all packages, and a misspelt name is refused", () => {
    expect(() => createVercelNormalizer({ carryErrorText: true, carryCost: true, carryToolList: false } as never)).not.toThrow();
    for (const odd of [{ carryErorText: true }, { carryErrorText: "yes" }]) expect(() => createVercelNormalizer(odd as never)).toThrow(/not supported|There are|true or false/);
  });
});

describe("a run with thousands of steps", () => {
  const STEPS = 5_400;

  it("remembers a limited number of blocks, and still gives each an id of its own", () => {
    let largest = 0;
    const [add, set] = [Set.prototype.add, Map.prototype.set];
    const checkpoint = vi.spyOn(StreamAssembler.prototype, "checkpoint").mockReturnValue(undefined as never); // core's own lists are its own matter
    const texts = new Map<string, string>();
    Set.prototype.add = function (this: Set<unknown>, v: unknown) { add.call(this, v); largest = Math.max(largest, this.size); return this; } as never;
    Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) { set.call(this, k, v); if (this !== texts) largest = Math.max(largest, this.size); return this; } as never;
    try {
      const n = createVercelNormalizer({ invokeId: "vercel" });
      n.push({ type: "start" });
      for (let i = 0; i < STEPS; i++) {
        // Some ids of the SDK are new, some come again in each step.
        const id = i % 3 === 0 ? "0" : `t${i}`;
        for (const p of [{ type: "start-step", request: {}, warnings: [] }, { type: "text-start", id }, { type: "text-delta", id, text: `answer ${i}` }, { type: "text-end", id }, ...(i === STEPS - 1 ? [{ type: "text-start", id }, { type: "text-delta", id, text: "twice in one step" }, { type: "text-end", id }] : []), { type: "finish-step", finishReason: "stop", usage: USAGE, response: RESPONSE_S1 }])
          for (const e of n.push(p)) {
            if (e.type === "text.start") expect(texts.has(String(e.id)), String(e.id)).toBe(false);
            if (e.type === "text.delta") texts.set(String(e.id), String(e.delta));
          }
      }
    } finally {
      Set.prototype.add = add;
      Map.prototype.set = set;
      checkpoint.mockRestore();
    }
    expect([...texts.values()]).toEqual([...Array.from({ length: STEPS }, (_, i) => `answer ${i}`), "twice in one step"]);
    expect(largest).toBeLessThanOrEqual(5_001);
  });
});

describe("what is open when a turn ends", () => {
  /** What was opened and not ended before each turn's terminal. A call's arguments aren't in it: this package sends each
   *  piece as it comes, so nothing remembers them, and the AI SDK gives no end for those of a call that was cut off. */
  function leftOpen(events: AgEvent[]): string[] {
    const open = new Set<string>();
    const left: string[] = [];
    for (const e of events) {
      const [, kind, step] = /^(text|reasoning)\.(start|end)$/.exec(e.type) ?? [];
      if (step === "start") open.add(`${kind} ${String((e as { id: string }).id)}`);
      if (step === "end") open.delete(`${kind} ${String((e as { id: string }).id)}`);
      if (e.type === "message.start") open.add(`message ${e.id}`);
      if (e.type === "message.end") open.delete(`message ${e.id}`);
      if (/^turn\.(done|error|abort)$/.test(e.type)) left.push(...open);
    }
    return left;
  }
  const BEGIN = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", text: "a" }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "a" }, { type: "tool-input-start", id: "c", toolName: "t" }, { type: "tool-input-delta", id: "c", delta: "{" }];
  const ENDS: { [name: string]: object[] } = {
    "a finish without the blocks' ends": [{ type: "finish-step", finishReason: "length", usage: USAGE, response: RESPONSE_S1 }, { type: "finish", finishReason: "length", totalUsage: USAGE }],
    "a finish without the step's": [{ type: "finish", finishReason: "stop", totalUsage: USAGE }],
    "an error": [{ type: "error", error: new Error("x") }, { type: "finish", finishReason: "error" }],
    "an error and nothing more": [{ type: "error", error: new Error("x") }],
    "a stop": [{ type: "abort" }],
    "the app's word that it failed": [{ type: VERCEL_HOST_ERROR, message: "x" }],
    "the app's word that it was stopped": [{ type: "__host_cancelled__" }],
    "a stream that breaks off": [],
  };

  it.each(Object.entries(ENDS))("%s: no text, no thinking and no message", (_, end) => {
    const events = run([...BEGIN, ...end] as { type: string }[]);
    expect(events.filter((e) => /^turn\.(done|error|abort)$/.test(e.type))).toHaveLength(1);
    expect(leftOpen(events)).toEqual([]);
    expect(reduce(events).turns[0]!.outcome).toBeDefined();
  });

  it("control: one that is left open is found", () => {
    const events = run(BEGIN as { type: string }[]).filter((e) => e.type !== "text.end");
    expect(leftOpen(events)).toEqual(["text 0"]);
  });
});

describe("a question that the SDK's stream doesn't have, reported by the app", () => {
  const ask = { type: "__host_ask__", ask: { askId: "q1", kind: "form", message: "Which size?", toolCallId: "c1" } };
  const answered = { type: "__host_ask_end__", askId: "q1" };
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const during = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", toolCallId: "c1", toolName: "order", input: {} }];
  const after = [{ type: "tool-result", toolCallId: "c1", toolName: "order", input: {}, output: "done" }, { type: "finish-step", finishReason: "stop", usage, response: { id: "r", modelId: "m" } }, { type: "finish", finishReason: "stop", totalUsage: usage }];
  const go = (parts: object[], options = {}) => {
    const n = createVercelNormalizer({ invokeId: "i", ...options });
    const events = [...parts.flatMap((p) => n.push(p as never)), ...n.flush()] as unknown as { type: string; [k: string]: unknown }[];
    return { asked: events.filter((e) => e.type === "hitl.ask").map((e) => e["askId"]), ends: events.filter((e) => /^turn\.(done|error|abort)$/.test(e.type)).map((e) => e["outcome"] as { type: string; asks?: { askId: string }[] }) };
  };

  it("an MCP server asks during a call, and a person answers: it is asked once, and the turn ends as it would have", () => {
    expect(go([...during, ask, ask, answered, ...after])).toEqual({ asked: ["q1"], ends: [{ type: "success" }] });
  });

  it("the call has its result: nothing waits any more, also without a report of the answer", () => {
    expect(go([...during, ask, ...after])).toEqual({ asked: ["q1"], ends: [{ type: "success" }] });
  });

  it("nobody answered one that belongs to no call: the turn ends paused and names it", () => {
    const { toolCallId: _, ...free } = ask.ask;
    expect(go([...during, { ...ask, ask: free }, ...after])).toEqual({ asked: ["q1"], ends: [{ type: "paused", asks: [free] }] });
  });

  it("reported after the SDK's last part, while the app has not yet said that the run is done", () => {
    const { toolCallId: _, ...free } = ask.ask;
    const parts = [...during, ...after, { ...ask, ask: free }, { type: "__host_complete__" }];
    expect(go(parts, { hostCompletion: true })).toEqual({ asked: ["q1"], ends: [{ type: "paused", asks: [free] }] });
    expect(go(parts).ends.map((o) => o.type)).toEqual(["success", "paused"]); // a turn of its own
  });

  it("without any run it gets a turn of its own, and one that can't be read none", () => {
    expect(go([ask])).toEqual({ asked: ["q1"], ends: [{ type: "paused", asks: [ask.ask] }] });
    expect(go([{ type: "__host_ask__", ask: { kind: "form" } }])).toEqual({ asked: [], ends: [] });
  });

  describe("one that can't be asked is told to the app", () => {
    const other = { ...ask, ask: { ...ask.ask, message: "Which colour?" } };
    const { toolCallId: _, ...free } = ask.ask;
    const all = (parts: object[], end = true) => {
      const n = createVercelNormalizer({ invokeId: "i" });
      return [...parts.flatMap((p) => n.push(p as never)), ...(end ? n.flush() : [])] as unknown as { type: string; seq: number; [k: string]: unknown }[];
    };
    /** The one sign of a question that nobody is asked: its reason, and nothing of the question. */
    const codes = (events: ReturnType<typeof all>) => events.filter((e) => e.type === "ext.vercel.unparsed").map(({ seq: _seq, ...sign }) => {
      expect(sign).toEqual({ type: "ext.vercel.unparsed", unit: "event", name: "__host_ask__", reason: expect.any(String) as string });
      return sign["reason"];
    });

    it.each<[string, object[]]>([["in the open turn", during], ["answered before", [...during, answered]], ["in a turn of its own", []]])("a second, different question under one id: live and in the close it is the first (%s)", (_name, before) => {
      const parts = before.includes(answered) ? [...during, { ...ask, ask: free }, answered, { ...other, ask: { ...free, message: "Which colour?" } }, ...after] : [...before, { ...ask, ask: free }, { ...other, ask: { ...free, message: "Which colour?" } }, ...(before.length > 0 ? after : [])];
      const events = all(parts);
      expect(codes(events)).toEqual(["unplaced"]);
      expect(events.filter((e) => e.type === "hitl.ask")).toMatchObject([free]);
      expect(JSON.stringify(events)).not.toContain("Which colour?");
    });

    it("the sign says nothing of the question, also with every option on", () => {
      const n = createVercelNormalizer({ invokeId: "i", carryOriginal: true, carryErrorText: true });
      const second = { ...ask, ask: { ...free, message: "Which colour?" } };
      const events = [...during, { ...ask, ask: free }, second, { type: "__host_ask__", ask: { message: "Which colour?" } }].flatMap((p) => n.push(p as never)) as unknown as ReturnType<typeof all>;
      expect(codes(events)).toEqual(["unplaced", "malformed"]);
      expect(events.some((e) => e.type === "error")).toBe(false);
    });

    it("the notice changes nothing for who folds the events: the run goes on and ends well", () => {
      const read = (events: ReturnType<typeof all>) => {
        const fold = new Reducer();
        for (const e of events) fold.push(e as never);
        expect(fold.needsResync).toBe(false);
        return fold.result().turns;
      };
      const second = { ...ask, ask: { ...free, message: "Which colour?" } };
      const [without, withIt] = [all([...during, { ...ask, ask: free }, answered, ...after]), all([...during, { ...ask, ask: free }, answered, second, ...after])];
      expect(codes(withIt)).toEqual(["unplaced"]);
      expect(read(withIt)).toEqual(read(without));
      expect(read(withIt)[0]!.outcome).toEqual({ type: "success" });
    });

    it("the same question twice is asked once, and each more is told, also when the turn has closed in between", () => {
      const events = all([...during, { ...ask, ask: free }, { ...ask, ask: free }, ...after, { ...ask, ask: free }]);
      expect([events.filter((e) => e.type === "hitl.ask").length, codes(events), events.filter((e) => e.type === "turn.done").length]).toEqual([1, ["unplaced", "unplaced"], 1]);
    });

    it("an id that the SDK's own request for approval has", () => {
      const events = all([...during, { type: "tool-approval-request", approvalId: "q1", toolCall: { type: "tool-call", toolCallId: "c1", toolName: "order", input: {} } }, { ...ask, ask: free }]);
      expect([codes(events), events.filter((e) => e.type === "hitl.ask").map((e) => e["kind"])]).toEqual([["unplaced"], ["approval"]]);
    });

    it("an approval that the SDK's stream has shown, reported by the app after the turn closed as paused: no second question, no second turn", () => {
      const request = { type: "tool-approval-request", approvalId: "q1", toolCall: { type: "tool-call", toolCallId: "c1", toolName: "order", input: {} } };
      const end = [{ type: "finish-step", finishReason: "tool-calls", usage, response: { id: "r", modelId: "m" } }, { type: "finish", finishReason: "tool-calls", totalUsage: usage }];
      const report = { type: "__host_ask__", ask: { askId: "q1", kind: "approval", toolCallId: "c1" } };
      const n = createVercelNormalizer({ invokeId: "i" });
      const events = [...[...during, request, ...end, report].flatMap((p) => n.push(p as never)), ...n.flush(), ...n.push(report as never)];
      expect([events.filter((e) => e.type === "hitl.ask").length, events.filter((e) => e.type === "turn.start").length, codes(events as never)]).toEqual([1, 1, ["unplaced", "unplaced"]]);
    });

    it.each<[string, object[]]>([
      ["the app stopped it", [...during, { type: "__host_cancelled__" }]],
      ["the SDK's abort", [...during, { type: "abort", reason: "r" }]],
      ["an error", [...during, { type: "error", error: new Error("e") }, { type: "finish", finishReason: "error", totalUsage: usage }]],
    ])("after a run that failed or was stopped nobody is asked: %s", (_name, parts) => {
      const events = all([...parts, ask]);
      expect([codes(events).at(-1), events.filter((e) => e.type === "hitl.ask"), events.filter((e) => e.type === "turn.start").length]).toEqual(["unplaced", [], 1]);
    });

    it("nor after a stream that just ended", () => {
      const n = createVercelNormalizer({ invokeId: "i" });
      for (const p of during) n.push(p as never);
      n.flush();
      expect(codes(n.push(ask as never) as never)).toEqual(["unplaced"]);
    });

    it("a new run after the failed one can ask again", () => {
      const events = all([...during, { type: "abort" }, { type: "start" }, { ...ask, ask: free }]);
      expect([codes(events), events.filter((e) => e.type === "hitl.ask").length]).toEqual([[], 1]);
    });

    it("without a run the turn of its own is whole at the push, and the count goes on", () => {
      const events = all([...during, ...after, { ...ask, ask: free }], false);
      expect(events.slice(-3).map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
      expect(events.map((e) => e.seq)).toEqual(events.map((_e, i) => i));
    });

    it("about a call that has its last result; not about one that goes on, or that a later reply begins anew", () => {
      const [call, result] = [{ type: "tool-call", toolCallId: "c1", toolName: "order", input: {} }, { type: "tool-result", toolCallId: "c1", toolName: "order", input: {}, output: "x" }];
      const open = during.filter((p) => !("toolCallId" in p));
      const asked = (parts: object[]) => {
        const events = all(parts);
        return [codes(events), events.filter((e) => e.type === "hitl.ask").length, (events.filter((e) => e.type === "turn.done").at(-1)!["outcome"] as { type: string }).type];
      };
      const about = { type: "__host_ask__", ask: { askId: "n", kind: "form", toolCallId: "c1" } };
      expect(asked([...open, call, result, about, ...after])).toEqual([["unplaced"], 0, "success"]);
      expect(asked([...open, call, { type: "__host_started__", toolCallId: "c1" }, about, ...after])).toEqual([["unplaced"], 0, "success"]);
      expect(asked([...open, call, { ...result, preliminary: true }, about, ...after.slice(1)])).toEqual([[], 1, "paused"]);
      expect(asked([...open, call, result, call, about, ...after.slice(1)])).toEqual([[], 1, "paused"]);
      expect(asked([...open, call, result, ...after, about])).toEqual([["unplaced"], 0, "success"]);
    });

    it("after the app's stop, also where no turn was open, until a new one opens", () => {
      expect(codes(all([{ type: "__host_cancelled__" }, { ...ask, ask: free }]))).toEqual(["unplaced"]);
      expect(codes(all([...during, ...after, { type: "__host_cancelled__" }, { ...ask, ask: free }]))).toEqual(["unplaced"]);
      expect(codes(all([{ type: "__host_cancelled__" }, { type: "start" }, { ...ask, ask: free }]))).toEqual([]);
    });
  });

  describe("one that comes before the run", () => {
    const wait = { type: "__host_ask__", ask: { askId: "w", kind: "form", message: "Which size?", duringRun: true } };
    const done = { type: "__host_ask_end__", askId: "w" };
    const whole = [...during, ...after];
    const turns = (parts: object[], flush = true) => {
      const n = createVercelNormalizer({ invokeId: "i" });
      const events = [...parts.flatMap((p) => n.push(p as never)), ...(flush ? n.flush() : [])];
      const fold = new Reducer();
      for (const e of events) fold.push(e);
      expect(fold.needsResync).toBe(false);
      return fold.result().turns.map((t) => [t.outcome?.type, t.outcome?.type === "paused" ? t.outcome.asks.length : 0, t.usage !== undefined]);
    };

    it("the run waits in it: its turn is the run's, whichever of the two comes first", () => {
      const [first, second] = [whole[0]!, whole.slice(1)];
      expect(turns([wait, ...whole])).toEqual([["paused", 1, true]]);
      expect(turns([first, wait, ...second])).toEqual(turns([wait, ...whole]));
      expect(turns([wait, done, ...whole])).toEqual([["success", 0, true]]);
      expect(turns([wait, whole[0]!, done, ...second])).toEqual([["success", 0, true]]);
      expect(turns([wait, ...during, { type: "error", error: new Error("e") }, { type: "finish", finishReason: "error", totalUsage: usage }])).toEqual([["error", 0, true]]);
    });

    it("a result that the app reports in between neither closes its turn nor counts as the run", () => {
      const result = { type: "__host_tool_result__", result: { toolCallId: "old", content: [] } };
      expect(turns([wait, result, ...whole])).toEqual([["paused", 1, true]]);
      expect(turns([wait, result])).toEqual([["paused", 1, false]]);
    });

    it("no run comes: it closes paused at the flush or at the app's word, and as cut off once it was answered", () => {
      expect(turns([wait], false)).toEqual([[undefined, 0, false]]);
      expect(turns([wait])).toEqual([["paused", 1, false]]);
      expect(turns([wait, { type: "__host_complete__" }], false)).toEqual([["paused", 1, false]]);
      expect(turns([wait, done])).toEqual([["aborted", 0, false]]);
      expect(turns([wait, done, { type: "__host_complete__" }], false)).toEqual([["success", 0, false]]);
      expect(turns([wait, ...during, { type: "__host_error__", code: "x", message: "no" }])).toEqual([["error", 0, false]]);
      expect(turns([wait, { type: "__host_cancelled__" }])).toEqual([["aborted", 0, false]]);
    });

    it("a run that fails closes its one turn, whether the question waited in it or not", () => {
      const { duringRun: _, ...plain } = wait.ask;
      const fails = [{ type: "error", error: new Error("e") }, { type: "finish", finishReason: "error", totalUsage: usage }];
      for (const asked of [wait, { ...wait, ask: plain }]) {
        expect(turns([...during, asked, ...fails])).toEqual([["error", 0, true]]);
        expect(turns([...during, asked, { type: "__host_error__", code: "x", message: "no" }])).toEqual([["error", 0, false]]);
      }
    });

    it("a run that fails before its first part, after a question of the app's own, has a turn that says so", () => {
      const { duringRun: _, ...plain } = wait.ask;
      const fails = { type: "__host_error__", code: "x", message: "no" };
      expect(turns([{ ...wait, ask: plain }, fails])).toEqual([["paused", 1, false], ["error", 0, false]]);
      expect(turns([wait, fails])).toEqual([["error", 0, false]]);
      expect(turns([...during, { ...wait, ask: plain }, ...after, fails])).toEqual([["paused", 1, true]]); // the run itself has ended: only told
    });

    it("the events of a run are the same with and without questions of the app's own before it, but for `seq`", () => {
      const { duringRun: _, ...plain } = wait.ask;
      const own = (askId: string) => ({ ...wait, ask: { ...plain, askId } });
      const events = (parts: object[]) => {
        const n = createVercelNormalizer({ invokeId: "i" });
        return parts.map((p) => n.push(p as never).map(({ seq: _seq, ...e }) => e));
      };
      const alone = events(whole);
      expect(events([own("a"), ...whole]).slice(1)).toEqual(alone);
      expect(events([own("a"), own("b"), ...whole]).slice(2)).toEqual(alone);
      expect(events([own("a"), done, ...whole]).slice(2)).toEqual(alone);
    });

    it("a question or its end that can't be read, or throws when it is read, gives one sign and nothing else", () => {
      const thrower = (type: string, member: string) => Object.defineProperty({ type }, member, { enumerable: true, get: () => { throw new TypeError("SECRET"); } });
      const inside = { ...wait, ask: Object.defineProperty({ ...wait.ask }, "message", { enumerable: true, get: () => { throw new Error("SECRET"); } }) };
      for (const [part, name] of [[thrower(wait.type, "ask"), wait.type], [inside, wait.type], [{ type: wait.type }, wait.type], [thrower(done.type, "askId"), done.type], [{ type: done.type }, done.type]] as const) {
        for (const options of [{}, { carryOriginal: true, carryErrorText: true }]) {
          const events = createVercelNormalizer({ invokeId: "i", ...options }).push(part as never);
          expect(events).toEqual([{ type: "ext.vercel.unparsed", seq: 0, unit: "event", reason: "malformed", name }]);
        }
      }
      // The app's error is no report: it still ends the run.
      expect(turns([...during, { type: "__host_error__", message: "no" }])).toEqual([["error", 0, false]]);
    });

    it("a server's report on its inputs goes out after a run's end, and is refused while a turn is open", () => {
      const report = { type: "__host_input_report__", inputs: [{ inputId: "a", reportNumber: 1, running: [{ id: "w" }] }] };
      const n = createVercelNormalizer({ invokeId: "i", threadId: "t" });
      const refused = [{ type: "ext.vercel.unparsed", unit: "event", reason: "unplaced", name: report.type }];
      expect(n.push(report as never)).toMatchObject(refused);
      for (const part of during) n.push(part as never);
      expect(n.push(report as never)).toMatchObject(refused);
      for (const part of after) n.push(part as never);
      expect(n.push(report as never)).toMatchObject([{ type: "input.update", threadId: "t", inputs: report.inputs }]);
      expect(n.push({ ...wait, ask: { askId: "own", kind: "form" } } as never).map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
      expect(n.push(report as never).map((e) => e.type)).toEqual(["input.update"]);
      expect(n.flush()).toEqual([]);
    });

    it("a turn without a run names no reason of a model", () => {
      const n = createVercelNormalizer({ invokeId: "i" });
      expect([wait, done, { type: "__host_complete__" }].flatMap((p) => n.push(p as never)).at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "unknown" });
    });

    it("without `duringRun`, or after a turn that has closed, it has a turn of its own", () => {
      const { duringRun: _, ...plain } = wait.ask;
      expect(turns([{ ...wait, ask: plain }, ...whole])).toEqual([["paused", 1, false], ["success", 0, true]]);
      // A question of the app's own before it is no run: the run's question is still the run's.
      expect(turns([{ ...wait, ask: { ...plain, askId: "own" } }, wait, ...whole])).toEqual([["paused", 1, false], ["paused", 1, true]]);
      expect(turns([{ ...wait, ask: { ...plain, askId: "own" } }, wait, done, ...whole])).toEqual([["paused", 1, false], ["success", 0, true]]);
      const again = whole.filter((p) => !("toolCallId" in p)); // no call: one id is one call in a conversation
      expect(turns([...whole, wait, ...again])).toEqual([["success", 0, true], ["paused", 1, false], ["success", 0, true]]);
    });
  });
});

describe("what comes after a run's end, and what the app says of a call", () => {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const start = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
  const text = [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "hi" }];
  const end = (finishReason: string) => [{ type: "finish-step", finishReason, usage, response: { id: "r", modelId: "m" } }, { type: "finish", finishReason, totalUsage: usage }];
  const whole = [...start, ...text, { type: "text-end", id: "0" }, ...end("stop")];
  const call = { type: "tool-call", toolCallId: "c", toolName: "t", input: {} };
  const result = { ...call, type: "tool-result", output: "x" };
  const request = { type: "tool-approval-request", approvalId: "a", toolCall: call };
  const started = { type: "__host_started__", toolCallId: "c" };
  const hostError = { type: VERCEL_HOST_ERROR, message: "boom" };
  const error = { type: "error", error: new Error("x") };
  const go = (parts: object[], options = {}) => {
    const n = createVercelNormalizer({ invokeId: "i", ...options });
    const events = [...parts.flatMap((p) => n.push(p as never)), ...n.flush()];
    const fold = new Reducer();
    for (const e of events) fold.push(e);
    return { events, folds: !fold.needsResync, turns: fold.result().turns.map((t) => t.outcome?.type), codes: events.filter((e) => e.type === "error").map((e) => (e as { code?: string }).code), done: events.filter((e) => e.type === "tool.done") as unknown as { turnId?: string; outcome: string }[] };
  };
  const held = { hostCompletion: true };

  it("with `hostCompletion`: another run begins, and the first closes; the other has its own end", () => {
    expect(go([...whole, ...start, ...text], held)).toMatchObject({ folds: true, turns: ["success", "aborted"] });
    const both = go([...whole, ...whole, { type: "__host_complete__", result: 1 }], held);
    expect(both.turns).toEqual(["success", "success"]);
    expect(both.events.filter((e) => e.type === "turn.done").map((e) => (e as unknown as { outcome: object }).outcome)).toEqual([{ type: "success" }, { type: "success", result: 1 }]);
  });

  it("with `hostCompletion`: an error after the SDK's last part, and no word of the app: the turn has failed, with its usage", () => {
    const { events, turns } = go([...whole, error], held);
    expect(turns).toEqual(["error"]);
    expect(events.find((e) => e.type === "turn.error")).toHaveProperty("usage");
    expect(go([...whole, error, { type: "__host_complete__", result: 1 }], held).turns).toEqual(["success"]); // the app's word counts
  });

  it("with `hostCompletion`: the app says it before the SDK's last part", () => {
    const { events } = go([...start, ...text, { type: "__host_complete__", result: 1 }, ...whole.slice(4)], held);
    expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success", result: 1 } });
    expect(go([...start, error, { type: "__host_complete__", result: 1 }], held).turns).toEqual(["error"]); // but the stream ended without one
  });

  it("the app's own error after a run that ended well has a turn of its own", () => {
    expect(go([...whole, hostError])).toMatchObject({ folds: true, turns: ["success", "error"] });
  });

  it("after a pause or a failure it is told, and makes no second end", () => {
    for (const options of [{}, held]) {
      expect(go([...start, call, request, ...end("tool-calls"), hostError], options)).toMatchObject({ turns: ["paused"], codes: [undefined] });
      expect(go([...start, error, ...end("error"), hostError], options)).toMatchObject({ turns: ["error"], codes: [undefined, undefined] });
    }
  });

  it("a call that may have run, reported after its turn has closed, stands in a turn of its own", () => {
    const paused = [...start, call, request, ...end("tool-calls")];
    const { folds, turns, done } = go([...paused, started, ...whole]);
    expect({ folds, turns }).toEqual({ folds: true, turns: ["paused", "success"] });
    expect(done).toMatchObject([{ turnId: "turn_i_2", outcome: "error" }]);
    expect(go([...paused, { type: "start" }, result, ...whole.slice(1)])).toMatchObject({ folds: true, turns: ["paused", "success"], done: [{ turnId: "turn_i_2", outcome: "ok" }] });
  });

  it("a call has one last result: the SDK's own after the app's report is left out and told, and a report after the SDK's says nothing", () => {
    for (const late of [result, { ...call, type: "tool-error", error: new Error("x") }]) expect(go([...start, call, started, late, ...end("tool-calls")])).toMatchObject({ folds: true, codes: ["too_late"], done: [{ outcome: "error" }] });
    expect(go([...start, call, started, { ...result, preliminary: true }, result, ...end("tool-calls")])).toMatchObject({ folds: true, codes: ["too_late"], done: [{ outcome: "error" }] });
    expect(go([...start, call, result, started, ...end("tool-calls")])).toMatchObject({ folds: true, codes: [], done: [{ outcome: "ok" }] });
    // The notice says which call, where its id is a short word without a key.
    const told = (toolCallId: string) => (go([...start, { ...call, toolCallId }, { ...started, toolCallId }, { ...result, toolCallId }]).events.find((e) => (e as { code?: string }).code === "too_late") as { message?: string }).message;
    expect(told("call_7")).toBe("The call call_7 has a result already. The one that came now is left out.");
    expect(told("sk-proj-Fake0Fake1Fake2Fake3Fake4Fake5")).toBe("The call has a result already. The one that came now is left out.");
  });

  it("`modelId` is on each message; the name at the end of a step stays in the metadata", () => {
    const { events } = go([...start, ...end("tool-calls").slice(0, 1), ...whole.slice(1)], { modelId: "asked-for" });
    const opened = events.filter((e) => (e as { type: string }).type === "message.start");
    expect(opened).toHaveLength(2);
    for (const one of opened) expect(one).toMatchObject({ model: "asked-for" });
    expect(reduce(events as never).messages[0]).toMatchObject({ model: "asked-for", metadata: { model: "m" } });
    expect(go(whole).events.find((e) => (e as { type: string }).type === "message.start")).not.toHaveProperty("model");
  });

  it("a step limit counts for the run that it ended, once, also with `hostCompletion`", () => {
    const limit = stepLimit(2);
    for (const options of [{}, held]) {
      expect(limit.stopWhen({ steps: [1] })).toBe(false);
      expect(limit.stopWhen({ steps: [1, 2] })).toBe(true);
      expect(go([...start, call, result, ...end("tool-calls")], { ...options, stepLimit: limit })).toMatchObject({ folds: true, turns: ["error"], codes: ["step_limit"] });
      expect(go(whole, { stepLimit: limit }).turns).toEqual(["success"]); // the next run, whose condition nobody asked
    }
  });

  describe("a step that begins again (`reset-step`)", () => {
    const again = { type: "reset-step" };
    const broken = [{ type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", text: "hm" }, { type: "text-start", id: "b" }, { type: "text-delta", id: "b", text: "wro" }];
    const texts = (events: readonly object[]) => reduce(events as never).messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : b.type)));

    it("its message goes with all it held, and the new answer has one of its own", () => {
      const { events, folds, turns } = go([...start, ...broken, again, { type: "text-start", id: "b" }, { type: "text-delta", id: "b", text: "right" }, { type: "text-end", id: "b" }, ...end("stop")]);
      expect({ folds, turns, texts: texts(events) }).toEqual({ folds: true, turns: ["success"], texts: [["right"]] });
      expect(events.filter((e) => (e as { type: string }).type === "message.remove")).toHaveLength(1);
      expect(events.filter((e) => (e as { type: string }).type === "message.start")).toMatchObject([{ stepId: "step_1" }, { stepId: "step_1" }]);
    });

    it("twice, or before anything came: one message is left", () => {
      const right = [{ type: "text-start", id: "c" }, { type: "text-delta", id: "c", text: "right" }, { type: "text-end", id: "c" }];
      const { events, folds } = go([...start, again, ...broken, again, ...broken, again, ...right, ...end("stop")]);
      expect({ folds, texts: texts(events) }).toEqual({ folds: true, texts: [["right"]] });
      expect(go([again, { type: "start" }, ...end("stop")]).folds).toBe(true);
    });

    it("a call and a question of the broken piece are waited for by nobody", () => {
      const { events, folds } = go([...start, call, request, { type: "tool-input-start", id: "half", toolName: "t" }, again, { type: "text-start", id: "c" }, { type: "text-end", id: "c" }, ...end("stop")]);
      expect({ folds, close: events.at(-1) }).toMatchObject({ folds: true, close: { outcome: { type: "success" } } });
      const earlier = go([...start, call, result, end("tool-calls")[0]!, { type: "start-step", request: {}, warnings: [] }, ...broken, again, { type: "text-start", id: "c" }, { type: "text-delta", id: "c", text: "right" }, { type: "text-end", id: "c" }, ...end("stop")]);
      expect(earlier.done).toHaveLength(1);
      expect(texts(earlier.events).flat()).toEqual(expect.arrayContaining(["tool-call", "tool-result", "right"])); // the finished step stays
    });

    it("`ping` says nothing", () => expect(go([...start, { type: "ping" }, ...end("stop")]).events).toEqual(go([...start, ...end("stop")]).events));
  });

  describe("a call that is left to the app", () => {
    const open = { ...call, toolCallId: "left" };
    const givenResult = { type: "__host_tool_result__", result: { toolCallId: "left", content: [{ type: "text", text: "blue" }], structuredContent: { color: "blue" } } };
    const outcome = (events: readonly object[]) => ([...events].reverse().find((e) => (e as { type: string }).type === "turn.done") as { outcome?: object }).outcome;

    it("is named by the paused close, and no call that has a result, that the provider runs, or that a rule of the app settled", () => {
      const { events, folds } = go([...start, open, { ...call, toolCallId: "p", providerExecuted: true }, { ...call, toolCallId: "r" }, { type: "tool-approval-request", approvalId: "a", toolCall: { ...call, toolCallId: "r" }, isAutomatic: true }, { type: "tool-approval-response", approvalId: "a", toolCall: { ...call, toolCallId: "r" }, approved: false }, call, result, ...end("tool-calls")]);
      expect({ folds, outcome: outcome(events) }).toEqual({ folds: true, outcome: { type: "paused", asks: [], openCalls: [{ toolCallId: "left" }] } });
    });

    it("the app's report gives the next run's card its result, before the run's own parts", () => {
      const { events, folds } = go([givenResult, { type: "start" }, ...end("stop")]);
      expect(folds).toBe(true);
      expect(events.find((e) => (e as { type: string }).type === "tool.done")).toMatchObject({ toolCallId: "left", outcome: "ok", content: [{ type: "text", text: "blue" }], structuredContent: { color: "blue" }, messageId: expect.stringContaining("left") });
      expect(outcome(events)).toEqual({ type: "success" });
    });

    it("a failure that the app reports is one; a kind of block that nobody knows is left out and named", () => {
      const failed = go([{ type: "__host_tool_result__", result: { toolCallId: "left", content: [{ type: "hologram", a: 1 }], isError: true, errorText: "No such color." } }, { type: "start" }, ...end("stop")]).events;
      expect(failed.find((e) => (e as { type: string }).type === "tool.done")).toMatchObject({ outcome: "error", isError: true, errorText: "No such color.", content: [] });
      expect(failed.find((e) => (e as { type: string }).type === "ext.vercel.unparsed")).toMatchObject({ name: "hologram" });
    });

    it("a call with only a preliminary result is not left to the app: the SDK runs it", () => {
      expect(outcome(go([...start, open, { ...result, toolCallId: "left", preliminary: true }, ...end("tool-calls")]).events)).toEqual({ type: "success" });
    });

    it("one result per call: a second report, or the SDK's own, is left out and told", () => {
      expect(go([givenResult, givenResult, { type: "start" }, ...end("stop")])).toMatchObject({ folds: true, codes: ["too_late"], done: [{ outcome: "ok" }] });
      expect(go([...start, open, { ...result, toolCallId: "left" }, givenResult, ...end("tool-calls")])).toMatchObject({ folds: true, codes: ["too_late"], done: [{ outcome: "ok" }] });
    });

    it("what a call ran with: on the result of an earlier run's call, not on one of this run", () => {
      expect(go([{ type: "start" }, { ...result, toolCallId: "left", input: { a: 2 } }, ...end("stop")]).done).toMatchObject([{ executedInput: { a: 2 } }]);
      expect(go([...start, call, result, ...end("stop")]).done[0]).not.toHaveProperty("executedInput");
      expect(go([...start, { ...call, input: { a: 1 } }, { ...result, input: { a: 1 } }, ...end("stop")]).done[0]).not.toHaveProperty("executedInput");
      expect(go([...start, { ...call, input: { a: 1 } }, { ...result, input: { a: 2 } }, ...end("stop")]).done).toMatchObject([{ executedInput: { a: 2 } }]); // where it differs
      const ran = (input: object, then: object) => go([...start, { ...call, input }, { ...result, input: then }, ...end("stop")]).done[0];
      expect(ran({ a: 1, b: { c: 2, d: [3] } }, { b: { d: [3], c: 2 }, a: 1 })).not.toHaveProperty("executedInput"); // another order is no change
      for (const [input, then] of [[{ a: [1, 2] }, { a: [2, 1] }], [{ a: 1 }, { a: 1, b: null }], [{ a: 1, b: null }, { a: 1 }], [{ a: 1 }, { a: "1" }], [{ a: 1, b: 2 }, { b: 1, a: 2 }]] as const) expect(ran(input, then)).toMatchObject({ executedInput: then });
    });

    it("a question that is answered during the run says so, in the event and at a paused close", () => {
      const ask = { askId: "q", kind: "form", message: "Which size?", duringRun: true };
      const { events, folds } = go([...start, { type: "__host_ask__", ask }, ...end("stop")]);
      expect(folds).toBe(true);
      expect(events.find((e) => (e as { type: string }).type === "hitl.ask")).toMatchObject(ask);
      expect(outcome(events)).toEqual({ type: "paused", asks: [ask] });
    });

    describe("a question with an address", () => {
      const asked = (url: string, more: object = {}) => {
        const { events, folds } = go([...start, { type: "__host_ask__", ask: { askId: "q", kind: "url", url, ...more } }, ...end("stop")]);
        expect(folds).toBe(true);
        return { event: events.find((e) => (e as { type: string }).type === "hitl.ask") as object, close: outcome(events) as { asks: object[] }, all: JSON.stringify(events) };
      };

      it.each(["https://a.example/sign?x=1#y", "http://localhost:3000/", "HTTPS://A.example"])("%s goes out as it is, with all the rest", (url) => {
        const { event, close } = asked(url, { message: `Open ${url}`, metadata: { at: url } });
        for (const ask of [event, close.asks[0]]) expect(ask).toMatchObject({ url, message: `Open ${url}`, metadata: { at: url } });
      });

      it.each(["javascript:alert(1)", "data:text/html,x", "file:///etc/x", "app://open", "https://me:secret@a.example/", "https://me@a.example/"])("%s stands nowhere in the question", (url) => {
        const { event, close, all } = asked(url, { message: `Open ${url} now`, metadata: { at: url, list: [{ [url]: url }] }, schema: { default: url }, authConfig: { scheme: "oauth2", authorizationUrl: url } });
        expect(all).not.toContain(url);
        for (const ask of [event, close.asks[0]]) {
          expect(ask).not.toHaveProperty("url");
          expect(ask).toMatchObject({ askId: "q", kind: "url", message: "Open [removed] now" });
        }
      });

      it("the form that `URL` gives such an address goes, too", () => {
        expect(asked("HTTPS://bob:SECRET@EX.example/a", { metadata: { at: "https://bob:SECRET@ex.example/a" } }).all).not.toContain("SECRET");
      });

      it.each(["/", "e", "form", "a.example"])("%j is no address: it is no `url`, and damages nothing else", (url) => {
        const { event } = asked(url, { message: "Fill the form on a.example and/or here", reason: url });
        expect(event).toMatchObject({ askId: "q", kind: "url", message: "Fill the form on a.example and/or here" });
        expect(event).not.toHaveProperty("url");
      });

      it("an empty one is none", () => expect(asked("", { message: "Hm" }).event).toEqual(expect.not.objectContaining({ url: "" })));
    });

    it("a report of a kind that this version doesn't know leaves a sign", () => {
      expect(go([...start, { type: "__host_new__", a: 1 }, ...end("stop")]).events.find((e) => (e as { type: string }).type === "ext.vercel.unparsed")).toMatchObject({ name: "__host_new__" });
    });
  });

  it("a question after an error in the run: gone if the run ends with it, and named by the close if the run survived", () => {
    const ask = { type: "__host_ask__", ask: { askId: "q", kind: "form" } };
    expect(go([...start, error, ask, ...end("error")])).toMatchObject({ turns: ["error"], codes: [undefined] });
    expect(go([...start, error, ...text, ask, { type: "text-end", id: "0" }, ...end("stop")]).turns).toEqual(["paused"]);
  });

  it("a key in the name or the address that an MCP server's tool has", () => {
    const key = "sk-proj-Fake0Fake1Fake2Fake3Fake4Fake5";
    const card = (toolMetadata: object) => go([...start, { ...call, toolMetadata }]).events.find((e) => e.type === "tool.start") as unknown as { serverName?: string; toolMetadata?: object };
    expect(card({ clientName: `crm ${key}`, app: { resourceUri: `ui://crm/${key}` } })).toMatchObject({ serverName: "crm [removed]" });
    expect(card({ clientName: "crm", app: { resourceUri: `ui://crm/${key}` } })).not.toHaveProperty("toolMetadata");
    expect(card({ clientName: "crm", app: { resourceUri: "ui://crm/view?x=1#a" } })).toHaveProperty("toolMetadata");
  });
});
