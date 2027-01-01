import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { AgBlock, AgEvent, AgProviderMeta, AgReduceResult, AG_EVENT_MAX_DEPTH, JSON_SAFE_MAX_DEPTH, JSON_SAFE_MAX_DEPTH_MARK, JsonValue, Reducer, StreamAssembler, ingestAgEvent, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";
import { createOpenaiInput, createOpenaiNormalizer, mapFinishReason } from "./index.js";

/** The texts of the reply that is being written down, by message. */
let streamed: { [id: string]: { text: string; phase?: JsonValue } } = {};

describe("mapFinishReason", () => {
  it("maps the OpenAI finish/incomplete reasons to the AgFinishReason superset", () => {
    expect(mapFinishReason(undefined)).toBe("stop");
    expect(mapFinishReason("max_output_tokens")).toBe("token_limit");
    expect(mapFinishReason("content_filter")).toBe("safety_blocked");
    expect(mapFinishReason("max_tokens")).toBe("token_limit");
    expect(mapFinishReason("something_else")).toBe("unknown");
  });
});

// `turn.done.finishReasonRaw` (draft.4: SPEC.md §8.0 graceful
// degradation + §10 item 23, spec 89c57db). Set ONLY when the mapped
// finishReason is a fallback ("other"/"unknown"), carrying the native value byte
// for byte; a real mapping (max_output_tokens → token_limit, …) sets nothing.
describe("createOpenaiNormalizer — turn.done.finishReasonRaw", () => {
  function closeWith(response: { [k: string]: JsonValue }): AgEvent[] {
    const n = createOpenaiNormalizer();
    return [
      rawModel({ type: "response.created", response: { id: "resp_oa15" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_oa15", delta: "hi" }),
      rawModel({ type: "response.completed", response: { id: "resp_oa15", status: "completed", ...response } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
  }
  function turnDone(evs: AgEvent[]): AgEvent | undefined {
    return evs.find((e) => e.type === "turn.done");
  }

  it("§10 item 23: an unmapped native reason ⇒ finishReason fallback + finishReasonRaw verbatim; every event passes AgEvent.parse", () => {
    const evs = closeWith({ incomplete_details: { reason: "zz" } });
    expect(turnDone(evs)).toMatchObject({ finishReason: "unknown", finishReasonRaw: "zz" });
    for (const e of evs) expect(() => AgEvent.parse(e)).not.toThrow();
  });

  it("byte for byte: the native value is carried untouched (case, punctuation, unicode)", () => {
    expect(turnDone(closeWith({ incomplete_details: { reason: "Max_Messages—v2 ✓" } }))).toMatchObject({
      finishReason: "unknown",
      finishReasonRaw: "Max_Messages—v2 ✓",
    });
  });

  it.each([
    ["no reason (plain completed)", {}, "stop"],
    ["max_output_tokens", { incomplete_details: { reason: "max_output_tokens" } }, "token_limit"],
    ["max_tokens", { incomplete_details: { reason: "max_tokens" } }, "token_limit"],
    ["stop", { incomplete_details: { reason: "stop" } }, "stop"],
  ])("a MAPPED reason sets no finishReasonRaw — %s", (_label, response, mapped) => {
    const done = turnDone(closeWith(response));
    expect(done).toMatchObject({ finishReason: mapped });
    expect(done).not.toHaveProperty("finishReasonRaw");
  });

  it("content_filter (mapped safety path) sets no finishReasonRaw", () => {
    const done = turnDone(closeWith({ incomplete_details: { reason: "content_filter" } }));
    expect(done).toMatchObject({ finishReason: "safety_blocked" });
    expect(done).not.toHaveProperty("finishReasonRaw");
  });

  it("fold: the turn record carries finishReasonRaw", () => {
    const r = new Reducer();
    for (const e of closeWith({ incomplete_details: { reason: "zz" } })) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns[0]).toMatchObject({ finishReason: "unknown", finishReasonRaw: "zz" });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Stateful createOpenaiNormalizer — A1 §5-6 (turn anchoring + text path).
//
// The corpus below is a faithful TRIM of the real `@openai/agents` capture
// (`/tmp/openai-spike-toolturn.json`, second response) down to a single text
// turn. It deliberately INCLUDES the SDK's redundant representations — the
// `response_started` literal, the duplicated flattened `output_text_delta`
// literal alongside each real `response.output_text.delta`, the `response_done`
// literal, and the DUPLICATE 2nd `response.completed` — so the test pins that
// the stateful normalizer drives the engine from the single authoritative
// source per concern and ignores the rest (no triple-counted text, exactly one
// turn close). Native inputs are plain `JsonValue` object literals (no cast):
// `push` takes `JsonValue`.
// ─────────────────────────────────────────────────────────────────────────────

const HELLO: JsonValue = [{ type: "message", id: "msg_text_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello", annotations: [] }] }];
const TEXT_TURN: JsonValue[] = [
  // SDK turn-start literal (IGNORE — duplicate of response.created).
  { type: "raw_model_stream_event", data: { type: "response_started" } },
  // Authoritative turn open: real response.id present at start.
  {
    type: "raw_model_stream_event",
    data: { type: "model", event: { type: "response.created", response: { id: "resp_text_1" } } },
  },
  // In-progress duplicate (IGNORE).
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: { type: "response.in_progress", response: { id: "resp_text_1" } },
    },
  },
  // First real text delta (item_id-keyed) + its flattened duplicate (IGNORE).
  { type: "raw_model_stream_event", data: { type: "output_text_delta", delta: "Hel" } },
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: { type: "response.output_text.delta", item_id: "msg_text_1", delta: "Hel" },
    },
  },
  // Second real text delta + its flattened duplicate (IGNORE).
  { type: "raw_model_stream_event", data: { type: "output_text_delta", delta: "lo" } },
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: { type: "response.output_text.delta", item_id: "msg_text_1", delta: "lo" },
    },
  },
  // Text end.
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: { type: "response.output_text.done", item_id: "msg_text_1", text: "Hello" },
    },
  },
  // SDK turn terminator literal (IGNORE — duplicate of response.completed).
  { type: "raw_model_stream_event", data: { type: "response_done" } },
  // Authoritative close (#1).
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: {
        type: "response.completed",
        response: {
          id: "resp_text_1",
          status: "completed",
          output: HELLO,
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        },
      },
    },
  },
  // DUPLICATE 2nd response.completed (IGNORE — close-once guard).
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: {
        type: "response.completed",
        response: {
          id: "resp_text_1",
          status: "completed",
          output: HELLO,
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        },
      },
    },
  },
];

describe("createOpenaiNormalizer — text turn", () => {
  it("opens a turn at response start and emits assembled text under it (I1)", () => {
    const n = createOpenaiNormalizer();
    const evs = TEXT_TURN.flatMap((e) => n.push(e)).concat(n.flush());

    // (1) turn anchored to the real response.id.
    const start = evs.find((e) => e.type === "turn.start");
    expect(start).toMatchObject({ turnId: "turn_resp_text_1" });

    // (2) every text.delta resolves to that turn (I1).
    const text = evs.filter((e) => e.type === "text.delta");
    expect(text.length).toBeGreaterThan(0);
    expect(text.every((e) => "turnId" in e && e.turnId === "turn_resp_text_1")).toBe(true);

    // (3) turn.start precedes the first text.delta in emitted order (I1 ordering).
    const startIdx = evs.findIndex((e) => e.type === "turn.start");
    const firstTextIdx = evs.findIndex((e) => e.type === "text.delta");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(firstTextIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeLessThan(firstTextIdx);
  });

  it("ignores the flattened output_text_delta duplicate (no double-counted text)", () => {
    const n = createOpenaiNormalizer();
    const evs = TEXT_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    // The corpus carries TWO flattened `output_text_delta` literals alongside the
    // two real `response.output_text.delta` events. Only the real (item_id-keyed)
    // ones drive the engine → exactly two text.delta events, not four.
    const deltas = evs.filter((e) => e.type === "text.delta");
    expect(deltas).toHaveLength(2);
    const reassembled = deltas
      .map((e) => ("delta" in e && typeof e.delta === "string" ? e.delta : ""))
      .join("");
    expect(reassembled).toBe("Hello");
  });

  it("closes the turn exactly once despite the duplicate response.completed", () => {
    const n = createOpenaiNormalizer();
    const evs = TEXT_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    const closes = evs.filter((e) => e.type === "turn.done" || e.type === "turn.error");
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ type: "turn.done", turnId: "turn_resp_text_1" });
  });

  it("fold-identity: reducing the AgEvent stream yields exactly one successful assistant turn", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of TEXT_TURN) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    const res = r.result();
    expect(res.turns).toHaveLength(1);
    expect(res.turns[0]).toMatchObject({ outcome: { type: "success" } });
    expect(r.needsResync).toBe(false);
  });
});

describe("createOpenaiNormalizer — cache_write_tokens usage detail (openai ≥6.46 / GPT-5.6-era wire)", () => {
  it("maps usage.input_tokens_details.cache_write_tokens → turn.done usage.cacheWriteTokens", () => {
    // openai 6.46 adds `cache_write_tokens` as a REQUIRED member of
    // `ResponseUsage.InputTokensDetails` (responses.d.ts:5894; absent ≤6.44) —
    // shipped to this normalizer's seam by @openai/agents 0.13.2's ^6.46 pin.
    // AgUsage.cacheWriteTokens existed all along (core agjson.ts:176); this
    // pins that the wire detail lands there instead of being dropped.
    const WRITE_USAGE_TURN: JsonValue[] = [
      ...TEXT_TURN.slice(0, 8), // through response.output_text.done
      {
        type: "raw_model_stream_event",
        data: {
          type: "model",
          event: {
            type: "response.completed",
            response: {
              id: "resp_text_1",
              status: "completed",
              output: HELLO,
              usage: {
                input_tokens: 5,
                input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
                output_tokens: 2,
                total_tokens: 7,
              },
            },
          },
        },
      },
    ];
    const n = createOpenaiNormalizer();
    const evs = WRITE_USAGE_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({
      type: "turn.done",
      turnId: "turn_resp_text_1",
      usage: { cumulative: false, inputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 },
    });
  });
});

describe("createOpenaiNormalizer — unmapped usage details ride ext.openai.usage-details", () => {
  // openai 7.43.0's ResponseUsage types define only cached_tokens and
  // cache_write_tokens (input) and reasoning_tokens (output). Every other
  // detail key here is what an OpenAI-compatible provider can send on the same
  // Responses wire (flat counters such as audio_tokens, or a nested breakdown,
  // which @openai/agents 0.21 keeps through a streamed run as a nested
  // TokenDetails record). AgUsage has no field for them, so they ride one
  // ext.openai.usage-details beside the mapped usage, never inside it.
  const usageTurn = (usage: JsonValue): JsonValue[] => [
    ...TEXT_TURN.slice(0, 8), // through response.output_text.done
    {
      type: "raw_model_stream_event",
      data: { type: "model", event: { type: "response.completed", response: { id: "resp_text_1", status: "completed", output: HELLO, usage } } },
    },
  ];
  const run = (usage: JsonValue): AgEvent[] => {
    const n = createOpenaiNormalizer();
    return usageTurn(usage).flatMap((e) => n.push(e)).concat(n.flush());
  };
  const usageDetails = (evs: AgEvent[]): AgEvent[] =>
    evs.filter((e) => e.type === "ext.openai.usage-details");
  const isRecord = (v: unknown): v is { [k: string]: unknown } => typeof v === "object" && v !== null && !Array.isArray(v);

  it("flat unmapped detail keys ride one ext.openai.usage-details {raw}, mapped keys omitted, before turn.done", () => {
    const evs = run({
      input_tokens: 9,
      input_tokens_details: { cached_tokens: 3, cache_write_tokens: 1, audio_tokens: 4 },
      output_tokens: 6,
      output_tokens_details: { reasoning_tokens: 2, accepted_prediction_tokens: 1 },
      total_tokens: 15,
    });
    const carried = usageDetails(evs);
    expect(carried).toHaveLength(1);
    expect(Reflect.get(carried[0] ?? {}, "raw")).toEqual({
      input_tokens_details: { audio_tokens: 4 },
      output_tokens_details: { accepted_prediction_tokens: 1 },
    });
    const done = evs.find((e) => e.type === "turn.done");
    // The mapped usage is unchanged: nothing unmapped lands inside it.
    expect(Reflect.get(done ?? {}, "usage")).toEqual({
      cumulative: false, inputTokens: 9, outputTokens: 6, totalTokens: 15, cacheReadTokens: 3, cacheWriteTokens: 1, reasoningTokens: 2,
    });
    expect(evs.indexOf(carried[0]!)).toBeLessThan(evs.indexOf(done!));
  });

  it("a known breakdown is sent nested as received, and a new one is only named", () => {
    const byAge = { ttl_30m_tokens: 5, ttl_12h_tokens: 0 };
    const evs = run({ input_tokens: 8, input_tokens_details: { cached_tokens: 0, cache_write_tokens_details: byAge, by_modality: { text: 5 } }, output_tokens: 1, output_tokens_details: { by_modality: { text: 1 } }, total_tokens: 9 });
    const carried = usageDetails(evs);
    expect(carried).toHaveLength(1);
    expect(Reflect.get(carried[0] ?? {}, "raw")).toEqual({ input_tokens_details: { cache_write_tokens_details: byAge } });
    expect(evs.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ name: "input_tokens_details.by_modality" }, { name: "output_tokens_details.by_modality" }]);
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ usage: { inputTokens: 8, cacheReadTokens: 0 } });
  });

  it("a mapped detail key whose value is not a number maps to no AgUsage counter and rides the carry", () => {
    // A compatible provider's null counter reaches the facet: @openai/agents
    // yields the raw response.completed before its own usage parse throws.
    const evs = run({
      input_tokens: 2,
      input_tokens_details: { cached_tokens: null, cache_write_tokens: "1" },
      output_tokens: 1,
      output_tokens_details: { reasoning_tokens: null },
      total_tokens: 3,
    });
    expect(Reflect.get(evs.find((e) => e.type === "turn.done") ?? {}, "usage")).toEqual({ cumulative: false, inputTokens: 2, outputTokens: 1, totalTokens: 3 });
    expect(Reflect.get(usageDetails(evs)[0] ?? {}, "raw")).toEqual({
      input_tokens_details: { cached_tokens: null, cache_write_tokens: "1" },
      output_tokens_details: { reasoning_tokens: null },
    });
  });

  it("an own __proto__ key in a detail object is not carried (SPEC §13.7) and the rest still rides", () => {
    // JSON.parse defines an own __proto__ member (an object literal would not).
    const planted: JsonValue = JSON.parse('{"__proto__":{"polluted":true},"cached_tokens":1,"audio_tokens":1}');
    expect(Object.prototype.hasOwnProperty.call(planted, "__proto__")).toBe(true);
    const evs = run({ input_tokens: 2, input_tokens_details: planted, output_tokens: 1, total_tokens: 3 });
    const raw = Reflect.get(usageDetails(evs)[0] ?? {}, "raw");
    expect(raw).toEqual({ input_tokens_details: { audio_tokens: 1 } });
    expect(JSON.stringify(raw)).not.toContain("polluted");
    expect(Reflect.get({}, "polluted")).toBeUndefined();
    // The planted key is neither carried nor written as a prototype: the
    // carried object's prototype is Object.prototype (a same-process consumer
    // reads inherited members through `in`, for…in and getPrototypeOf).
    const details: unknown = Reflect.get(isRecord(raw) ? raw : {}, "input_tokens_details");
    expect(Object.getPrototypeOf(details)).toBe(Object.prototype);
    expect(Reflect.get(isRecord(details) ? details : {}, "polluted")).toBeUndefined();
  });

  it("an own __proto__ key inside a nested unmapped breakdown is not carried and plants no prototype", () => {
    const planted: JsonValue = JSON.parse('{"cached_tokens":1,"cache_write_tokens_details":{"__proto__":{"polluted":true},"ttl_30m_tokens":2}}');
    const evs = run({ input_tokens: 3, input_tokens_details: planted, output_tokens: 1, total_tokens: 4 });
    const raw = Reflect.get(usageDetails(evs)[0] ?? {}, "raw");
    expect(raw).toEqual({ input_tokens_details: { cache_write_tokens_details: { ttl_30m_tokens: 2 } } });
    const details: unknown = Reflect.get(isRecord(raw) ? raw : {}, "input_tokens_details");
    const byAge: unknown = Reflect.get(isRecord(details) ? details : {}, "cache_write_tokens_details");
    expect(Object.getPrototypeOf(details)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(byAge)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(byAge, "__proto__")).toBe(false);
  });

  it("negative control: usage whose every detail key is mapped emits no usage-details carry", () => {
    const evs = run({
      input_tokens: 5,
      input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 1 },
      total_tokens: 7,
    });
    expect(usageDetails(evs)).toHaveLength(0);
    expect(evs.some((e) => e.type.startsWith("ext.openai."))).toBe(false);
  });

  it("negative control: usage with no detail objects, or empty ones, emits no usage-details carry", () => {
    expect(usageDetails(run({ input_tokens: 1, output_tokens: 1, total_tokens: 2 }))).toHaveLength(0);
    expect(usageDetails(run({ input_tokens: 1, input_tokens_details: {}, output_tokens: 1, output_tokens_details: {}, total_tokens: 2 }))).toHaveLength(0);
  });
});

describe("createOpenaiNormalizer — INV-FLUSH truncation (audit M21)", () => {
  it("flush() aborts a dangling turn as stream-truncated when response.completed never arrives (no stashed close)", () => {
    // Truncate BEFORE any native close signal (`response.completed` /
    // `.incomplete` / `.failed`) ever arrives — the NO-stash case (contrast
    // with Task 4b's deferred-close stash, which replays a REAL turn.done at
    // flush() when a tool result never lands for an already-completed round).
    // Here the round itself never completed on the wire, so `flush()` must
    // truthfully abort the still-open turn, never fabricate success.
    const n = createOpenaiNormalizer();
    const TRUNCATED = TEXT_TURN.slice(0, 8); // through response.output_text.done; no response.completed
    const pushed = TRUNCATED.flatMap((e) => n.push(e));
    const flushed = n.flush();
    const out = [...pushed, ...flushed];
    const msgEnd = out.findIndex((e) => e.type === "message.end");
    const abort = out.findIndex((e) => e.type === "turn.abort");
    expect(msgEnd).toBeGreaterThan(-1);
    expect(abort).toBeGreaterThan(msgEnd);
    expect(out[abort]).toMatchObject({
      type: "turn.abort",
      turnId: "turn_resp_text_1",
      reason: "stream-truncated",
    });
    expect(out.some((e) => e.type === "turn.done")).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Stateful createOpenaiNormalizer — T5b: tools path over engine
//
// Uses REAL shapes from /tmp/openai-spike-toolturn.json:
//   - response.output_item.added (function_call) with snake_case call_id
//   - response.function_call_arguments.delta/.done (fc_-keyed)
//   - tool_output run-item with item.output carrying structuredContent
//
// BINDING canonical model (plan §"Spike Findings"):
//   - toolStart ← model:response.output_item.added (item.type==="function_call")
//   - toolArgsDelta/toolArgsAssembled ← function_call_arguments.delta/.done
//   - toolDone ← tool_output run-item (structuredContent from item.output)
//   - IGNORE tool_called run-item (superseded by output_item.added)
// ─────────────────────────────────────────────────────────────────────────────

// Minimal tool turn trimmed from the real spike capture.
// Uses output_item.added (snake_case call_id) as authoritative toolStart source.
const TOOL_TURN: JsonValue[] = [
  // Authoritative turn open.
  {
    type: "raw_model_stream_event",
    data: { type: "model", event: { type: "response.created", response: { id: "resp_tool_1" } } },
  },
  // Authoritative tool start: response.output_item.added with function_call item.
  // Real shape from /tmp/openai-spike-toolturn.json: call_id is snake_case.
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: {
        type: "response.output_item.added",
        item: {
          id: "fc_spike_1",
          type: "function_call",
          status: "in_progress",
          arguments: "",
          call_id: "call_spike_1",
          name: "render_card",
        },
      },
    },
  },
  // Args delta fragments (fc_-keyed).
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: { type: "response.function_call_arguments.delta", item_id: "fc_spike_1", delta: '{"q"' },
    },
  },
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: {
        type: "response.function_call_arguments.delta",
        item_id: "fc_spike_1",
        delta: ':"x"}',
      },
    },
  },
  // Args done — full assembled JSON string.
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: {
        type: "response.function_call_arguments.done",
        item_id: "fc_spike_1",
        arguments: '{"q":"x"}',
      },
    },
  },
  // tool_called run-item — MUST be IGNORED (superseded by output_item.added).
  {
    type: "run_item_stream_event",
    name: "tool_called",
    item: {
      type: "tool_call_item",
      rawItem: {
        type: "function_call",
        callId: "call_spike_1",
        name: "render_card",
        arguments: '{"q":"x"}',
        status: "completed",
        id: "fc_spike_1",
      },
    },
  },
  // tool_output run-item — authoritative toolDone source.
  // item.output carries structuredContent (a reference client's cache marker).
  {
    type: "run_item_stream_event",
    name: "tool_output",
    item: {
      type: "tool_call_output_item",
      rawItem: {
        type: "function_call_result",
        name: "render_card",
        callId: "call_spike_1",
        status: "completed",
        output: "rendered",
      },
      output: { structuredContent: { cache: { hit: true } } },
    },
  },
  // Authoritative turn close.
  {
    type: "raw_model_stream_event",
    data: {
      type: "model",
      event: {
        type: "response.completed",
        response: {
          id: "resp_tool_1",
          status: "completed",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      },
    },
  },
];

describe("createOpenaiNormalizer — tools path (T5b)", () => {
  it("emits tool.start with call_id as toolCallId (NOT fc_ id) from output_item.added", () => {
    const n = createOpenaiNormalizer();
    const evs = TOOL_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start");
    expect(start).toBeDefined();
    expect(start).toMatchObject({ name: "render_card", toolCallId: "call_spike_1" });
    // toolCallId must be the call_id (call_spike_1), NOT the fc_ id (fc_spike_1).
    expect((start as { toolCallId?: string }).toolCallId).not.toBe("fc_spike_1");
  });

  it("does NOT emit a duplicate tool.start from the tool_called run-item (IGNORED)", () => {
    const n = createOpenaiNormalizer();
    const evs = TOOL_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    const starts = evs.filter((e) => e.type === "tool.start");
    // Exactly ONE tool.start — from output_item.added only.
    expect(starts).toHaveLength(1);
  });

  it("emits tool.args.assembled with parsed input from function_call_arguments.done", () => {
    const n = createOpenaiNormalizer();
    const evs = TOOL_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toBeDefined();
    expect(assembled).toMatchObject({ toolCallId: "call_spike_1", input: { q: "x" } });
  });

  it("emits tool.done with structuredContent from item.output (cache marker)", () => {
    const n = createOpenaiNormalizer();
    const evs = TOOL_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      toolCallId?: string;
      outcome?: string;
      structuredContent?: { cache?: { hit?: boolean } };
    };
    expect(done).toBeDefined();
    expect(done?.toolCallId).toBe("call_spike_1");
    expect(done?.outcome).toBe("ok");
    expect(done?.structuredContent?.cache?.hit).toBe(true);
  });

  it("fold-identity: reducing the tool turn yields tool-call + tool-result blocks", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of TOOL_TURN) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns).toHaveLength(1);
    // Tool-call block (input).
    const allBlocks = res.messages.flatMap((m) => m.content);
    const toolCallBlock = allBlocks.find((b) => b.type === "tool-call");
    expect(toolCallBlock).toMatchObject({ type: "tool-call", name: "render_card", input: { q: "x" } });
    // Tool-result block with structuredContent.
    const toolResultBlock = allBlocks.find((b) => b.type === "tool-result");
    expect(toolResultBlock).toMatchObject({ type: "tool-result" });
    expect(
      (toolResultBlock as { structuredContent?: { cache?: { hit?: boolean } } }).structuredContent
        ?.cache?.hit,
    ).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// M46 — function_call_arguments.done never crashes out of push() (audit
// M46 / §2.B). Three reproduced crash paths on the raw `.done.arguments`
// field: empty string and truncated JSON both threw `SyntaxError` out of
// `JSON.parse`; an ABSENT `arguments` field (typed required, but this is the
// deserialization boundary — a nonconforming provider such as OpenRouter can
// omit it) threw `TypeError` at `.length`. All three now degrade per Tenet 6:
// `push()` never throws, a best-effort `tool.args.assembled` with `input:{}`
// keeps the tool-call block fold-coherent, and the untouched raw signal (or
// an explicit `null` absent-marker, distinguishing "field omitted" from
// "field arrived empty") rides losslessly on `ext.openai.unparsed`. A fourth
// control pins that valid arguments still behave exactly as today (parsed
// input, no unparsed emission).
//
// `driveRawResponsesEvent`'s `function_call_arguments.done` arm is reached
// ONLY via `raw_model_stream_event` → `data.type === "model"` (the `drive()`
// switch's default arm silently ignores the SDK's flattened-duplicate
// literals — `response_started` / `output_text_delta` / `response_done` —
// and there is no flattened-duplicate literal for tool-call-argument events),
// so this IS the single-sourced path `push()` actually drives; there is no
// bypass route for a malformed `.done` event to reach the engine unguarded.
// ─────────────────────────────────────────────────────────────────────────────

// A minimal realistic tool turn: open → tool start → the (possibly
// malformed) `.done` event under test → native close. No delta events
// precede it, so the instance argument buffer is empty and the fallback
// path (buffered content) never masks the failure under test.
function argsDoneTurn(itemId: string, callId: string, doneEvent: JsonValue): JsonValue[] {
  const respId = `resp_${callId}`;
  return [
    rawModel({ type: "response.created", response: { id: respId } }),
    rawModel({
      type: "response.output_item.added",
      item: {
        id: itemId,
        type: "function_call",
        status: "in_progress",
        arguments: "",
        call_id: callId,
        name: "render_card",
      },
    }),
    rawModel(doneEvent),
    rawModel({ type: "response.completed", response: { id: respId, status: "completed" } }),
  ];
}

describe("createOpenaiNormalizer — function_call_arguments.done never crashes out of push() (audit M46)", () => {
  it("(a) empty-string arguments: push() does not throw; degrades to input:{} + a notice, with the empty string as the original", () => {
    const n = createOpenaiNormalizer({ carryOriginal: true });
    const turn = argsDoneTurn("fc_empty_1", "call_empty_1", {
      type: "response.function_call_arguments.done",
      item_id: "fc_empty_1",
      arguments: "",
    });
    let evs: AgEvent[] = [];
    expect(() => {
      evs = turn.flatMap((e) => n.push(e)).concat(n.flush());
    }).not.toThrow();

    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ toolCallId: "call_empty_1", input: {} });

    const unparsed = evs.find((e) => e.type === "ext.openai.unparsed") as
      | { native?: unknown }
      | undefined;
    expect(unparsed).toBeDefined();
    expect(unparsed).toMatchObject({ unit: "member", reason: "malformed", name: "arguments" });
    expect(unparsed?.native).toBe("");
  });

  it("(b) truncated JSON arguments: push() does not throw; degrades to input:{} + a notice, with the truncated string as the original", () => {
    const n = createOpenaiNormalizer({ carryOriginal: true });
    const truncated = '{"a": tru';
    const turn = argsDoneTurn("fc_trunc_1", "call_trunc_1", {
      type: "response.function_call_arguments.done",
      item_id: "fc_trunc_1",
      arguments: truncated,
    });
    let evs: AgEvent[] = [];
    expect(() => {
      evs = turn.flatMap((e) => n.push(e)).concat(n.flush());
    }).not.toThrow();

    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ toolCallId: "call_trunc_1", input: {} });

    const unparsed = evs.find((e) => e.type === "ext.openai.unparsed") as
      | { native?: unknown }
      | undefined;
    expect(unparsed).toBeDefined();
    expect(unparsed).toMatchObject({ unit: "member", reason: "malformed", name: "arguments" });
    expect(unparsed?.native).toBe(truncated);
  });

  it("(c) ABSENT arguments field: push() does not throw; degrades to input:{} + a notice, with null as the original", () => {
    const n = createOpenaiNormalizer({ carryOriginal: true });
    // No `arguments` key at all — a nonconforming provider's payload. `push`
    // takes `JsonValue`, so this is a genuine (not cast-forced) boundary input.
    const turn = argsDoneTurn("fc_absent_1", "call_absent_1", {
      type: "response.function_call_arguments.done",
      item_id: "fc_absent_1",
    });
    let evs: AgEvent[] = [];
    expect(() => {
      evs = turn.flatMap((e) => n.push(e)).concat(n.flush());
    }).not.toThrow();

    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ toolCallId: "call_absent_1", input: {} });

    const unparsed = evs.find((e) => e.type === "ext.openai.unparsed") as
      | { native?: unknown }
      | undefined;
    expect(unparsed).toBeDefined();
    expect(unparsed).toMatchObject({ unit: "member", reason: "malformed", name: "arguments" });
    // Distinct from case (a)'s `""` — the field never arrived at all.
    expect(unparsed?.native).toBeNull();
  });

  it("(control) valid arguments: behaves exactly as today — parsed input, no unparsed emission", () => {
    const n = createOpenaiNormalizer();
    const turn = argsDoneTurn("fc_valid_1", "call_valid_1", {
      type: "response.function_call_arguments.done",
      item_id: "fc_valid_1",
      arguments: '{"q":"x"}',
    });
    const evs = turn.flatMap((e) => n.push(e)).concat(n.flush());

    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ toolCallId: "call_valid_1", input: { q: "x" } });
    expect(evs.find((e) => e.type === "ext.openai.unparsed")).toBeUndefined();
  });

  // Reducer-level fold-identity assertion (Task 2b, core-wide fix): a
  // Reducer-level assertion here was previously tried and DROPPED because
  // `reduce()`'s `isClosedEvent` guard returned before updating `#lastSeq`
  // for ext events, so the `ext.openai.unparsed` emission mid-degrade made
  // the following closed event (`tool.args.assembled`) look like a forward
  // seq gap and false-parked the whole fold (reduce.ts push()). That reducer
  // defect is now fixed at its root (seq accounting is universal — every
  // event, folded or not, advances #lastSeq) — this test proves the shipped
  // M46 degrade path (`tool.start, ext.openai.unparsed, tool.args.assembled,
  // …, turn.done`) folds clean end to end.
  it("(reducer fold) the full M46 degrade path (tool.start, ext.openai.unparsed, tool.args.assembled, …, turn.done) folds clean through Reducer — needsResync===false (Task 2b core fix)", () => {
    const n = createOpenaiNormalizer();
    const turn = argsDoneTurn("fc_empty_2", "call_empty_2", {
      type: "response.function_call_arguments.done",
      item_id: "fc_empty_2",
      arguments: "",
    });
    const evs = turn.flatMap((e) => n.push(e)).concat(n.flush());

    // Sanity: the degrade path actually includes a live-only ext emission
    // sandwiched between closed events — otherwise this test wouldn't be
    // exercising the false-park bug at all.
    expect(evs.some((e) => e.type === "ext.openai.unparsed")).toBe(true);

    const r = new Reducer();
    for (const ev of evs) r.push(ev);

    expect(r.needsResync).toBe(false);

    const result = r.result();
    expect(() => AgReduceResult.parse(result)).not.toThrow();

    const turnRecord = result.turns[0];
    expect(turnRecord).toBeDefined();
    // O1 (the honest flush): this round's tool result never arrives, so its
    // deferred success close is released at flush as turn.abort (its usage
    // moves to message.end) — an aborted outcome, and no finishReason.
    expect(turnRecord?.outcome).toMatchObject({ type: "aborted" });
    expect(turnRecord?.finishReason).toBeUndefined();

    const toolCallBlock = result.messages
      .flatMap((m) => m.content)
      .find((b) => b.type === "tool-call" && b.toolCallId === "call_empty_2");
    expect(toolCallBlock).toMatchObject({ input: {} });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 4b — defer a round's close past its pending tool results (INV-MSG).
//
// On the real OpenAI/OpenRouter wire, the `tool_output` run-item arrives AFTER
// `response.completed` (verified by the #128 spike capture — see
// or-responses-regression.test.ts). Forwarding native order verbatim emits
// `tool.done` on an already-closed turn, which `reduce()` correctly parks
// (SPEC §5.0 INV-MSG). Deferring `turn.done` ALONE is not sufficient: reduce()'s
// `message.end` handler also clears the message's open-pointer unconditionally
// (independent of turn state), so a `tool.done` landing after `message.end`
// resync-parks just the same. The facet must stash the round's ENTIRE close —
// message.end AND turn.done — until its pending tool results have landed, then
// replay both immediately after the draining `tool.done` (same push() batch;
// message.end first, so the reducer's INV-MSG binding window never sees a
// block-creating event target a sealed message OR a closed turn) — or, if the
// result never arrives, at `flush()` (the round genuinely completed on the wire).
// ─────────────────────────────────────────────────────────────────────────────

// A tool round trimmed to the REAL late-arrival order: response.completed
// fires BEFORE the tool_output run-item (unlike the T5b `TOOL_TURN` fixture
// above, which — like the real SDK's run-item dispatch in most captures —
// happens to enqueue tool_output first; this fixture pins the problematic
// order explicitly).
const TOOL_TURN_LATE_RESULT: JsonValue[] = [
  rawModel({ type: "response.created", response: { id: "resp_late_1" } }),
  rawModel({
    type: "response.output_item.added",
    item: {
      id: "fc_late_1",
      type: "function_call",
      status: "in_progress",
      arguments: "",
      call_id: "call_late_1",
      name: "get_weather",
    },
  }),
  rawModel({
    type: "response.function_call_arguments.delta",
    item_id: "fc_late_1",
    delta: '{"city":',
  }),
  rawModel({
    type: "response.function_call_arguments.delta",
    item_id: "fc_late_1",
    delta: '"Paris"}',
  }),
  rawModel({
    type: "response.function_call_arguments.done",
    item_id: "fc_late_1",
    arguments: '{"city":"Paris"}',
  }),
  // Native round-close arrives BEFORE the tool_output run-item — the real-wire
  // bug order this task fixes.
  rawModel({
    type: "response.completed",
    response: {
      id: "resp_late_1",
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 5 },
    },
  }),
  // tool_output arrives LATE (after response.completed).
  runItem("tool_output", {
    type: "tool_call_output_item",
    rawItem: {
      type: "function_call_result",
      name: "get_weather",
      callId: "call_late_1",
      status: "completed",
      output: "21C and sunny",
    },
    output: "21C and sunny",
  }),
];

describe("createOpenaiNormalizer — defer turn.done past pending tool results (Task 4b, INV-MSG)", () => {
  it("late tool_output (after response.completed) ⇒ tool.done, then message.end; the turn ends with the app's word", () => {
    const n = createOpenaiNormalizer();
    const evs = [...TOOL_TURN_LATE_RESULT, { type: "__host_complete__" }].flatMap((e) => n.push(e)).concat(n.flush());
    const types = evs.map((e) => e.type);

    // The message ends after the late tool.done, not at response.completed. The turn ends with the
    // app's word: the reply asked for work, so another one could follow.
    expect(types).toEqual([
      "turn.start",
      "message.start",
      "tool.start",
      "tool.args.delta",
      "tool.args.delta",
      "tool.args.assembled",
      "tool.done",
      "message.end",
      "turn.done",
    ]);

    // Full fold: no resync-park, tool-result attached inside the (one) turn.
    const r = new Reducer();
    const fn = createOpenaiNormalizer();
    for (const e of [...TOOL_TURN_LATE_RESULT, { type: "__host_complete__" }]) for (const ev of fn.push(e)) r.push(ev);
    for (const ev of fn.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns).toHaveLength(1);
    expect(res.turns[0]).toMatchObject({ finishReason: "stop", outcome: { type: "success" } });
    const toolResult = res.messages.flatMap((m) => m.content).find((b) => b.type === "tool-result") as {
      content?: Array<{ type?: string; text?: string }>;
      outcome?: string;
    };
    expect(toolResult).toBeDefined();
    expect(toolResult?.outcome).toBe("ok");
    expect(toolResult?.content?.[0]).toMatchObject({ type: "text", text: "21C and sunny" });
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  // O1 (the fold/flush ruling, A.5 INV-TURN/INV-FLUSH + A.6 openai;
  // option 1, "honest flush"): a flush NEVER emits a success
  // turn.done. A close deferred under §8.0 item 14 is released as `paused` (an
  // approval ask outstanding), verbatim (a non-success outcome), or else as
  // message.end carrying the round's usage, then turn.abort{stream-truncated}.
  it("O1 — tool_output never arrives, no approval ask ⇒ flush releases message.end carrying the round's usage, then turn.abort{stream-truncated} — never a success turn.done", () => {
    const n = createOpenaiNormalizer();
    const withoutToolOutput = TOOL_TURN_LATE_RESULT.slice(0, -1);
    const evs = withoutToolOutput.flatMap((e) => n.push(e)).concat(n.flush());
    const types = evs.map((e) => e.type);
    expect(types).not.toContain("tool.done");
    expect(types).not.toContain("turn.done");
    const end = evs.find((e) => e.type === "message.end");
    expect(end).toMatchObject({ usage: { inputTokens: 10, outputTokens: 5 } });
    const abort = evs.find((e) => e.type === "turn.abort");
    expect(abort).toMatchObject({ turnId: "turn_resp_late_1", reason: "stream-truncated" });
    expect(types.indexOf("message.end")).toBeLessThan(types.indexOf("turn.abort"));
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns[0]).toMatchObject({ outcome: { type: "aborted" } });
  });

  it("a no-tools round closes turn.done immediately — deferral never engages", () => {
    const n = createOpenaiNormalizer();
    const evs = TEXT_TURN.flatMap((e) => n.push(e)).concat(n.flush());
    // Identical to the pre-Task-4b order (TEXT_TURN has no tool calls, so the
    // pending set is always empty — closeTurnDone is never deferred).
    expect(evs.map((e) => e.type)).toEqual([
      "turn.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.delta",
      "text.end",
      "message.end",
      "turn.done",
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Stateful createOpenaiNormalizer — T5c: errors / incomplete / refusal /
// __host_error__ sentinel + citations supplement.
//
// Canonical model (plan §"Spike Findings"):
//   - response.incomplete (non-refusal)  → turn.error{code:reason, usage}
//   - response.incomplete (content_filter) → turn.done error-outcome + safety
//   - response.failed                    → turn.error{code, message, usage}
//   - response.completed + pending refusal → turn.done finishReason:"refusal"
//   - __host_error__ sentinel (host feeds on MaxTurnsExceededError) →
//       turn.error{code:"max_turns", usage}; turn open → close it,
//       no turn open → open+close a fresh terminal turn.
//   - message_output_created → citations supplement ONLY (no text re-emit).
// ─────────────────────────────────────────────────────────────────────────────

/** As the API does, a reply's end lists the messages that have streamed, unless a test gives an `output` of its own. */
function rawModel(event: JsonValue): JsonValue {
  const e = event as { type?: string; item_id?: string; delta?: string; item?: { id?: string; type?: string; phase?: JsonValue }; response?: { [k: string]: JsonValue } };
  if (e.type === "response.created") streamed = {};
  if (e.type === "response.output_item.added" && e.item?.type === "message" && e.item.id !== undefined) streamed[e.item.id] = { text: "", ...(e.item.phase !== undefined ? { phase: e.item.phase } : {}) };
  if (e.type === "response.output_text.delta" && e.item_id !== undefined) (streamed[e.item_id] ??= { text: "" }).text += e.delta ?? "";
  const said = Object.entries(streamed).filter(([, { text }]) => text !== "");
  if (e.type !== "response.completed" || e.response === undefined || (Array.isArray(e.response["output"]) && e.response["output"].length > 0) || said.length === 0) return { type: "raw_model_stream_event", data: { type: "model", event } };
  const output = said.map(([id, { text, ...more }]) => ({ type: "message", id, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }], ...more }));
  return { type: "raw_model_stream_event", data: { type: "model", event: { ...(event as object), response: { ...e.response, output } } } };
}

// A `run_item_stream_event` envelope (the SDK's semantic run-item wrapper). Typed
// `JsonValue` so the literals stay cast-free at the `push(native: JsonValue)` seam.
function runItem(name: string, item: JsonValue): JsonValue {
  return { type: "run_item_stream_event", name, item };
}

// The synthetic `__host_error__` terminal sentinel the host feeds on
// `MaxTurnsExceededError`. Returns `JsonValue` — cast-free native input.
function hostError(code: string, message: string, usage?: JsonValue): JsonValue {
  return usage !== undefined
    ? { type: "__host_error__", code, message, usage }
    : { type: "__host_error__", code, message };
}

describe("createOpenaiNormalizer — a reply that the length limit cut", () => {
  it("response.incomplete(max_output_tokens) → turn.done with the finish reason, an error outcome and the usage", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_inc_1" } }),
      rawModel({
        type: "response.incomplete",
        response: {
          id: "resp_inc_1",
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          usage: { input_tokens: 8, output_tokens: 1 },
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.filter((e) => /^turn\.(done|error|abort)$/.test(e.type))).toMatchObject([
      { type: "turn.done", turnId: "turn_resp_inc_1", outcome: { type: "error", code: "max_output_tokens", message: "max_output_tokens" }, finishReason: "token_limit", usage: { inputTokens: 8 } },
    ]);
  });

  it("content_filter incomplete → turn.done error outcome + safety (NOT turn.error)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_cf_2" } }),
      rawModel({
        type: "response.incomplete",
        response: {
          id: "resp_cf_2",
          status: "incomplete",
          incomplete_details: { reason: "content_filter" },
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const done = evs.find((e) => e.type === "turn.done") as {
      finishReason?: string;
      outcome?: { type?: string };
      safety?: Array<{ category?: string; blocked?: boolean }>;
    };
    expect(done).toBeDefined();
    expect(done?.finishReason).toBe("safety_blocked");
    expect(done?.outcome?.type).toBe("error");
    expect(done?.safety?.[0]).toMatchObject({ category: "content_filter", blocked: true });
    expect(evs.find((e) => e.type === "turn.error")).toBeUndefined();
  });
});

describe("createOpenaiNormalizer — response.completed carrying a NON-completed status (openai 7.15.0 ResponseStatus)", () => {
  // Wire truth (openai 7.15.0 `resources/responses/responses.d.ts`): a
  // `response.completed` event carries a FULL `Response` (:1652-1656), whose
  // OPTIONAL `status` (:997) ranges over the whole `ResponseStatus` union
  // (:6186) — `failed`/`cancelled`/`incomplete` included. Closing such a round
  // as a SUCCESS is a wrong MAPPING (not a drop). @openai/agents-openai 0.17.1+
  // rejects these terminal states upstream, but yields the raw `model` carrier
  // this facet closes on BEFORE throwing, so the correct decision has to be made
  // here.
  function completedRound(response: JsonValue): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_status_1" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_status_1", delta: "partial" }),
      rawModel({ type: "response.completed", response }),
    ];
  }
  function runRound(response: JsonValue): AgEvent[] {
    const n = createOpenaiNormalizer();
    return completedRound(response)
      .flatMap((e) => n.push(e))
      .concat(n.flush());
  }
  const USAGE: JsonValue = { input_tokens: 9, output_tokens: 3, total_tokens: 12 };

  it('MIRROR: status "failed" → turn.error carrying the status as code (never a successful close)', () => {
    const evs = runRound({ id: "resp_status_1", status: "failed", usage: USAGE });
    const err = evs.find((e) => e.type === "turn.error") as {
      turnId?: string;
      code?: string;
      message?: string;
      usage?: { inputTokens?: number };
    };
    expect(err).toBeDefined();
    expect(err?.turnId).toBe("turn_resp_status_1");
    expect(err?.code).toBe("failed");
    expect(err?.message).toBe("failed");
    expect(err?.usage?.inputTokens).toBe(9);
    // The wrong mapping this fixes: no turn.done is emitted for this round.
    expect(evs.find((e) => e.type === "turn.done")).toBeUndefined();
    // The open text stream and the message still close (same shape as the
    // `response.incomplete` branch) — no dangling stream, no INV-FLUSH abort.
    expect(evs.filter((e) => e.type === "text.end")).toHaveLength(1);
    expect(evs.filter((e) => e.type === "message.end")).toHaveLength(1);
    expect(evs.find((e) => e.type === "turn.abort")).toBeUndefined();
  });

  it('MIRROR: status "cancelled" → turn.error{code:"cancelled"}, and the fold records an error outcome', () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const round = completedRound({ id: "resp_status_1", status: "cancelled" });
    for (const e of round) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    const res: AgReduceResult = r.result();
    expect(r.needsResync).toBe(false);
    expect(res.turns).toHaveLength(1);
    expect(res.turns[0]).toMatchObject({ outcome: { type: "error", code: "cancelled", message: "cancelled" } });
  });

  it(`MIRROR: status "incomplete" on a response.completed event also errors (upstream's own unsuccessful set)`, () => {
    const evs = runRound({ id: "resp_status_1", status: "incomplete" });
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { type: "error", code: "incomplete" }, finishReason: "unknown" });
    expect(evs.find((e) => e.type === "turn.error")).toBeUndefined();
  });

  it('MIRROR: a self-contradictory response.completed{status:"incomplete"} that ALSO carries incomplete_details.reason prefers the sharper reason as the code', () => {
    // Code fidelity: the `response.incomplete` branch emits `code: reason`. A
    // producer that mislabels the same payload as `response.completed` must not
    // cost the consumer that specificity, so this branch reaches for the reason
    // first and falls back to the bare status only when there is none.
    const evs = runRound({
      id: "resp_status_1",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    });
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { type: "error", code: "max_output_tokens", message: "max_output_tokens" }, finishReason: "token_limit" });
    expect(evs.find((e) => e.type === "turn.error")).toBeUndefined();
  });

  it('a "failed" status carrying an incomplete_details.reason still reports "failed" — the reason preference is scoped to the incomplete status alone', () => {
    const evs = runRound({
      id: "resp_status_1",
      status: "failed",
      incomplete_details: { reason: "max_output_tokens" },
    });
    expect(evs.find((e) => e.type === "turn.error")).toMatchObject({ code: "failed" });
  });

  it('NEGATIVE CONTROL: status "completed" closes the turn as a success, exactly as before', () => {
    const evs = runRound({ id: "resp_status_1", status: "completed", usage: USAGE });
    expect(evs.find((e) => e.type === "turn.error")).toBeUndefined();
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({
      turnId: "turn_resp_status_1",
      outcome: { type: "success" },
      finishReason: "stop",
    });
  });

  it('NEGATIVE CONTROL: an ABSENT status emits a byte-identical stream to status:"completed" (nothing new is carried)', () => {
    const withStatus = runRound({ id: "resp_status_1", status: "completed", usage: USAGE });
    const withoutStatus = runRound({ id: "resp_status_1", usage: USAGE });
    expect(JSON.stringify(withoutStatus)).toBe(JSON.stringify(withStatus));
    expect(withoutStatus.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { type: "success" } });
    expect(withoutStatus.find((e) => e.type === "turn.error")).toBeUndefined();
  });

  it("NEGATIVE CONTROL: a NON-terminal (`in_progress`) or unrecognized server-added status stays on the success path — the facet never invents an outcome from an open enum", () => {
    const baseline = runRound({ id: "resp_status_1", usage: USAGE });
    for (const status of ["in_progress", "queued", "some_future_status"]) {
      const evs = runRound({ id: "resp_status_1", status, usage: USAGE });
      expect(JSON.stringify(evs)).toBe(JSON.stringify(baseline));
    }
  });

  it("the close-once guard still suppresses the DUPLICATE response.completed (exactly one close, still the error one)", () => {
    const n = createOpenaiNormalizer();
    const terminal = rawModel({
      type: "response.completed",
      response: { id: "resp_status_dup", status: "failed", usage: USAGE },
    });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_status_dup" } }),
      terminal,
      terminal, // the SDK emits response.completed TWICE
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const closes = evs.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ type: "turn.error", turnId: "turn_resp_status_dup", code: "failed" });
  });
});

describe("createOpenaiNormalizer — response.failed error arm (T5c)", () => {
  it.each([false, true])("response.failed → turn.error with the code and a fixed text, or its message with carryErrorText: %s", (carryErrorText) => {
    const n = createOpenaiNormalizer({ carryErrorText });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_fail_2" } }),
      rawModel({
        type: "response.failed",
        response: {
          id: "resp_fail_2",
          error: { message: "Rate limit exceeded", code: "rate_limit_exceeded" },
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const err = evs.find((e) => e.type === "turn.error") as {
      turnId?: string;
      message?: string;
      code?: string;
    };
    expect(err).toBeDefined();
    expect(err?.turnId).toBe("turn_resp_fail_2");
    expect(err?.message).toBe(carryErrorText ? "Rate limit exceeded" : REQUEST_FAILED);
    expect(err?.code).toBe("rate_limit_exceeded");
    // Negative control for the 0.6.1 misalignment carry: a plain failure
    // (no `error.misalignment`) emits NO ext.openai.misalignment event —
    // the pre-7.10.0 output is byte-identical.
    expect(evs.some((e) => e.type === "ext.openai.misalignment")).toBe(false);
    expect(evs.some((e) => e.type === "message.start" && Reflect.get(e, "role") === "notice")).toBe(false);
  });

  // openai-node >=7.10.0 (GPT-6 Astra misalignment monitoring): response.failed
  // may carry `error.misalignment {detailed_explanation, error_type, steer{message}}`
  // beside code `misalignment_policy_violation` (synthetic-tested only: the
  // documented auto-stop applies to persisted-reasoning / WebSocket / compaction
  // requests the e2e HTTP path never uses). Remedy-shaped vendor data (ruling A.6, rides 0.7.0;
  // a review condition: the carry must sit in a home that FOLDS):
  // before turn.error the facet emits an adapter NOTICE message — one text block
  // whose text is `detailed_explanation` verbatim (error.message when absent) and
  // whose text.start `_meta["openai/misalignment"]` holds the members that this package knows
  // (incl. steer); a notice names a new one. The live-only ext.openai.misalignment carry
  // is RETIRED (the item-21 one-carrier precedent).
  const MISALIGNMENT = {
    error_type: "potentially_unintended_destructive_activity",
    detailed_explanation: "The model attempted to delete files outside the workspace.",
    steer: { message: "Confirm the deletion scope with the user before continuing." },
    future_key: { nested: true },
  };
  const { future_key: _new, ...LISTED } = MISALIGNMENT;
  function failedWith(respId: string, misalignment: JsonValue | undefined): JsonValue[] {
    const error: { [k: string]: JsonValue } = { message: "Misalignment policy violation", code: "misalignment_policy_violation" };
    if (misalignment !== undefined) error.misalignment = misalignment;
    return [
      rawModel({ type: "response.created", response: { id: respId } }),
      rawModel({ type: "response.output_text.delta", item_id: `msg_${respId}`, delta: "Deleting…" }),
      rawModel({ type: "response.failed", response: { id: respId, error } }),
    ];
  }

  it("remedy-shaped data: response.failed with error.misalignment → an adapter NOTICE message (text = detailed_explanation, text.start _meta carries its known members) right before turn.error; no ext.openai.misalignment", () => {
    const n = createOpenaiNormalizer();
    const evs = failedWith("resp_mis_1", MISALIGNMENT)
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const types = evs.map((e) => e.type);
    expect(types).not.toContain("ext.openai.misalignment");
    const errIdx = types.indexOf("turn.error");
    expect(types.slice(errIdx - 5, errIdx + 1)).toEqual(["message.start", "text.start", "text.delta", "text.end", "message.end", "turn.error"]);
    const notice = evs[errIdx - 5];
    expect(notice).toMatchObject({ type: "message.start", role: "notice", noticeSource: "adapter", turnId: "turn_resp_mis_1" });
    const noticeId = Reflect.get(notice ?? {}, "id");
    expect(evs[errIdx - 4]).toMatchObject({ type: "text.start", messageId: noticeId, _meta: { "openai/misalignment": LISTED } });
    expect(Reflect.get(evs[errIdx - 4]?._meta ?? {}, "openai/misalignment")).toEqual(LISTED);
    expect(evs[errIdx - 6]).toMatchObject({ type: "ext.openai.unparsed", unit: "member", name: "future_key" });
    expect(evs[errIdx - 3]).toMatchObject({ type: "text.delta", delta: MISALIGNMENT.detailed_explanation });
    expect(evs[errIdx - 1]).toMatchObject({ type: "message.end", id: noticeId });
    // The assistant's own message closed BEFORE the notice opened.
    const assistantEnd = types.indexOf("message.end");
    expect(assistantEnd).toBeLessThan(errIdx - 5);
    expect(evs[errIdx]).toMatchObject({ message: REQUEST_FAILED, code: "misalignment_policy_violation" });
    for (const e of evs) expect(() => AgEvent.parse(e)).not.toThrow();
  });

  it("remedy-shaped data (readable + durable): the fold keeps the notice message — its text is the explanation and its block `_meta` holds the misalignment object's known members; no park", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of failedWith("resp_mis_fold", MISALIGNMENT)) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const notice = res.messages.find((m) => m.role === "notice");
    expect(notice).toMatchObject({ role: "notice", noticeSource: "adapter" });
    expect(notice?.content).toEqual([
      expect.objectContaining({ type: "text", text: MISALIGNMENT.detailed_explanation, _meta: { "openai/misalignment": LISTED } }),
    ]);
    expect(res.turns[0]).toMatchObject({ outcome: { type: "error", code: "misalignment_policy_violation" } });
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it.each([false, true])("remedy-shaped data: with no detailed_explanation, the notice text is the fixed text of a failure, or its message with carryErrorText: %s", (carryErrorText) => {
    const n = createOpenaiNormalizer({ carryErrorText });
    const { detailed_explanation: _drop, ...noExplanation } = MISALIGNMENT;
    const evs = failedWith("resp_mis_3", noExplanation)
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const noticeText = evs.find((e) => e.type === "text.delta" && Reflect.get(e, "delta") === (carryErrorText ? "Misalignment policy violation" : REQUEST_FAILED));
    expect(noticeText).toBeDefined();
    expect(evs.find((e) => e.type === "text.start" && Reflect.get(e, "_meta") !== undefined)).toMatchObject({
      _meta: { "openai/misalignment": { error_type: LISTED.error_type, steer: LISTED.steer } },
    });
  });

  it("a malformed (non-object) error.misalignment is ignored, never thrown (Tenet 6)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_mis_2" } }),
      rawModel({
        type: "response.failed",
        response: { id: "resp_mis_2", error: { message: "boom", code: "server_error", misalignment: "nope" } },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.some((e) => e.type === "ext.openai.misalignment")).toBe(false);
    expect(evs.some((e) => e.type === "message.start" && Reflect.get(e, "role") === "notice")).toBe(false);
    expect(evs.some((e) => e.type === "turn.error")).toBe(true);
  });

  // openai-node 7.9.0/7.10.0 widened `incomplete_details.reason` with
  // 'max_messages' and 'steered': a reason with no AgJSON value of its own is kept as it came.
  it("response.incomplete with a new reason ('steered') closes as done and keeps the reason", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_steer_1" } }),
      rawModel({
        type: "response.incomplete",
        response: { id: "resp_steer_1", status: "incomplete", incomplete_details: { reason: "steered" } },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { type: "error", code: "steered" }, finishReason: "unknown", finishReasonRaw: "steered" });
  });
});

describe("createOpenaiNormalizer — refusal arm (T5c)", () => {
  it("message_output_created refusal part → response.completed closes with finishReason:refusal", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_ref_1" } }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "refusal", refusal: "I cannot help with that." }],
          id: "msg_ref_1",
        },
      }),
      rawModel({
        type: "response.completed",
        response: { id: "resp_ref_1", status: "completed" },
      }),
      { type: "__host_complete__" },
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const done = evs.find((e) => e.type === "turn.done") as { finishReason?: string };
    expect(done).toBeDefined();
    expect(done?.finishReason).toBe("refusal");
  });

  // The recorded order: on the live wire every message_output_created run-item
  // lands AFTER its response's response.completed (all recorded instances). The
  // round's terminal therefore reads the refusal from the terminal event's own
  // `response.output`, and a late run-item's refusal never carries into the next
  // round. An unsuccessful terminal ends the stream instead: on the Responses
  // model, @openai/agents 0.18.0 yields the raw response.incomplete and then
  // throws, so no run-item and no tool result follows a content_filter. The
  // content_filter legs feed that order, except the "synthetic order" leg.
  const RU = { input_tokens: 20, output_tokens: 6, total_tokens: 26 };
  const refusalMessage = (id: string) => ({
    type: "message",
    id,
    role: "assistant",
    status: "completed",
    content: [{ type: "refusal", refusal: "I cannot help with that." }],
  });
  const lateRefusalItem = (id: string): JsonValue =>
    runItem("message_output_created", { type: "message_output_item", rawItem: refusalMessage(id) });
  /** With the app's word that the run is over: a refusal alone doesn't close the turn. */
  function runRecorded(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    return [...s, { type: "__host_complete__" }].flatMap((e) => n.push(e)).concat(n.flush());
  }
  const terminals = (evs: AgEvent[], turnId: string): AgEvent[] =>
    evs.filter((e) => (e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error") && Reflect.get(e, "turnId") === turnId);

  it("recorded order: a refusal round closes once, turn.done success with finishReason refusal, read from the response.completed output", () => {
    const evs = runRecorded([
      rawModel({ type: "response.created", response: { id: "resp_rr_1" } }),
      rawModel({ type: "response.completed", response: { id: "resp_rr_1", status: "completed", output: [refusalMessage("msg_rr_1")], usage: RU } }),
      lateRefusalItem("msg_rr_1"),
    ]);
    const t = terminals(evs, "turn_resp_rr_1");
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "refusal" });
  });

  it("recorded order: after a refusal round, the next plain reply ends the turn with finishReason stop (the refusal does not leak)", () => {
    const evs = runRecorded([
      rawModel({ type: "response.created", response: { id: "resp_rr_2a" } }),
      rawModel({ type: "response.completed", response: { id: "resp_rr_2a", status: "completed", output: [refusalMessage("msg_rr_2a")] } }),
      lateRefusalItem("msg_rr_2a"),
      rawModel({ type: "response.created", response: { id: "resp_rr_2b" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_rr_2b", delta: "fine" }),
      // A realistic terminal output: a message whose only part is output_text is no refusal.
      rawModel({
        type: "response.completed",
        response: {
          id: "resp_rr_2b",
          status: "completed",
          output: [{ type: "message", id: "msg_rr_2b", role: "assistant", status: "completed", content: [{ type: "output_text", text: "fine", annotations: [] }] }],
        },
      }),
    ]);
    expect(terminals(evs, "turn_resp_rr_2a")).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, finishReason: "stop" }]);
  });

  it("recorded order: a content_filter round closes once, turn.done error with finishReason safety_blocked and the safety signal", () => {
    const evs = runRecorded([
      rawModel({ type: "response.created", response: { id: "resp_rr_3" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_rr_3", delta: "partial" }),
      rawModel({ type: "response.incomplete", response: { id: "resp_rr_3", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: RU } }),
    ]);
    const t = terminals(evs, "turn_resp_rr_3");
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({
      type: "turn.done",
      outcome: { type: "error" },
      finishReason: "safety_blocked",
      safety: [{ category: "content_filter", blocked: true }],
    });
  });

  // A tool result after a content_filter is not an order 0.18.0 delivers (see
  // above); this leg pins the deferred release for a host or model that does.
  it("synthetic order: a content_filter round deferred behind a pending call is released after that call's tool.done as its error turn.done", () => {
    const evs = runRecorded([
      rawModel({ type: "response.created", response: { id: "resp_rr_4" } }),
      rawModel({ type: "response.output_item.added", item: { id: "fc_rr_4", type: "function_call", call_id: "call_rr_4", name: "echo", arguments: "" } }),
      rawModel({ type: "response.incomplete", response: { id: "resp_rr_4", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: RU } }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_rr_4", status: "completed", output: "ok" },
        output: "ok",
      }),
    ]);
    const iTool = evs.findIndex((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "call_rr_4");
    const t = terminals(evs, "turn_resp_rr_4");
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ type: "turn.done", outcome: { type: "error" }, finishReason: "safety_blocked" });
    expect(evs.indexOf(t[0] as AgEvent)).toBeGreaterThan(iTool);
  });

  it("recorded order: a refusal round deferred behind a pending call ends after that call's tool.done, and the turn has the finish reason of the reply that ends the run", () => {
    const evs = runRecorded([
      rawModel({ type: "response.created", response: { id: "resp_rr_6a" } }),
      rawModel({ type: "response.output_item.added", item: { id: "fc_rr_6", type: "function_call", call_id: "call_rr_6", name: "echo", arguments: "" } }),
      rawModel({ type: "response.completed", response: { id: "resp_rr_6a", status: "completed", output: [refusalMessage("msg_rr_6a")], usage: RU } }),
      lateRefusalItem("msg_rr_6a"),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_rr_6", status: "completed", output: "ok" },
        output: "ok",
      }),
      rawModel({ type: "response.created", response: { id: "resp_rr_6b" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_rr_6b", delta: "fine" }),
      rawModel({
        type: "response.completed",
        response: {
          id: "resp_rr_6b",
          status: "completed",
          output: [{ type: "message", id: "msg_rr_6b", role: "assistant", status: "completed", content: [{ type: "output_text", text: "fine", annotations: [] }] }],
        },
      }),
    ]);
    const iTool = evs.findIndex((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "call_rr_6");
    expect(iTool).toBeGreaterThanOrEqual(0);
    // One turn for both replies. Its reason is the last one's; the refusal keeps its mark on its block.
    const t = terminals(evs, "turn_resp_rr_6a");
    expect(t).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, finishReason: "stop" }]);
    expect(evs.indexOf(t[0] as AgEvent)).toBeGreaterThan(iTool);
    expect(evs.some((e) => e.type === "text.end" || (e.type === "text.start" && JSON.stringify(e).includes("refusal")))).toBe(true);
  });

  it("recorded order: a refusal in any message of the response.completed output closes the round as a refusal, not only in the last", () => {
    const evs = runRecorded([
      rawModel({ type: "response.created", response: { id: "resp_rr_7" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_rr_7b", delta: "fine" }),
      rawModel({
        type: "response.completed",
        response: {
          id: "resp_rr_7",
          status: "completed",
          output: [
            refusalMessage("msg_rr_7a"),
            { type: "message", id: "msg_rr_7b", role: "assistant", status: "completed", content: [{ type: "output_text", text: "fine", annotations: [] }] },
          ],
          usage: RU,
        },
      }),
      lateRefusalItem("msg_rr_7a"),
    ]);
    expect(terminals(evs, "turn_resp_rr_7")).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, finishReason: "refusal" }]);
  });

  it("recorded order: a flush releases a deferred refusal round that never gets its tool result as turn.abort stream-truncated, as it does any deferred success round, its usage on message.end", () => {
    const evs = runRecorded([
      rawModel({ type: "response.created", response: { id: "resp_rr_5" } }),
      rawModel({ type: "response.output_item.added", item: { id: "fc_rr_5", type: "function_call", call_id: "call_rr_5", name: "echo", arguments: "" } }),
      rawModel({ type: "response.completed", response: { id: "resp_rr_5", status: "completed", output: [refusalMessage("msg_rr_5")], usage: RU } }),
      lateRefusalItem("msg_rr_5"),
    ]);
    expect(terminals(evs, "turn_resp_rr_5")).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }]);
    expect(evs.find((e) => e.type === "message.end" && Reflect.get(e, "id") === "msg_turn_resp_rr_5")).toMatchObject({
      usage: { inputTokens: 20, outputTokens: 6 },
    });
  });
});

describe("createOpenaiNormalizer — refusal text", () => {
  // SPEC §8.0 graceful degradation: a normalizer MUST NOT silently drop a
  // native event it can map. A refusal's text is one `text` block in the
  // round's message; its `providerMetadata.type` is the part's own wire
  // discriminant ("refusal"), the marker a replay reads to send a refusal part
  // back. Each round takes the text from ONE source: the raw
  // `response.refusal.delta` / `.done` events when any arrived, else the
  // refusal part itself (the terminal output, or a run-item that lands while
  // the round is open). The order the SDK streams it (no recorded cassette
  // carries a refusal yet): output_item.added → refusal deltas →
  // refusal.done → response.completed (its output carries the part) → the
  // message_output_created run-item, after the close. At @openai/agents
  // 0.18.0 a refusal round with no tool call then ends the run
  // (ModelRefusalError), so a second response follows only a round that
  // also called a tool.
  const TEXT = "I can't help with that.";
  const RU = { input_tokens: 20, output_tokens: 6, total_tokens: 26 };
  const message = (id: string, phase?: string, content: JsonValue[] = [{ type: "refusal", refusal: TEXT }]): JsonValue => ({
    id,
    type: "message",
    status: "completed",
    content,
    ...(phase !== undefined ? { phase } : {}),
    role: "assistant",
  });
  const created = (rid: string): JsonValue => rawModel({ type: "response.created", response: { id: rid } });
  const added = (id: string, phase?: string): JsonValue =>
    rawModel({
      type: "response.output_item.added",
      item: { id, type: "message", status: "in_progress", content: [], ...(phase !== undefined ? { phase } : {}), role: "assistant" },
      output_index: 0,
      sequence_number: 2,
    });
  const refusalDelta = (id: string, delta: string, seq: number, contentIndex = 0): JsonValue =>
    rawModel({ type: "response.refusal.delta", content_index: contentIndex, delta, item_id: id, output_index: 0, sequence_number: seq });
  const refusalDone = (id: string, contentIndex = 0): JsonValue =>
    rawModel({ type: "response.refusal.done", content_index: contentIndex, item_id: id, output_index: 0, refusal: TEXT, sequence_number: 9 });
  const completed = (rid: string, output?: JsonValue[]): JsonValue =>
    rawModel({ type: "response.completed", response: { id: rid, status: "completed", ...(output !== undefined ? { output } : {}), usage: RU } });
  const lateItem = (msg: JsonValue): JsonValue => runItem("message_output_created", { type: "message_output_item", rawItem: msg });

  function run(s: JsonValue[]): { evs: AgEvent[]; r: Reducer; batches: AgEvent[][] } {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    // The app's word that the run is over: a refusal alone doesn't close the turn.
    const batches = [...s, { type: "__host_complete__" }].map((e) => n.push(e));
    const evs = batches.flat().concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    return { evs, r, batches };
  }
  /** The text blocks of the folded message `mid`. */
  const textBlocks = (r: Reducer, mid: string) =>
    (r.result().messages.find((m) => m.id === mid)?.content ?? []).filter((b) => b.type === "text");
  /** Ext events whose JSON carries the refusal text: a second copy. */
  const extCopies = (evs: AgEvent[]) => evs.filter((e) => e.type.startsWith("ext.") && JSON.stringify(e).includes(TEXT));
  /** Every ext event. */
  const exts = (evs: AgEvent[]) => evs.filter((e) => e.type.startsWith("ext."));
  /** The index of the first `type` event whose `key` is `value`; asserts it exists. */
  function at(evs: AgEvent[], type: string, key: string, value: string): number {
    const i = evs.findIndex((e) => e.type === type && Reflect.get(e, key) === value);
    expect(i, `${type} ${key}=${value}`).toBeGreaterThanOrEqual(0);
    return i;
  }
  const turnDone = (evs: AgEvent[]) => evs.filter((e) => e.type === "turn.done");

  it("without the app's word a refusal leaves the turn open: the SDK throws after it, and the app's error closes it as refused", () => {
    const natives = [created("resp_rt_0"), completed("resp_rt_0", [message("msg_rt_0")]), lateItem(message("msg_rt_0"))];
    const ends = (more: JsonValue[]) => {
      const n = createOpenaiNormalizer({ invokeId: "inv1" });
      return [...natives, ...more].flatMap((e) => n.push(e)).concat(n.flush()).filter((e) => e.type.startsWith("turn.") && e.type !== "turn.start");
    };
    expect(ends([])).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }]);
    expect(ends([{ type: "__host_error__", code: "refused", message: "m" }])).toMatchObject([{ type: "turn.done", turnId: "turn_resp_rt_0", finishReason: "refusal", outcome: { type: "error", code: "refused", message: "m" } }]);
  });

  it("in the order the SDK streams it, refusal deltas become one text block in the round's message, marked as a refusal part; the late run-item adds no second copy", () => {
    const { evs, r, batches } = run([
      created("resp_rt_1"),
      added("msg_rt_1", "final_answer"),
      refusalDelta("msg_rt_1", "I can't ", 3),
      refusalDelta("msg_rt_1", "help with that.", 4),
      refusalDone("msg_rt_1"),
      completed("resp_rt_1", [message("msg_rt_1", "final_answer")]),
      lateItem(message("msg_rt_1", "final_answer")),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_1")).toEqual([
      { type: "text", text: TEXT, providerMetadata: { phase: "final_answer", type: "refusal" } },
    ]);
    expect(evs.filter((e) => e.type === "text.start")).toHaveLength(1);
    expect(exts(evs)).toEqual([]);
    expect(at(evs, "text.end", "id", "msg_rt_1:refusal")).toBeLessThan(at(evs, "message.end", "id", "msg_turn_resp_rt_1"));
    // refusal.done seals the block: a refusal part has nothing more to come.
    expect(batches[4]).toMatchObject([{ type: "text.end", id: "msg_rt_1:refusal" }]);
    expect(turnDone(evs)).toMatchObject([{ outcome: { type: "success" }, finishReason: "refusal" }]);
  });

  it("in the order the SDK streams it, with no refusal events, the refusal text comes once from the response.completed output, before the message closes", () => {
    const { evs, r } = run([
      created("resp_rt_2"),
      completed("resp_rt_2", [message("msg_rt_2", "final_answer")]),
      lateItem(message("msg_rt_2", "final_answer")),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_2")).toEqual([
      { type: "text", text: TEXT, providerMetadata: { phase: "final_answer", type: "refusal" } },
    ]);
    expect(exts(evs)).toEqual([]);
    expect(at(evs, "text.end", "id", "msg_rt_2:refusal")).toBeLessThan(at(evs, "message.end", "id", "msg_turn_resp_rt_2"));
    expect(turnDone(evs)).toMatchObject([{ finishReason: "refusal" }]);
  });

  it("refusal.done with no delta before it carries the whole text once, and a commentary phase marks the block interim", () => {
    // No terminal output: the refusal events alone mark the round a refusal.
    const { evs, r } = run([
      created("resp_rt_3"),
      added("msg_rt_3", "commentary"),
      refusalDone("msg_rt_3"),
      completed("resp_rt_3"),
      lateItem(message("msg_rt_3", "commentary")),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_3")).toEqual([
      { type: "text", text: TEXT, phase: "interim", providerMetadata: { phase: "commentary", type: "refusal" } },
    ]);
    expect(evs.filter((e) => e.type === "text.delta")).toMatchObject([{ id: "msg_rt_3:refusal", delta: TEXT }]);
    expect(exts(evs)).toEqual([]);
    expect(turnDone(evs)).toMatchObject([{ finishReason: "refusal" }]);
  });

  it("a refusal run-item that lands while its response is open supplies the text once when no refusal event streamed", () => {
    // No terminal output: the run-item is the round's only refusal source.
    const { evs, r } = run([created("resp_rt_4"), lateItem(message("msg_rt_4")), completed("resp_rt_4")]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_4")).toEqual([{ type: "text", text: TEXT, providerMetadata: { type: "refusal" } }]);
    expect(exts(evs)).toEqual([]);
    expect(turnDone(evs)).toMatchObject([{ finishReason: "refusal" }]);
  });

  it("a refusal run-item after its round closed with no earlier copy rides ext.openai.late-message, marked as a refusal part and anchored to its round", () => {
    const { evs, r } = run([created("resp_rt_5"), completed("resp_rt_5"), lateItem(message("msg_rt_5", "final_answer"))]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_5")).toEqual([]);
    const late = evs.filter((e) => e.type === "ext.openai.late-message");
    expect(late).toHaveLength(1);
    expect(late[0]).toMatchObject({
      text: TEXT,
      partType: "refusal",
      itemId: "msg_rt_5",
      phase: "final_answer",
      forTurnId: "turn_resp_rt_5",
    });
    expect(exts(evs)).toHaveLength(1);
  });

  it("each response takes its refusal source afresh: a refusal round that also called a tool, then the next response's refusal, carry one copy each", () => {
    // Neither response streams refusal events, so each takes its text from
    // its own terminal output; the second response's source depends on the
    // per-round reset. The first round defers behind its call.
    const fc = { type: "function_call", id: "fc_rt_6", call_id: "call_rt_6", name: "echo", arguments: "{}", status: "completed" };
    const { evs, r } = run([
      created("resp_rt_6a"),
      rawModel({ type: "response.output_item.added", item: { ...fc, arguments: "", status: "in_progress" }, output_index: 1, sequence_number: 3 }),
      completed("resp_rt_6a", [message("msg_rt_6a"), fc]),
      lateItem(message("msg_rt_6a")),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_rt_6", status: "completed", output: "ok" },
        output: "ok",
      }),
      created("resp_rt_6b"),
      completed("resp_rt_6b", [message("msg_rt_6b")]),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_6a")).toEqual([{ type: "text", text: TEXT, providerMetadata: { type: "refusal" } }]);
    expect(textBlocks(r, "msg_turn_resp_rt_6b")).toEqual([{ type: "text", text: TEXT, providerMetadata: { type: "refusal" } }]);
    expect(exts(evs)).toEqual([]);
    const iTool = at(evs, "tool.done", "toolCallId", "call_rt_6");
    const doneA = evs.findIndex((e) => e.type === "turn.done" && Reflect.get(e, "turnId") === "turn_resp_rt_6a");
    expect(doneA).toBeGreaterThan(iTool);
    expect(turnDone(evs)).toMatchObject([{ turnId: "turn_resp_rt_6a", finishReason: "refusal" }]);
  });

  it("a refusal stream its response closes before refusal.done ends with the round, which closes as a refusal", () => {
    const { evs, r } = run([created("resp_rt_7"), refusalDelta("msg_rt_7", "I can't ", 3), completed("resp_rt_7")]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_7")).toEqual([{ type: "text", text: "I can't ", providerMetadata: { type: "refusal" } }]);
    expect(at(evs, "text.end", "id", "msg_rt_7:refusal")).toBeLessThan(at(evs, "message.end", "id", "msg_turn_resp_rt_7"));
    expect(turnDone(evs)).toMatchObject([{ outcome: { type: "success" }, finishReason: "refusal" }]);
  });

  it("a refusal that was also cut or filtered closes as an error that still says so, and its text is shown once", () => {
    const ended = (type: string, response: { [k: string]: JsonValue }): { evs: AgEvent[]; r: Reducer } =>
      run([
        created("resp_t_cut"),
        added("msg_t_cut"),
        refusalDelta("msg_t_cut", TEXT, 5),
        rawModel({ type, response: { id: "resp_t_cut", output: [message("msg_t_cut")], usage: RU, ...response } }),
        lateItem(message("msg_t_cut")),
      ]);
    const terminal = (evs: AgEvent[]): AgEvent[] => evs.filter((ev) => ev.type === "turn.done" || ev.type === "turn.error" || ev.type === "turn.abort");
    const limit = { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
    const filter = { status: "incomplete", incomplete_details: { reason: "content_filter" } };
    for (const type of ["response.incomplete", "response.completed"]) {
      const cut = ended(type, limit);
      expect(terminal(cut.evs)).toMatchObject([{ type: "turn.done", outcome: { type: "error", code: "max_output_tokens", message: "max_output_tokens" }, finishReason: "refusal" }]);
      expect(textBlocks(cut.r, "msg_turn_resp_t_cut")).toMatchObject([{ text: TEXT, providerMetadata: { type: "refusal" } }]);
      const filtered = ended(type, filter);
      expect(terminal(filtered.evs)).toMatchObject([{ type: "turn.done", outcome: { type: "error" }, finishReason: "safety_blocked", safety: [{ category: "content_filter", blocked: true }] }]);
      expect(textBlocks(filtered.r, "msg_turn_resp_t_cut")).toMatchObject([{ text: TEXT }]);
      expect(cut.r.needsResync || filtered.r.needsResync).toBe(false);
    }
    // The event alone says it, too.
    expect(terminal(ended("response.incomplete", {}).evs)).toMatchObject([{ type: "turn.done", outcome: { type: "error", code: "incomplete" }, finishReason: "refusal" }]);
    for (const status of ["failed", "cancelled"]) expect(terminal(ended("response.completed", { status }).evs)).toMatchObject([{ type: "turn.done", outcome: { type: "error", code: status }, finishReason: "refusal" }]);
    // The stored turn says both. A cut reply with no refusal has the other finish reason.
    expect(ended("response.incomplete", limit).r.result().turns).toMatchObject([{ outcome: { type: "error", code: "max_output_tokens" }, finishReason: "refusal" }]);
    const plain = run([created("resp_t_p"), rawModel({ type: "response.incomplete", response: { id: "resp_t_p", output: [], ...limit } })]);
    expect(terminal(plain.evs)).toMatchObject([{ type: "turn.done", outcome: { type: "error", code: "max_output_tokens" }, finishReason: "token_limit" }]);
    expect(terminal(ended("response.completed", { status: "completed" }).evs)).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, finishReason: "refusal" }]);
  });

  it("a refused and cut reply that also called a tool waits for the result, then closes as the error", () => {
    const natives = [
      created("resp_t_w"),
      rawModel({ type: "response.output_item.added", item: { id: "fc_w", type: "function_call", call_id: "call_w", name: "echo", arguments: "" } }),
      rawModel({ type: "response.incomplete", response: { id: "resp_t_w", status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [message("msg_t_w")], usage: RU } }),
    ];
    const result = runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "echo", callId: "call_w", status: "completed", output: "ok" }, output: "ok" });
    const asked = runItem("tool_approval_requested", { type: "tool_approval_item", rawItem: { type: "function_call", callId: "call_w", name: "echo", arguments: "{}" } });
    const error = { outcome: { type: "error", code: "max_output_tokens" }, finishReason: "refusal" };
    const closes = (more: JsonValue[]): { types: string[]; turns: unknown[] } => {
      const { evs, r } = run([...natives, ...more]);
      expect(r.needsResync).toBe(false);
      return { types: evs.map((ev) => ev.type).filter((type) => type === "tool.done" || type === "turn.done" || type === "turn.error" || type === "turn.abort"), turns: r.result().turns };
    };
    const landed = closes([result]);
    expect(landed.types).toEqual(["tool.done", "turn.done"]);
    expect(landed.turns).toMatchObject([error]);
    // No result: the same close at the end of the stream. An approval that waits: paused.
    expect(closes([]).turns).toMatchObject([error]);
    expect(closes([asked]).turns).toMatchObject([{ outcome: { type: "paused", asks: [{ toolCallId: "call_w" }] }, finishReason: "refusal" }]);
  });

  it("a refusal stream cut off by response.failed or by the end of the stream ends before its message closes", () => {
    const failed = run([
      created("resp_rt_8a"),
      refusalDelta("msg_rt_8a", "I can't ", 3),
      rawModel({ type: "response.failed", response: { id: "resp_rt_8a", error: { message: "boom", code: "server_error" } } }),
    ]);
    const cut = run([created("resp_rt_8b"), refusalDelta("msg_rt_8b", "I can't ", 3)]);
    for (const [{ evs, r }, id] of [
      [failed, "8a"],
      [cut, "8b"],
    ] as const) {
      expect(r.needsResync).toBe(false);
      expect(textBlocks(r, `msg_turn_resp_rt_${id}`)).toEqual([{ type: "text", text: "I can't ", providerMetadata: { type: "refusal" } }]);
      expect(at(evs, "text.end", "id", `msg_rt_${id}:refusal`)).toBeLessThan(at(evs, "message.end", "id", `msg_turn_resp_rt_${id}`));
    }
  });

  it("an output_text part and a refusal part of one message item stay two blocks, and a phase only the run-item knows rides one late-phase for the item", () => {
    const both: JsonValue[] = [
      { type: "output_text", text: "Here is part.", annotations: [] },
      { type: "refusal", refusal: TEXT },
    ];
    const { evs, r } = run([
      created("resp_rt_9"),
      added("msg_rt_9"),
      rawModel({ type: "response.output_text.delta", content_index: 0, delta: "Here is part.", item_id: "msg_rt_9", output_index: 0, sequence_number: 3 }),
      rawModel({ type: "response.output_text.done", content_index: 0, item_id: "msg_rt_9", output_index: 0, text: "Here is part.", sequence_number: 4 }),
      refusalDelta("msg_rt_9", TEXT, 5, 1),
      refusalDone("msg_rt_9", 1),
      completed("resp_rt_9", [message("msg_rt_9", undefined, both)]),
      lateItem(message("msg_rt_9", "final_answer", both)),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_9")).toEqual([
      { type: "text", text: "Here is part." },
      { type: "text", text: TEXT, providerMetadata: { type: "refusal" } },
    ]);
    expect(exts(evs)).toMatchObject([{ type: "ext.openai.late-phase", itemId: "msg_rt_9", phase: "final_answer" }]);
  });

  it("a phase only the late run-item knows, after its refusal block ended, rides ext.openai.late-phase", () => {
    const { evs, r } = run([
      created("resp_rt_10"),
      added("msg_rt_10"),
      refusalDelta("msg_rt_10", TEXT, 3),
      refusalDone("msg_rt_10"),
      completed("resp_rt_10", [message("msg_rt_10")]),
      lateItem(message("msg_rt_10", "final_answer")),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_10")).toEqual([{ type: "text", text: TEXT, providerMetadata: { type: "refusal" } }]);
    expect(evs.filter((e) => e.type === "ext.openai.late-phase")).toMatchObject([{ itemId: "msg_rt_10", phase: "final_answer" }]);
    expect(extCopies(evs)).toEqual([]);
  });

  it("a refusal block's phase does not stand in for its item's output_text block, whose late phase still rides ext.openai.late-phase once", () => {
    const both: JsonValue[] = [
      { type: "output_text", text: "Here is part.", annotations: [] },
      { type: "refusal", refusal: TEXT },
    ];
    const { evs, r } = run([
      created("resp_rt_11"),
      rawModel({ type: "response.output_text.delta", content_index: 0, delta: "Here is part.", item_id: "msg_rt_11", output_index: 0, sequence_number: 3 }),
      completed("resp_rt_11", [message("msg_rt_11", "final_answer", both)]),
      lateItem(message("msg_rt_11", "final_answer", both)),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_11")).toEqual([
      { type: "text", text: "Here is part." },
      { type: "text", text: TEXT, providerMetadata: { phase: "final_answer", type: "refusal" } },
    ]);
    expect(evs.filter((e) => e.type === "ext.openai.late-phase")).toMatchObject([{ itemId: "msg_rt_11", phase: "final_answer" }]);
  });

  it("two id-less refusal parts in the response.completed output stay two blocks with distinct ids", () => {
    const idless = (text: string): JsonValue => ({ type: "message", status: "completed", content: [{ type: "refusal", refusal: text }], role: "assistant" });
    const { evs, r } = run([created("resp_rt_12"), completed("resp_rt_12", [idless("No."), idless("Still no.")])]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_12")).toEqual([
      { type: "text", text: "No.", providerMetadata: { type: "refusal" } },
      { type: "text", text: "Still no.", providerMetadata: { type: "refusal" } },
    ]);
    expect(evs.filter((e) => e.type === "text.start").map((e) => Reflect.get(e, "id"))).toEqual([
      "msg_turn_resp_rt_12:refusal",
      "msg_turn_resp_rt_12:refusal:2",
    ]);
  });

  it("a refusal part streamed after an output_text part of the same item takes the phase that output_text block already carried", () => {
    const both: JsonValue[] = [
      { type: "output_text", text: "Here is part.", annotations: [] },
      { type: "refusal", refusal: TEXT },
    ];
    const { evs, r } = run([
      created("resp_rt_13"),
      added("msg_rt_13", "commentary"),
      rawModel({ type: "response.output_text.delta", content_index: 0, delta: "Here is part.", item_id: "msg_rt_13", output_index: 0, sequence_number: 3 }),
      rawModel({ type: "response.output_text.done", content_index: 0, item_id: "msg_rt_13", output_index: 0, text: "Here is part.", sequence_number: 4 }),
      refusalDelta("msg_rt_13", TEXT, 5, 1),
      refusalDone("msg_rt_13", 1),
      completed("resp_rt_13", [message("msg_rt_13", "commentary", both)]),
      lateItem(message("msg_rt_13", "commentary", both)),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_13")).toEqual([
      { type: "text", text: "Here is part.", phase: "interim", providerMetadata: { phase: "commentary" } },
      { type: "text", text: TEXT, phase: "interim", providerMetadata: { phase: "commentary", type: "refusal" } },
    ]);
    expect(exts(evs)).toEqual([]);
  });

  it("an empty refusal part in the response.completed output lands as an empty refusal block with no text.delta", () => {
    const { evs, r } = run([created("resp_rt_14"), completed("resp_rt_14", [message("msg_rt_14", undefined, [{ type: "refusal", refusal: "" }])])]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_14")).toEqual([{ type: "text", text: "", providerMetadata: { type: "refusal" } }]);
    expect(evs.filter((e) => e.type === "text.delta")).toEqual([]);
    expect(turnDone(evs)).toMatchObject([{ finishReason: "refusal" }]);
  });

  it("a run-item refusal part whose text is not a string adds no block, and the round still closes as a refusal", () => {
    const { evs, r } = run([
      created("resp_rt_15"),
      lateItem(message("msg_rt_15", undefined, [{ type: "refusal", refusal: 42 }])),
      completed("resp_rt_15"),
    ]);
    expect(r.needsResync).toBe(false);
    expect(textBlocks(r, "msg_turn_resp_rt_15")).toEqual([]);
    expect(evs.filter((e) => e.type === "error" || e.type.startsWith("ext."))).toEqual([]);
    expect(turnDone(evs)).toMatchObject([{ finishReason: "refusal" }]);
  });
});

describe("createOpenaiNormalizer — __host_error__ sentinel (T5c)", () => {
  it("with an OPEN turn → closes that turn with turn.error{code:max_turns, usage}", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_mt_1" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it1", delta: "thinking" }),
      // Host catches MaxTurnsExceededError and feeds the synthetic sentinel.
      hostError("max_turns", "Max turns (1) exceeded", {
        inputTokens: 12,
        outputTokens: 3,
        cumulative: false,
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const err = evs.find((e) => e.type === "turn.error") as {
      turnId?: string;
      code?: string;
      message?: string;
      usage?: { inputTokens?: number };
    };
    expect(err).toBeDefined();
    expect(err?.turnId).toBe("turn_resp_mt_1");
    expect(err?.code).toBe("max_turns");
    expect(err?.message).toBe("Max turns (1) exceeded");
    expect(err?.usage?.inputTokens).toBe(12);
    // The turn.error closes the already-open turn → no separate turn.done.
    expect(evs.find((e) => e.type === "turn.done")).toBeUndefined();
    // A well-formed turn: exactly one turn.start precedes the turn.error.
    const starts = evs.filter((e) => e.type === "turn.start");
    expect(starts).toHaveLength(1);
    const startIdx = evs.findIndex((e) => e.type === "turn.start");
    const errIdx = evs.findIndex((e) => e.type === "turn.error");
    expect(startIdx).toBeLessThan(errIdx);
  });

  it("the host error's usage reaches turn.error with every key the host built, in its order, except an own __proto__ key at any depth", () => {
    const ownProtoPaths = (v: unknown, path = ""): string[] => {
      if (v === null || typeof v !== "object") return [];
      const out: string[] = [];
      for (const k of Object.keys(v)) {
        if (k === "__proto__") out.push(path || ".");
        out.push(...ownProtoPaths(Reflect.get(v, k), `${path}.${k}`));
      }
      return out;
    };
    const sentinel = (usage: string): unknown => JSON.parse(`{"type":"__host_error__","code":"max_turns","message":"Max turns (1) exceeded","usage":${usage}}`);
    const run = (usage: string): AgEvent[] => {
      const n = createOpenaiNormalizer({ invokeId: "inv1" });
      return n.push(rawModel({ type: "response.created", response: { id: "resp_hu" } })).concat(n.push(sentinel(usage)), n.flush());
    };
    const planted = '{"outputTokens":3,"__proto__":{"inputTokens":999},"inputTokens":12,"byModel":{"m":{"__proto__":{"x":1},"inputTokens":1}},"hostField":7}';
    expect(ownProtoPaths(JSON.parse(planted))).toEqual([".", ".byModel.m"]);
    const evs = run(planted);
    const usage = Reflect.get(evs.find((e) => e.type === "turn.error") ?? {}, "usage");
    expect(ownProtoPaths(usage)).toEqual([]);
    expect(Object.getPrototypeOf(usage)).toBe(Object.prototype);
    expect(JSON.stringify(usage)).toBe('{"outputTokens":3,"inputTokens":12,"byModel":{"m":{"inputTokens":1}},"hostField":7}');
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(ownProtoPaths(r.result())).toEqual([]);
    // Without the key, the usage reaches turn.error byte-identical.
    const plain = '{"outputTokens":3,"inputTokens":12,"byModel":{"m":{"inputTokens":1}},"hostField":7}';
    expect(JSON.stringify(Reflect.get(run(plain).find((e) => e.type === "turn.error") ?? {}, "usage"))).toBe(plain);
  });

  it("a host error whose usage is not a usage closes turn.error without one and names it in a notice", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const evs = n
      .push(JSON.parse('{"type":"__host_error__","code":"max_turns","message":"Max turns (1) exceeded","usage":{"inputTokens":"12"}}'))
      .concat(n.flush());
    const err = evs.find((e) => e.type === "turn.error");
    expect(err).toMatchObject({ code: "max_turns" });
    expect(err).not.toHaveProperty("usage");
    expect(evs.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ unit: "member", reason: "malformed", name: "usage" }]);
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
  });

  it("a run that reached its step limit: its one turn ends as the error, with the replies' usage and what the app adds", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_mt_2" } }),
      rawModel({ type: "response.completed", response: { id: "resp_mt_2", status: "completed", usage: { input_tokens: 5, output_tokens: 2 } } }),
      hostError("max_turns", "Max turns (2) exceeded", { inputTokens: 20, outputTokens: 4, cumulative: false }),
    ].flatMap((e) => n.push(e)).concat(n.flush());
    expect(evs.filter((e) => e.type.startsWith("turn."))).toMatchObject([
      { type: "turn.start", turnId: "turn_resp_mt_2" },
      { type: "turn.error", turnId: "turn_resp_mt_2", code: "max_turns", usage: { inputTokens: 25, outputTokens: 6 } },
    ]);
  });

  it("reduces cleanly to an errored turn (fold-identity, no needsResync)", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const corpus: JsonValue[] = [
      rawModel({ type: "response.created", response: { id: "resp_mt_3" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it1", delta: "partial" }),
      hostError("max_turns", "Max turns exceeded", {
        inputTokens: 9,
        outputTokens: 1,
        cumulative: false,
      }),
    ];
    for (const e of corpus) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns).toHaveLength(1);
    expect(res.turns[0]?.outcome).toMatchObject({ type: "error", code: "max_turns" });
    expect(res.turns[0]?.usage).toMatchObject({ inputTokens: 9 });
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });
});

describe("createOpenaiNormalizer — message_output_created citations carrier (audit M22)", () => {
  it("attaches citations to text.end and does NOT re-emit text as a supplement", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_cit_1" } }),
      // Text streamed from the raw delta (the authoritative text source).
      rawModel({
        type: "response.output_text.delta",
        item_id: "it_cit",
        delta: "Paris is the capital of France.",
      }),
      rawModel({
        type: "response.output_text.done",
        item_id: "it_cit",
        text: "Paris is the capital of France.",
      }),
      // The run-item arrives at the end carrying the annotated part (citations).
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "Paris is the capital of France.",
              annotations: [
                {
                  type: "url_citation",
                  url: "https://example.com/france",
                  title: "France",
                  start_index: 0,
                  end_index: 5,
                },
              ],
            },
          ],
          id: "msg_cit_1",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_cit_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    // No id-less duplicate supplement block — citations ride text.end.
    expect(evs.find((e) => e.type === "content.block")).toBeUndefined();
    const textEnd = evs.find((e) => e.type === "text.end") as {
      id?: string;
      citations?: Array<{ url?: string }>;
    };
    expect(textEnd).toBeDefined();
    expect(textEnd?.id).toBe("it_cit");
    expect(textEnd?.citations?.[0]?.url).toBe("https://example.com/france");
    // Text was NOT re-emitted: exactly ONE text.delta (from the raw delta path),
    // not a second one from the run-item.
    const deltas = evs.filter((e) => e.type === "text.delta");
    expect(deltas).toHaveLength(1);
  });

  it("folds to exactly ONE text block, with citations attached (no duplicate-fold)", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const stream = [
      rawModel({ type: "response.created", response: { id: "resp_cit_2" } }),
      rawModel({
        type: "response.output_text.delta",
        item_id: "it_cit2",
        delta: "Paris is the capital of France.",
      }),
      rawModel({
        type: "response.output_text.done",
        item_id: "it_cit2",
        text: "Paris is the capital of France.",
      }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "Paris is the capital of France.",
              annotations: [{ type: "url_citation", url: "https://example.com/france", start_index: 0, end_index: 5 }],
            },
          ],
          id: "msg_cit_2",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_cit_2", status: "completed" } }),
    ];
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    const blocks = r.result().messages[0]?.content ?? [];
    const textBlocks = blocks.filter((b) => b.type === "text");
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0]).toMatchObject({
      type: "text",
      text: "Paris is the capital of France.",
      citations: [{ kind: "url", url: "https://example.com/france" }],
    });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("does NOT emit a content.block when the message has no annotations", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_noann_1" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it_na", delta: "Done." }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Done." }],
          id: "msg_noann_1",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_noann_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "content.block")).toBeUndefined();
    const textEnd = evs.find((e) => e.type === "text.end") as { citations?: unknown };
    expect(textEnd).toBeDefined();
    expect(textEnd?.citations).toBeUndefined();
  });

  it("late arrival (response.completed lands FIRST, #128 live-proven ordering): annotations carry losslessly via ext.openai.late-citations, no phantom turn/message events", () => {
    const n = createOpenaiNormalizer();
    const rawAnnotations = [
      {
        type: "url_citation",
        url: "https://example.com/france",
        title: "France",
        start_index: 0,
        end_index: 5,
      },
    ];
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_late_cit" } }),
      rawModel({
        type: "response.output_text.delta",
        item_id: "it_late",
        delta: "Paris is the capital of France.",
      }),
      rawModel({
        type: "response.output_text.done",
        item_id: "it_late",
        text: "Paris is the capital of France.",
      }),
      // Terminal close arrives FIRST — the live-proven #128 ordering.
      rawModel({ type: "response.completed", response: { id: "resp_late_cit", status: "completed" } }),
      // The run-item lands AFTER the round already closed, carrying the annotated part.
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "Paris is the capital of France.",
              annotations: rawAnnotations,
            },
          ],
          id: "msg_late_cit_1",
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    // No phantom turn/message events synthesized for the late run-item — exactly
    // one of each from the ORIGINAL round (never re-open via ensureResponseOpen).
    const types = evs.map((e) => e.type);
    expect(types.filter((t) => t === "turn.start")).toHaveLength(1);
    expect(types.filter((t) => t === "message.start")).toHaveLength(1);
    expect(types.filter((t) => t === "turn.done")).toHaveLength(1);
    expect(types.filter((t) => t === "message.end")).toHaveLength(1);

    // The annotations survive losslessly on the ext channel instead of being
    // silently dropped by the late-arrival guard.
    const lateCitations = evs.find((e) => e.type === "ext.openai.late-citations") as {
      itemId?: string;
      annotations?: unknown;
    };
    expect(lateCitations).toBeDefined();
    expect(lateCitations?.itemId).toBe("msg_late_cit_1");
    expect(lateCitations?.annotations).toEqual(rawAnnotations);
  });
});

describe("createOpenaiNormalizer — id-less synthesized final message (agents-core ≥0.13.2 errorHandlers.invalidFinalOutput)", () => {
  // agents-core 0.13.2's invalidFinalOutput recovery pushes a final assistant
  // message via createRunErrorFinalOutputItem (errorHandlers.mjs:23 →
  // helpers/message.mjs:45-59): NO id, NO annotations, NO preceding
  // response.output_text.delta events, arriving past the terminal close. Its
  // text is the SDK-reported final output: a message of the run, never lost and never on a closed turn.
  const SYNTHESIZED_TEXT = "I could not produce the requested structured output.";
  const CORPUS: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_inv_final" } }),
    // The model's own (schema-invalid) output streamed normally…
    rawModel({ type: "response.output_text.delta", item_id: "it_inv", delta: '{"oops": tru' }),
    rawModel({ type: "response.output_text.done", item_id: "it_inv", text: '{"oops": tru' }),
    // …the round closed…
    rawModel({ type: "response.completed", response: { id: "resp_inv_final", status: "completed" } }),
    // …then the handler-synthesized id-less message lands (exact rawItem shape
    // from helpers/message.mjs:45-59 — no id, no annotations).
    runItem("message_output_created", {
      type: "message_output_item",
      rawItem: {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: SYNTHESIZED_TEXT }],
      },
    }),
  ];

  it("the handler's answer becomes a message without a model, marked, on a turn of its own once the run's turn is closed", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const batches = CORPUS.map((e) => n.push(e));
    const own = batches.at(-1) ?? [];
    expect(own.map((e) => e.type)).toEqual(["turn.start", "message.start", "text.start", "text.delta", "text.end", "message.end", "turn.done"]);
    expect(own[1]).toMatchObject({ role: "assistant" });
    expect(own[1]).not.toHaveProperty("model");
    expect(own[2]).toMatchObject({ providerMetadata: { type: "synthesized" } });
    expect(own[3]).toMatchObject({ delta: SYNTHESIZED_TEXT });
    expect(own[5]).not.toHaveProperty("usage");
    expect(own[6]).toMatchObject({ outcome: { type: "success" }, finishReason: "unknown" });
    expect(own[6]).not.toHaveProperty("usage");
    // Once in the chat, and on no other carrier.
    expect(batches.flat().some((e) => e.type === "ext.openai.late-message")).toBe(false);
    expect(n.flush()).toEqual([]);
  });

  it("the handler's answer joins the run's turn while that is open, and the app's word closes it", () => {
    const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
    const r = new Reducer();
    for (const e of [...CORPUS, { type: "__host_complete__", result: { ok: false } }]) for (const ev of n.push(e)) r.push(ev);
    expect(n.flush()).toEqual([]);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns).toMatchObject([{ turnId: "turn_resp_inv_final", outcome: { type: "success", result: { ok: false } }, finishReason: "stop" }]);
    expect(r.result().messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : b.type)))).toEqual([['{"oops": tru'], [SYNTHESIZED_TEXT]]);
  });

  it("a message without an id that repeats a text of the last reply is not sent again", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const evs = [...CORPUS.slice(0, -1), runItem("message_output_created", { type: "message_output_item", rawItem: { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: '{"oops": tru' }] } })].flatMap((e) => n.push(e)).concat(n.flush());
    expect(evs.filter((e) => e.type === "text.start")).toHaveLength(1);
    expect(evs.some((e) => e.type.startsWith("ext."))).toBe(false);
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
  });

  it("fold-identity: the corpus reduces cleanly (needsResync=false)", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of CORPUS) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.result().turns).toHaveLength(2);
    expect(r.needsResync).toBe(false);
  });

  it("id-less synthesized message arriving while a text stream is STILL OPEN never consumes the FIFO stream (review finding: mis-correlation interleaving)", () => {
    const n = createOpenaiNormalizer();
    const pushed = [
      rawModel({ type: "response.created", response: { id: "resp_open_synth" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it_open", delta: "streaming…" }),
      // Synthesized id-less item lands BEFORE the terminal close, stream open.
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: SYNTHESIZED_TEXT }],
        },
      }),
      // The model's own id'd message closes its genuine stream afterwards.
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "streaming…" }],
          id: "msg_open_1",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_open_synth", status: "completed" } }),
    ].flatMap((e) => n.push(e));
    const evs = pushed.concat(n.flush());

    // The synthesized text rides ext; the genuine stream still gets its own
    // text.end (the id'd run-item found it un-consumed).
    const late = evs.find((e) => e.type === "ext.openai.late-message") as { text?: unknown };
    expect(late?.text).toBe(SYNTHESIZED_TEXT);
    expect(evs.filter((e) => e.type === "text.end")).toHaveLength(1);
  });

  it("never throws on an envelope-only-validated output_text part MISSING `text` (push() never-throw contract)", () => {
    const n = createOpenaiNormalizer();
    const push = (): unknown[] => [
      rawModel({ type: "response.created", response: { id: "resp_malformed" } }),
      rawModel({ type: "response.completed", response: { id: "resp_malformed", status: "completed" } }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text" }], // no `text` — malformed/partial wire
        },
      }),
    ].flatMap((e) => n.push(e));
    expect(push).not.toThrow();
    expect(push().find((e: unknown) => (e as { type?: string }).type === "ext.openai.late-message")).toBeUndefined();
  });

  it("id-less post-close part WITH annotations is a message, and its annotations ride the late-citations channel", () => {
    const n = createOpenaiNormalizer();
    const rawAnnotations = [
      { type: "url_citation", url: "https://example.com", start_index: 0, end_index: 4 },
    ];
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_idless_ann" } }),
      rawModel({ type: "response.completed", response: { id: "resp_idless_ann", status: "completed" } }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "cited", annotations: rawAnnotations }],
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "text.delta")).toMatchObject({ delta: "cited" });
    const citations = evs.find((e) => e.type === "ext.openai.late-citations") as {
      annotations?: unknown;
    };
    expect(citations?.annotations).toEqual(rawAnnotations);
  });

  it("an id'd late run-item (#128 ordering) still takes the late-citations path — no late-message", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_idd_late" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it_idd", delta: "Hi" }),
      rawModel({ type: "response.output_text.done", item_id: "it_idd", text: "Hi" }),
      rawModel({ type: "response.completed", response: { id: "resp_idd_late", status: "completed" } }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Hi" }],
          id: "msg_idd_late_1",
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "ext.openai.late-message")).toBeUndefined();
  });

  it("an id'd post-close part carries phase via ext.openai.late-phase (live 0.14.0 wire ordering — census-caught)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_late_phase" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it_lp", delta: "Done" }),
      rawModel({ type: "response.output_text.done", item_id: "it_lp", text: "Done" }),
      rawModel({ type: "response.completed", response: { id: "resp_late_phase", status: "completed" } }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Done" }],
          id: "msg_lp_1",
          phase: "final_answer",
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const late = evs.find((e) => e.type === "ext.openai.late-phase") as {
      itemId?: unknown;
      phase?: unknown;
    };
    expect(late).toBeDefined();
    expect(late.itemId).toBe("msg_lp_1");
    expect(late.phase).toBe("final_answer");
    // The closed message gained nothing: no text.end after the close, no late-message.
    expect(evs.find((e) => e.type === "ext.openai.late-message")).toBeUndefined();
  });

  it("an id'd post-close part WITHOUT phase emits no late-phase (0.13.5-shaped negative control)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_lp_neg" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it_lpn", delta: "Hi" }),
      rawModel({ type: "response.output_text.done", item_id: "it_lpn", text: "Hi" }),
      rawModel({ type: "response.completed", response: { id: "resp_lp_neg", status: "completed" } }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Hi" }],
          id: "msg_lpn_1",
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "ext.openai.late-phase")).toBeUndefined();
  });
});

describe("createOpenaiNormalizer — capstone fold-identity over a combined corpus (T5c)", () => {
  it("text + tool + a terminal error reduce cleanly (needsResync=false) and round-trip", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    // A terminal-error turn appended to the text + tool corpora.
    const ERROR_TURN: JsonValue[] = [
      rawModel({ type: "response.created", response: { id: "resp_err_cap" } }),
      rawModel({ type: "response.output_text.delta", item_id: "it_err", delta: "Working" }),
      rawModel({
        type: "response.failed",
        response: {
          id: "resp_err_cap",
          error: { message: "boom", code: "server_error" },
        },
      }),
    ];
    const combined: JsonValue[] = [...TEXT_TURN, ...TOOL_TURN, ...ERROR_TURN];
    for (const e of combined) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    // The text ends the first run. The tool's reply and the failed one are one run.
    expect(res.turns).toHaveLength(2);
    const errorTurn = res.turns.at(-1);
    expect(errorTurn?.outcome).toMatchObject({ type: "error", code: "server_error" });
    // Full AgReduceResult round-trips through the schema (T3 reviewer deferred-Minor).
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Task 3 (audit M48) — port the typed-but-no-op'd known run-item families:
// reasoning_item_created (incl. rs_/encrypted_content ZDR replay),
// handoff_requested + handoff_occurred, tool_approval_requested. Plus: the
// default arm now routes genuinely-unknown run-item names to
// `ext.openai.unparsed` (the file's stated convention, previously untrue — M48).
//
// M48 REVIEW (Finding 1) corrected the handoff mapping's false premise: the
// original port assumed `handoff_requested` had no completion signal on this
// seam and mapped it to a standalone `handoff` event. The REAL installed SDK
// (`@openai/agents` 0.2.1, this package's own peer dep) carries
// `handoff_occurred` too (`RunHandoffOutputItem{sourceAgent,targetAgent}`) —
// the mapping now brackets the transfer with `subagentStart`/`subagentDone`,
// with the identity-carrying `handoff` event firing once both agent names are
// actually known (at `handoff_occurred`, not `handoff_requested` — the target
// is not resolvable at request time on the real wire; see index.ts).
//
// Single-sourcing note: none of these typed run-item interfaces has a
// counterpart arm in `response.output_item.added` (that raw event only special-
// cases `item.type === "function_call"`, and none of these declares a richer
// item shape there — reasoning's content/encrypted_content and the handoff
// agents exist ONLY on the run-item wrappers). So the run-item arm is the sole
// source for all of them; `output_item.added` is left untouched. SUPERSEDED for
// reasoning (see the describe below that sources it from the terminal output): the raw `output_item.added`
// opens the block and the terminal `response.output` fills it; the tests in THIS
// describe feed no raw reasoning events, so they pin the run-item FALLBACK path.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — reasoning_item_created (Task 3, audit M48)", () => {
  it("rs_ id + summary text + encrypted_content ⇒ reasoning.start/delta/end + reasoning.opaque carrying the ZDR replay blob", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_reason_1" } }),
      runItem("reasoning_item_created", {
        type: "reasoning_item",
        rawItem: {
          type: "reasoning",
          id: "rs_abc123",
          content: [{ type: "input_text", text: "Thinking about the answer..." }],
          providerData: { encrypted_content: "ENC_BLOB_XYZ" },
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_reason_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    const start = evs.find((e) => e.type === "reasoning.start") as {
      itemId?: string;
      id?: string;
    };
    expect(start).toBeDefined();
    expect(start?.itemId).toBe("rs_abc123");

    const delta = evs.find((e) => e.type === "reasoning.delta") as { delta?: string };
    expect(delta?.delta).toBe("Thinking about the answer...");

    const end = evs.find((e) => e.type === "reasoning.end");
    expect(end).toBeDefined();

    const opaque = evs.find((e) => e.type === "reasoning.opaque") as {
      kind?: string;
      value?: string;
      itemId?: string;
      provider?: string;
    };
    expect(opaque).toBeDefined();
    expect(opaque?.kind).toBe("ciphertext");
    expect(opaque?.value).toBe("ENC_BLOB_XYZ");
    expect(opaque?.itemId).toBe("rs_abc123");
    expect(opaque?.provider).toBe("openai");

    // reasoning.start / reasoning.opaque share the same block `id`.
    expect(opaque && start && (opaque as { id?: string }).id).toBe((start as { id?: string }).id);
  });

  it("no summary text ⇒ no reasoning.delta (start/end/opaque still fire)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_reason_2" } }),
      runItem("reasoning_item_created", {
        type: "reasoning_item",
        rawItem: {
          type: "reasoning",
          id: "rs_notext",
          content: [],
          providerData: { encrypted_content: "ENC_2" },
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_reason_2", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "reasoning.delta")).toBeUndefined();
    expect(evs.find((e) => e.type === "reasoning.start")).toBeDefined();
    expect(evs.find((e) => e.type === "reasoning.end")).toBeDefined();
    expect(evs.find((e) => e.type === "reasoning.opaque")).toBeDefined();
  });

  it("no encrypted_content ⇒ no reasoning.opaque emitted", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_reason_3" } }),
      runItem("reasoning_item_created", {
        type: "reasoning_item",
        rawItem: {
          type: "reasoning",
          id: "rs_noenc",
          content: [{ type: "input_text", text: "hmm" }],
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_reason_3", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "reasoning.opaque")).toBeUndefined();
    expect(evs.find((e) => e.type === "reasoning.start")).toBeDefined();
  });

  it("fold-identity: the reasoning block round-trips with opaque.value + itemId, needsResync=false", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const stream = [
      rawModel({ type: "response.created", response: { id: "resp_reason_4" } }),
      runItem("reasoning_item_created", {
        type: "reasoning_item",
        rawItem: {
          type: "reasoning",
          id: "rs_fold1",
          content: [{ type: "input_text", text: "step by step" }],
          providerData: { encrypted_content: "ENC_FOLD" },
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_reason_4", status: "completed" } }),
    ];
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const reasoningBlock = res.messages.flatMap((m) => m.content).find((b) => b.type === "reasoning") as {
      opaque?: { kind?: string; value?: string };
      itemId?: string;
      text?: string;
    };
    expect(reasoningBlock).toBeDefined();
    expect(reasoningBlock?.text).toBe("step by step");
    expect(reasoningBlock?.opaque).toMatchObject({ kind: "ciphertext", value: "ENC_FOLD" });
    expect(reasoningBlock?.itemId).toBe("rs_fold1");
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("late arrival (response.completed lands FIRST): rs_/encrypted_content carries losslessly via ext.openai.late-reasoning instead of the bare-return guard silently dropping it (review finding on M48)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_late_reason" } }),
      // Terminal close arrives FIRST — mirrors the #128 live-proven ordering
      // (message_output_created / M22) that applies to every run-item on this seam.
      rawModel({ type: "response.completed", response: { id: "resp_late_reason", status: "completed" } }),
      // The reasoning run-item lands AFTER the round already closed.
      runItem("reasoning_item_created", {
        type: "reasoning_item",
        rawItem: {
          type: "reasoning",
          id: "rs_late1",
          content: [{ type: "input_text", text: "late thinking" }],
          providerData: { encrypted_content: "ENC_LATE_BLOB" },
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    // No phantom reasoning block opened for the late run-item.
    expect(evs.find((e) => e.type === "reasoning.start")).toBeUndefined();
    expect(evs.find((e) => e.type === "reasoning.opaque")).toBeUndefined();

    // The REPLAY-LOAD-BEARING encrypted_content blob survives losslessly on the
    // ext channel instead of being silently dropped by the late-arrival guard.
    const lateReasoning = evs.find((e) => e.type === "ext.openai.late-reasoning") as {
      itemId?: string;
      encryptedContent?: string;
    };
    expect(lateReasoning).toBeDefined();
    expect(lateReasoning?.itemId).toBe("rs_late1");
    expect(lateReasoning?.encryptedContent).toBe("ENC_LATE_BLOB");
  });

  it("late arrival with NO encrypted_content ⇒ no ext.openai.late-reasoning (nothing irrecoverable to lose, bare return still holds)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_late_reason2" } }),
      rawModel({ type: "response.completed", response: { id: "resp_late_reason2", status: "completed" } }),
      runItem("reasoning_item_created", {
        type: "reasoning_item",
        rawItem: {
          type: "reasoning",
          id: "rs_late2",
          content: [{ type: "input_text", text: "no zdr blob here" }],
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.find((e) => e.type === "ext.openai.late-reasoning")).toBeUndefined();
    expect(evs.find((e) => e.type === "reasoning.start")).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Reasoning as a first-class block on the LIVE wire order.
//
// Live evidence (corpus/echo-gpt6sol/openai.native.json, gpt-6-sol, @openai/
// agents 0.18.0): `output_item.added{reasoning rs_}` [3] → `output_item.done
// {reasoning}` [4] → `output_item.added{function_call fc_}` [5] … →
// `response.completed` [21] → run-item `reasoning_item_created` [22]. The run-
// item lands AFTER the close, so before this change only `ext.openai.late-reasoning`
// fired and no reasoning block folded. And the `encrypted_content` at [4] is a
// DIFFERENT blob from [21]/[22] — OpenAI re-encrypts per stage; only the final
// one (the `response.completed` output's) is what stateless replay sends back.
//
// Mapping: the block OPENS at `output_item.added{reasoning}` (id only — keeps
// wire order: `rs_` before `fc_`, §5 block insertion order, SPEC:763; §10 item
// 4's stateless loop needs `rs_` ahead of its `fc_` on replay) and is FILLED
// (summary delta, end, opaque) from the `response.completed`/`.incomplete`
// output, never from `output_item.done`. The run-item then dedupes by id.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — reasoning sourced from the response.completed output", () => {
  const RESP = "resp_oa11";
  const RS = "rs_oa11";
  const FC = "fc_oa11";
  const CALL = "call_oa11";

  /** The live gpt-6-sol tool round (echo-gpt6sol natives [1]..[24]), minimised. */
  function liveToolRound(opts: {
    finalBlob?: string;
    summary?: JsonValue;
    terminal?: "response.completed" | "response.incomplete";
  }): JsonValue[] {
    const reasoningOut: { [k: string]: JsonValue } = { id: RS, type: "reasoning", content: [] };
    reasoningOut.summary = opts.summary ?? [];
    if (opts.finalBlob !== undefined) reasoningOut.encrypted_content = opts.finalBlob;
    const runItemProviderData: { [k: string]: JsonValue } = { id: RS, type: "reasoning", content: [] };
    if (opts.finalBlob !== undefined) runItemProviderData.encrypted_content = opts.finalBlob;
    return [
      rawModel({ type: "response.created", response: { id: RESP } }),
      rawModel({ type: "response.output_item.added", item: { id: RS, type: "reasoning", summary: [] } }),
      // The STAGE blob: re-encrypted before the terminal event — never replayable.
      rawModel({
        type: "response.output_item.done",
        item: { id: RS, type: "reasoning", content: [], encrypted_content: "ENC_STAGE_NOT_REPLAYABLE", summary: [] },
      }),
      rawModel({
        type: "response.output_item.added",
        item: { id: FC, type: "function_call", call_id: CALL, name: "echo", arguments: "" },
      }),
      rawModel({ type: "response.function_call_arguments.delta", item_id: FC, delta: '{"message":"hi"}' }),
      rawModel({ type: "response.function_call_arguments.done", item_id: FC, arguments: '{"message":"hi"}' }),
      rawModel({
        type: opts.terminal ?? "response.completed",
        response: {
          id: RESP,
          status: opts.terminal === "response.incomplete" ? "incomplete" : "completed",
          ...(opts.terminal === "response.incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
          output: [
            reasoningOut,
            { id: FC, type: "function_call", status: "completed", arguments: '{"message":"hi"}', call_id: CALL, name: "echo" },
          ],
        },
      }),
      runItem("reasoning_item_created", {
        type: "reasoning_item",
        rawItem: { providerData: runItemProviderData, id: RS, type: "reasoning", content: [] },
      }),
    ];
  }

  function drive(stream: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer();
    return stream.flatMap((e) => n.push(e)).concat(n.flush());
  }

  it("live order: one reasoning block, opened BEFORE the fc_ tool.start, sealed with the FINAL blob + rs_ itemId; no late-reasoning ext", () => {
    const evs = drive(liveToolRound({ finalBlob: "ENC_FINAL" }));
    const types = evs.map((e) => e.type);

    expect(types.filter((t) => t === "reasoning.start")).toHaveLength(1);
    expect(types.indexOf("reasoning.start")).toBeGreaterThan(-1);
    expect(types.indexOf("reasoning.start")).toBeLessThan(types.indexOf("tool.start"));

    const start = evs.find((e) => e.type === "reasoning.start");
    expect(start).toMatchObject({ id: RS, itemId: RS });

    const opaques = evs.filter((e) => e.type === "reasoning.opaque");
    expect(opaques).toHaveLength(1);
    expect(opaques[0]).toMatchObject({ id: RS, kind: "ciphertext", value: "ENC_FINAL", provider: "openai", itemId: RS });
    expect(types.filter((t) => t === "reasoning.end")).toHaveLength(1);
    // Opaque BEFORE end: "sealed" means complete (the spec's recommendation —
    // mirrors Claude's signature landing before content_block_stop).
    expect(types.indexOf("reasoning.opaque")).toBeLessThan(types.indexOf("reasoning.end"));

    // The per-stage blob from output_item.done is never emitted, anywhere.
    expect(JSON.stringify(evs)).not.toContain("ENC_STAGE_NOT_REPLAYABLE");
    // The late run-item dedupes — the block already carries the blob.
    expect(types).not.toContain("ext.openai.late-reasoning");
  });

  // A reasoning + text round with NO tool call: the close is NOT deferred, so
  // message.end + turn.done fire inside the very `response.completed` arm that
  // fills the block — the path where a mis-ordered fill would land post-seal.
  function liveTextRound(): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_txt" } }),
      rawModel({ type: "response.output_item.added", item: { id: "rs_txt", type: "reasoning", summary: [] } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_txt", type: "message" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_txt", delta: "hello" }),
      rawModel({ type: "response.output_text.done", item_id: "msg_txt", text: "hello" }),
      rawModel({
        type: "response.completed",
        response: {
          id: "resp_txt",
          status: "completed",
          output: [
            { id: "rs_txt", type: "reasoning", content: [], summary: [{ type: "summary_text", text: "think" }], encrypted_content: "ENC_TXT" },
            { id: "msg_txt", type: "message", role: "assistant", content: [{ type: "output_text", text: "hello", annotations: [] }] },
          ],
        },
      }),
    ];
  }

  it.each([
    ["text round (close inside the completed arm)", "rs_txt", liveTextRound()],
    ["tool round (close deferred to flush)", RS, liveToolRound({ finalBlob: "ENC_FINAL", summary: [{ type: "summary_text", text: "think" }] })],
  ])(
    "INV-MSG (SPEC:745), %s: every rs_ fill event (delta/opaque/end) has a LOWER seq than the holding message's message.end and than the turn terminal — core's reduce() has no sealed-message check on reasoning.*, so the order is asserted here",
    (_label, rsId, stream) => {
      const evs = drive(stream);
      const start = evs.find((e) => e.type === "reasoning.start");
      if (start === undefined || start.type !== "reasoning.start") throw new Error("no reasoning.start");
      const fills = evs.filter(
        (e) => (e.type === "reasoning.delta" || e.type === "reasoning.opaque" || e.type === "reasoning.end") && e.id === rsId,
      );
      expect(fills.map((e) => e.type)).toEqual(["reasoning.delta", "reasoning.opaque", "reasoning.end"]);
      const msgEnd = evs.find((e) => e.type === "message.end" && e.id === start.messageId);
      const terminal = evs.find((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
      expect(msgEnd).toBeDefined();
      expect(terminal).toBeDefined();
      const maxFillSeq = Math.max(...fills.map((e) => e.seq));
      expect(maxFillSeq).toBeLessThan(msgEnd?.seq ?? -1);
      expect(maxFillSeq).toBeLessThan(terminal?.seq ?? -1);
    },
  );

  it("INV-DELTA (SPEC:749): a raw stream that ALSO carried response.reasoning_summary_text.delta folds the summary exactly once", () => {
    const stream = liveToolRound({ finalBlob: "ENC_FINAL", summary: [{ type: "summary_text", text: "only once" }] });
    // Splice the live summary-streaming events in after output_item.added{reasoning}.
    stream.splice(
      2,
      0,
      rawModel({ type: "response.reasoning_summary_part.added", item_id: RS, output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }),
      rawModel({ type: "response.reasoning_summary_text.delta", item_id: RS, output_index: 0, summary_index: 0, delta: "only " }),
      rawModel({ type: "response.reasoning_summary_text.delta", item_id: RS, output_index: 0, summary_index: 0, delta: "once" }),
      rawModel({ type: "response.reasoning_summary_text.done", item_id: RS, output_index: 0, summary_index: 0, text: "only once" }),
    );
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    const block = r
      .result()
      .messages.flatMap((m) => m.content)
      .find((b) => b.type === "reasoning");
    expect(block).toMatchObject({ type: "reasoning", text: "only once", itemId: RS });
  });

  it("fold: content[0] is the reasoning block (rs_ itemId + final opaque), content[1] the fc_ tool-call — the §10.4 stateless-replay order", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of liveToolRound({ finalBlob: "ENC_FINAL" })) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const assistant = res.messages.find((m) => m.content.some((b) => b.type === "reasoning"));
    expect(assistant).toBeDefined();
    expect(assistant?.content[0]).toMatchObject({
      type: "reasoning",
      itemId: RS,
      opaque: { kind: "ciphertext", value: "ENC_FINAL", provider: "openai" },
    });
    expect(assistant?.content[1]).toMatchObject({ type: "tool-call", itemId: FC });
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("summary text rides one reasoning.delta PER summary part with partIndex = summary_index, sourced from the completed output's summary[] (the text the run-item's content[] is built from — agents-openai 0.18.0 openaiResponsesConverter.mjs:1481-1497); empty parts emit nothing", () => {
    const summary: JsonValue = [
      { type: "summary_text", text: "Plan: call echo. " },
      { type: "summary_text", text: "" },
      { type: "summary_text", text: "Then answer." },
    ];
    const evs = drive(liveToolRound({ finalBlob: "ENC_FINAL", summary }));
    const deltas = evs.filter((e) => e.type === "reasoning.delta");
    expect(deltas).toHaveLength(2);
    expect(deltas[0]).toMatchObject({ id: RS, delta: "Plan: call echo. ", partIndex: 0 });
    expect(deltas[1]).toMatchObject({ id: RS, delta: "Then answer.", partIndex: 2 });

    // The fold's `text` is the in-order concatenation of parts (SPEC reasoning.delta row).
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of liveToolRound({ finalBlob: "ENC_FINAL", summary })) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    const block = r
      .result()
      .messages.flatMap((m) => m.content)
      .find((b) => b.type === "reasoning");
    expect(block).toMatchObject({ text: "Plan: call echo. Then answer." });
  });

  it("mirror: no encrypted_content in the completed output ⇒ block still folds, but no reasoning.opaque and no late-reasoning ext", () => {
    const evs = drive(liveToolRound({}));
    const types = evs.map((e) => e.type);
    expect(types).toContain("reasoning.start");
    expect(types).toContain("reasoning.end");
    expect(types).not.toContain("reasoning.opaque");
    expect(types).not.toContain("ext.openai.late-reasoning");
  });

  it("response.incomplete carries the same output ⇒ the block is filled there too (the turn still closes as an error)", () => {
    const evs = drive(liveToolRound({ finalBlob: "ENC_FINAL", terminal: "response.incomplete" }));
    expect(evs.find((e) => e.type === "reasoning.opaque")).toMatchObject({ value: "ENC_FINAL", itemId: RS });
    // The round has a call without a result, so its close waits for the end of the stream.
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { type: "error", code: "max_output_tokens" }, finishReason: "token_limit" });
  });

  it("defensive: a reasoning item in the completed output with NO output_item.added still folds (opened at the terminal event)", () => {
    const evs = drive([
      rawModel({ type: "response.created", response: { id: "resp_noadd" } }),
      rawModel({
        type: "response.completed",
        response: {
          id: "resp_noadd",
          status: "completed",
          output: [{ id: "rs_noadd", type: "reasoning", content: [], summary: [], encrypted_content: "ENC_NOADD" }],
        },
      }),
    ]);
    expect(evs.find((e) => e.type === "reasoning.start")).toMatchObject({ id: "rs_noadd", itemId: "rs_noadd" });
    expect(evs.find((e) => e.type === "reasoning.opaque")).toMatchObject({ value: "ENC_NOADD", itemId: "rs_noadd" });
  });

  it("negative control: absent / empty / reasoning-free output ⇒ byte-identical to a completed event with no output field", () => {
    const base = (extra: { [k: string]: JsonValue }): AgEvent[] =>
      drive([
        rawModel({ type: "response.created", response: { id: "resp_neg" } }),
        rawModel({ type: "response.completed", response: { id: "resp_neg", status: "completed", ...extra } }),
      ]);
    const bare = base({});
    expect(base({ output: [] })).toEqual(bare);
    expect(base({ output: [{ id: "msg_1", type: "message", role: "assistant", content: [] }] })).toEqual(bare);
    // A malformed output (not an array) is ignored at the deserialization boundary.
    expect(base({ output: "not-an-array" })).toEqual(bare);
    expect(bare.map((e) => e.type)).not.toContain("reasoning.start");
  });

  it("run-item arriving while the message is still open after the raw fill ⇒ no duplicate block (single-source by rs_ id)", () => {
    const stream = liveToolRound({ finalBlob: "ENC_FINAL" });
    // Move the run-item BEFORE the terminal event (synthetic ordering).
    const runItemEv = stream.pop();
    const terminal = stream.pop();
    if (runItemEv === undefined || terminal === undefined) throw new Error("fixture shape");
    const reordered = [...stream, runItemEv, terminal];
    const evs = drive(reordered);
    expect(evs.filter((e) => e.type === "reasoning.start")).toHaveLength(1);
    expect(evs.filter((e) => e.type === "reasoning.opaque")).toHaveLength(1);
    expect(evs.filter((e) => e.type === "reasoning.end")).toHaveLength(1);
  });

  it("response.failed after the reasoning item opened ⇒ the open block folds empty (no opaque), the turn errors, no resync", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const stream = [
      rawModel({ type: "response.created", response: { id: "resp_fail" } }),
      rawModel({ type: "response.output_item.added", item: { id: "rs_fail", type: "reasoning", summary: [] } }),
      rawModel({ type: "response.failed", response: { id: "resp_fail", error: { code: "server_error", message: "boom" } } }),
    ];
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const block = res.messages.flatMap((m) => m.content).find((b) => b.type === "reasoning");
    expect(block).toMatchObject({ type: "reasoning", text: "", itemId: "rs_fail" });
    expect(block).not.toHaveProperty("opaque");
    expect(res.turns.some((t) => t.outcome?.type === "error")).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `message.start.model?` (SPEC:610) filled from `response.created`'s
// `response.model` (live: echo-gpt6sol natives [1] `"model": "gpt-6-sol"`,
// which arrives BEFORE the message opens). An existing optional slot, folded to
// `AgMessage.model` (SPEC:585, reduce.ts); absent/non-string/empty ⇒ no key
// (byte-identical when absent). Added 2026-09-23.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — message.start.model from response.created", () => {
  function run(stream: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer();
    return stream.flatMap((e) => n.push(e)).concat(n.flush());
  }
  const textRound = (id: string, created: { [k: string]: JsonValue }): JsonValue[] => [
    rawModel({ type: "response.created", response: { id, ...created } }),
    rawModel({ type: "response.output_text.delta", item_id: `msg_${id}`, delta: "hi" }),
    rawModel({ type: "response.completed", response: { id, status: "completed" } }),
  ];

  it("a known form of a key in the model's name doesn't go out; a name of any provider stays as it is", () => {
    const modelOf = (model: string, chat = false): unknown => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const chunk = { model, choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }] };
      const events = chat ? n.push(rawModel(chunk)) : n.push(rawModel({ type: "response.created", response: { id: "r", model } }));
      return events.flatMap((e) => (e.type === "message.start" ? [e.model] : []))[0];
    };
    const key = `sk-proj-${"a1B2c3D4".repeat(6)}`;
    for (const chat of [false, true]) {
      expect(modelOf(key, chat)).toBe("[removed]");
      expect(modelOf(`model ${key}`, chat)).toBe("model [removed]");
      for (const name of ["gpt-6.2-sol", "ft:gpt-6-luna-2026-07-18:acme-org-123:prod-key-model:9XyZabcd", "anthropic/claude-haiku-5-5", "google.generative-ai:gemini-3.8-flash", "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude", "hf.co/some/Model-GGUF:Q4_K_M", "@cf/meta/llama-4-8b-instruct"]) expect(modelOf(name, chat)).toBe(name);
    }
  });

  it("response.created's model rides message.start.model and folds to AgMessage.model", () => {
    const stream = textRound("resp_m1", { model: "gpt-6-sol" });
    const evs = run(stream);
    expect(evs.find((e) => e.type === "message.start")).toMatchObject({ model: "gpt-6-sol" });

    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages[0]).toMatchObject({ model: "gpt-6-sol" });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("each response's message carries ITS OWN model (e.g. a handoff to an agent on another model)", () => {
    const evs = run([
      ...textRound("resp_a", { model: "gpt-6-sol" }),
      ...textRound("resp_b", { model: "gpt-6-luna" }),
    ]);
    const starts = evs.filter((e) => e.type === "message.start");
    expect(starts).toHaveLength(2);
    expect(starts[0]).toMatchObject({ model: "gpt-6-sol" });
    expect(starts[1]).toMatchObject({ model: "gpt-6-luna" });
  });

  it("negative control: absent / non-string / empty model ⇒ no model key, byte-identical to a created event without it", () => {
    const bare = run(textRound("resp_neg", {}));
    expect(bare.find((e) => e.type === "message.start")).not.toHaveProperty("model");
    expect(run(textRound("resp_neg", { model: null }))).toEqual(bare);
    expect(run(textRound("resp_neg", { model: 42 }))).toEqual(bare);
    expect(run(textRound("resp_neg", { model: "" }))).toEqual(bare);
  });

  it("a message opened defensively BEFORE any response.created carries no model (nothing invented)", () => {
    const evs = run([
      rawModel({ type: "response.output_text.delta", item_id: "msg_x", delta: "hi" }),
      rawModel({ type: "response.created", response: { id: "resp_late_created", model: "gpt-6-sol" } }),
      rawModel({ type: "response.completed", response: { id: "resp_late_created", status: "completed" } }),
    ]);
    const starts = evs.filter((e) => e.type === "message.start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).not.toHaveProperty("model");
  });
});

// handoff_requested / handoff_occurred (Task 3, audit M48; corrected by the M48
// REVIEW, Finding 1). Every run-item on this seam — these two included — arrives
// AFTER its owning round's `response.completed` on the real wire (mirrors the
// #128 live-proven message_output_created ordering, M22 / Task 4b), so the
// fixtures below put `response.completed` BEFORE the handoff run-items.
describe("createOpenaiNormalizer — handoff_requested / handoff_occurred (Task 3, audit M48 review Finding 1)", () => {
  it("handoff_requested ⇒ subagent.start; handoff_occurred ⇒ subagent.done (agent identity rides via the paired handoff event, not subagentStart)", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_handoff_1" } }),
      rawModel({ type: "response.completed", response: { id: "resp_handoff_1", status: "completed" } }),
      runItem("handoff_requested", {
        type: "handoff_call_item",
        rawItem: {
          type: "function_call",
          name: "transfer_to_billing_agent",
          callId: "call_handoff_1",
          arguments: "{}",
          id: "fc_handoff_1",
        },
        agent: { name: "triage_agent" },
      }),
      runItem("handoff_occurred", {
        type: "handoff_output_item",
        rawItem: {
          type: "function_call_result",
          name: "transfer_to_billing_agent",
          callId: "call_handoff_1",
          status: "completed",
          output: "Transferring to billing_agent",
        },
        sourceAgent: { name: "triage_agent" },
        targetAgent: { name: "billing_agent" },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    const start = evs.find((e) => e.type === "subagent.start") as {
      turnId?: string;
      parentTurnId?: string;
    };
    expect(start).toBeDefined();
    expect(start?.turnId).toBe("turn_inv1_handoff_1");
    expect(start?.parentTurnId).toBe("turn_resp_handoff_1");

    const done = evs.find((e) => e.type === "subagent.done") as {
      turnId?: string;
      parentTurnId?: string;
    };
    expect(done).toBeDefined();
    expect(done?.turnId).toBe("turn_inv1_handoff_1");
    expect(done?.parentTurnId).toBe("turn_resp_handoff_1");

    // Ordering: start precedes done, which precedes (or is same-batch-adjacent
    // to) the identity-carrying handoff event.
    const startIndex = evs.findIndex((e) => e.type === "subagent.start");
    const doneIndex = evs.findIndex((e) => e.type === "subagent.done");
    expect(startIndex).toBeLessThan(doneIndex);

    // Agent identity rides the follow-up `handoff` event — fired once BOTH
    // names are actually known (handoff_occurred time), not fabricated at
    // handoff_requested time.
    const handoff = evs.find((e) => e.type === "handoff") as {
      kind?: string;
      toAgentName?: string;
      fromAgentId?: string;
      toAgentId?: string;
    };
    expect(handoff).toBeDefined();
    expect(handoff?.kind).toBe("transfer");
    expect(handoff?.toAgentName).toBe("billing_agent");
    // No agent-ID concept exists anywhere on this seam (only names) —
    // fromAgentId/toAgentId are never fabricated from a name.
    expect(handoff?.fromAgentId).toBeUndefined();
    expect(handoff?.toAgentId).toBeUndefined();
  });

  it("fold-identity: the subagent turn record carries parentTurnId and the handoff lands on the parent round's handoffs[], needsResync=false (no park)", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const r = new Reducer();
    const stream = [
      rawModel({ type: "response.created", response: { id: "resp_handoff_2" } }),
      // The transfer function_call the model emitted (live wire, handoff-gpt6sol):
      // its result rides handoff_occurred (HO), so this round stays open for it.
      rawModel({ type: "response.output_item.added", item: { id: "fc_handoff_2", type: "function_call", call_id: "call_handoff_2", name: "transfer_to_billing_agent" } }),
      rawModel({ type: "response.completed", response: { id: "resp_handoff_2", status: "completed" } }),
      runItem("handoff_requested", {
        type: "handoff_call_item",
        rawItem: {
          type: "function_call",
          name: "transfer_to_billing_agent",
          callId: "call_handoff_2",
          arguments: "{}",
        },
        agent: { name: "triage_agent" },
      }),
      runItem("handoff_occurred", {
        type: "handoff_output_item",
        rawItem: {
          type: "function_call_result",
          name: "transfer_to_billing_agent",
          callId: "call_handoff_2",
          status: "completed",
          output: "Transferring to billing_agent",
        },
        sourceAgent: { name: "triage_agent" },
        targetAgent: { name: "billing_agent" },
      }),
    ];
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);

    const res = r.result();
    const subTurn = res.turns.find((t) => t.turnId === "turn_inv1_handoff_1");
    expect(subTurn).toBeDefined();
    expect(subTurn?.parentTurnId).toBe("turn_resp_handoff_2");
    expect(subTurn?.threadId).toBe("openai");

    const parentTurn = res.turns.find((t) => t.turnId === "turn_resp_handoff_2");
    expect(parentTurn?.handoffs).toMatchObject([{ kind: "transfer", toAgentName: "billing_agent" }]);

    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("defensive orphan: handoff_occurred with NO open handoff ⇒ standalone handoff event, lossless, no subagent.done", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_handoff_3" } }),
      rawModel({ type: "response.completed", response: { id: "resp_handoff_3", status: "completed" } }),
      // handoff_occurred arrives with no matching handoff_requested ever seen
      // (e.g. a resumed/truncated stream).
      runItem("handoff_occurred", {
        type: "handoff_output_item",
        rawItem: {
          type: "function_call_result",
          name: "transfer_to_billing_agent",
          callId: "call_handoff_orphan",
          status: "completed",
          output: "Transferring to billing_agent",
        },
        sourceAgent: { name: "triage_agent" },
        targetAgent: { name: "billing_agent" },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    expect(evs.find((e) => e.type === "subagent.start")).toBeUndefined();
    expect(evs.find((e) => e.type === "subagent.done")).toBeUndefined();

    const handoff = evs.find((e) => e.type === "handoff") as { kind?: string; toAgentName?: string };
    expect(handoff).toBeDefined();
    expect(handoff?.kind).toBe("transfer");
    expect(handoff?.toAgentName).toBe("billing_agent");
  });
});

// HO — the handoff close (0.7.0 regression, the live handoff-gpt6sol capture at
// c08a2a2). On the real wire the transfer is an ordinary function_call the
// model emits (`response.output_item.added` → tool.start, pending), and its
// result arrives ONLY as `handoff_occurred`'s `handoff_output_item` rawItem (a
// function_call_result for that callId), never as a `tool_output`. Without a
// tool.done there, the main round's deferred close never drained and O1's
// honest flush released it as turn.abort{stream-truncated}. The nested bracket
// closes with its draft.4 terminal (§8.0 item 29, §10 item 36): the SDK reports
// the transfer done, so success with finishReason "unknown", no usage.
describe("createOpenaiNormalizer — HO handoff close (the transfer result + the nested terminal)", () => {
  const U = { input_tokens: 90, output_tokens: 12, total_tokens: 102 };
  const TRANSFER_OUT = '{"assistant":"Echoer"}';
  function mainRound(respId: string, callId: string): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: respId, model: "gpt-6-sol" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: `fc_${callId}`, type: "function_call", status: "in_progress", arguments: "", call_id: callId, name: "transfer_to_Echoer" },
      }),
      rawModel({ type: "response.function_call_arguments.done", item_id: `fc_${callId}`, arguments: "{}" }),
      rawModel({ type: "response.completed", response: { id: respId, status: "completed", usage: U } }),
    ];
  }
  function requested(callId: string): JsonValue {
    return runItem("handoff_requested", {
      type: "handoff_call_item",
      rawItem: { type: "function_call", name: "transfer_to_Echoer", callId, status: "completed", arguments: "{}", id: `fc_${callId}` },
      agent: { name: "spike" },
    });
  }
  function occurred(callId: string): JsonValue {
    return runItem("handoff_occurred", {
      type: "handoff_output_item",
      rawItem: { type: "function_call_result", name: "transfer_to_Echoer", callId, status: "completed", output: { type: "text", text: TRANSFER_OUT } },
      sourceAgent: { name: "spike" },
      targetAgent: { name: "Echoer" },
    });
  }
  function echoerRound(respId: string): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: respId, model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_item.added", item: { id: `msg_${respId}`, type: "message", status: "in_progress", content: [], role: "assistant" } }),
      rawModel({ type: "response.output_text.delta", item_id: `msg_${respId}`, delta: "handoff-probe" }),
      rawModel({ type: "response.completed", response: { id: respId, status: "completed", usage: U } }),
    ];
  }
  const LIVE_SHAPED: JsonValue[] = [
    ...mainRound("resp_ho_main", "call_ho"),
    requested("call_ho"),
    occurred("call_ho"),
    { type: "agent_updated_stream_event", agent: { name: "Echoer" } },
    ...echoerRound("resp_ho_echo"),
  ];
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function fold(evs: AgEvent[]): Reducer {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  }

  it("the main round folds SUCCESS: the transfer call gets its tool.done (content = the transfer output), which drains the deferred close; no turn.abort anywhere", () => {
    const evs = run(LIVE_SHAPED);
    expect(evs.some((e) => e.type === "turn.abort")).toBe(false);
    const toolDone = evs.find((e) => e.type === "tool.done" && e.toolCallId === "call_ho");
    expect(toolDone).toMatchObject({
      turnId: "turn_resp_ho_main",
      content: [{ type: "text", text: TRANSFER_OUT }],
      outcome: "ok",
      isError: false,
    });
    const mainDone = evs.find((e) => e.type === "turn.done" && e.turnId === "turn_resp_ho_main");
    expect(mainDone).toMatchObject({ outcome: { type: "success" }, usage: { inputTokens: 180, outputTokens: 24 } });
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns.find((t) => t.turnId === "turn_resp_ho_main")?.outcome).toMatchObject({ type: "success" });
    expect(res.turns.filter((t) => t.parentTurnId === undefined)).toHaveLength(1);
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("the source reply's message ends AT handoff_occurred, not at flush, and the turn stays open", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    for (const e of mainRound("resp_ho_main", "call_ho")) n.push(e);
    n.push(requested("call_ho"));
    const batch = n.push(occurred("call_ho"));
    // message.end names its message by `id` (the owner resolves through it, INV-OWNER).
    const owner = (e: AgEvent): string | undefined =>
      e.type === "message.end" ? e.id : "turnId" in e ? e.turnId : undefined;
    expect(batch.map((e) => [e.type, owner(e)])).toEqual([
      ["turn.done", "turn_inv1_handoff_1"],
      ["subagent.done", "turn_inv1_handoff_1"],
      ["handoff", "turn_resp_ho_main"],
      ["tool.done", "turn_resp_ho_main"],
      ["message.end", "msg_turn_resp_ho_main"],
    ]);
  });

  it("wire order at handoff_occurred: nested turn.done{success, unknown, no usage} → subagent.done (adjacent) → handoff → tool.done → main message.end → main turn.done", () => {
    const evs = run(LIVE_SHAPED);
    const nestedTerminals = evs.filter(
      (e) => (e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error") && e.turnId === "turn_inv1_handoff_1",
    );
    expect(nestedTerminals).toHaveLength(1);
    const nested = nestedTerminals[0];
    expect(nested).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "unknown" });
    expect(nested).not.toHaveProperty("usage");
    const at = (pred: (e: AgEvent) => boolean): number => evs.findIndex(pred);
    const iNested = at((e) => e.type === "turn.done" && e.turnId === "turn_inv1_handoff_1");
    const iSubDone = at((e) => e.type === "subagent.done");
    const iHandoff = at((e) => e.type === "handoff");
    const iToolDone = at((e) => e.type === "tool.done" && e.toolCallId === "call_ho");
    const iMainEnd = at((e) => e.type === "message.end" && e.id === "msg_turn_resp_ho_main");
    const iMainDone = at((e) => e.type === "turn.done" && e.turnId === "turn_resp_ho_main");
    expect(iSubDone).toBe(iNested + 1);
    expect(iHandoff).toBeGreaterThan(iSubDone);
    expect(iToolDone).toBeGreaterThan(iHandoff);
    expect(iMainEnd).toBeGreaterThan(iToolDone);
    expect(iMainDone).toBeGreaterThan(iMainEnd);
    // The target agent's reply begins after the source reply's message has ended, in the same turn.
    const iEcho = at((e) => e.type === "message.start" && e.id === "msg_turn_resp_ho_echo");
    expect(iEcho).toBeGreaterThan(iMainEnd);
    expect(iMainDone).toBeGreaterThan(iEcho);
    expect(evs[iEcho]).toMatchObject({ turnId: "turn_resp_ho_main" });
    // The nested record carries the outcome; the handoff still lands on the parent.
    const res = fold(evs).result();
    expect(res.turns.find((t) => t.turnId === "turn_inv1_handoff_1")).toMatchObject({
      parentTurnId: "turn_resp_ho_main",
      outcome: { type: "success" },
    });
    expect(res.turns.find((t) => t.turnId === "turn_resp_ho_main")?.handoffs).toMatchObject([{ kind: "transfer", toAgentName: "Echoer" }]);
  });

  it("§10 item 36: folding with the subagent.done events removed (seq renumbered, INV-SEQ) is structurally identical", () => {
    const evs = run(LIVE_SHAPED);
    expect(evs.some((e) => e.type === "subagent.done")).toBe(true);
    const without = evs.filter((e) => e.type !== "subagent.done").map((e, seq) => ({ ...e, seq }));
    const withDone = fold(evs);
    const withoutDone = fold(without);
    expect(withDone.needsResync).toBe(false);
    expect(withoutDone.needsResync).toBe(false);
    expect(withoutDone.result()).toEqual(withDone.result());
  });

  it("a bracket still open at flush (handoff_requested, no handoff_occurred) is never closed success: the nested turn aborts, and so does the round whose transfer never resolved", () => {
    const evs = run([...mainRound("resp_ho_cut", "call_cut"), requested("call_cut")]);
    // No turn.done at all: both closes are flush-time, and a flush never emits success.
    expect(evs.some((e) => e.type === "turn.done")).toBe(false);
    expect(evs.find((e) => e.type === "turn.abort" && e.turnId === "turn_inv1_handoff_1")).toMatchObject({ reason: "stream-truncated" });
    expect(evs.find((e) => e.type === "turn.abort" && e.turnId === "turn_resp_ho_cut")).toMatchObject({ reason: "stream-truncated" });
    expect(evs.some((e) => e.type === "tool.done")).toBe(false);
    expect(fold(evs).needsResync).toBe(false);
  });

  it("a RESUMED invoke whose leading item is handoff_occurred (agents-core resolveInterruptedTurn runs the interrupted response's handoff): the result opens turn_<stem>_c<mark of callId>, the handoff lands there too, the target's response adopts that turn; no park", () => {
    const evs = run([occurred("call_ho_resumed"), ...echoerRound("resp_ho_after")]);
    const start = evs.find((e) => e.type === "turn.start");
    expect(start).toMatchObject({ turnId: "turn_inv1_cd022ca79" });
    expect(evs.find((e) => e.type === "handoff")).toMatchObject({ turnId: "turn_inv1_cd022ca79", toAgentName: "Echoer" });
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({
      turnId: "turn_inv1_cd022ca79",
      messageId: "turn_inv1_cd022ca79:call_ho_resumed:result",
      content: [{ type: "text", text: TRANSFER_OUT }],
    });
    // No bracket was opened in this invoke, so none is closed.
    expect(evs.some((e) => e.type === "subagent.done" || e.type === "subagent.start")).toBe(false);
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns).toMatchObject([{ turnId: "turn_inv1_cd022ca79", outcome: { type: "success" }, handoffs: [{ toAgentName: "Echoer" }] }]);
  });

  it("negative control: a transfer_to_* function_call whose result rides a plain tool_output still drains through the tool_output arm, exactly once", () => {
    const evs = run([
      ...mainRound("resp_ho_plain", "call_plain"),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "transfer_to_Echoer", callId: "call_plain", status: "completed", output: "Multiple handoffs detected, ignoring this one." },
        output: "Multiple handoffs detected, ignoring this one.",
      }),
      { type: "__host_complete__" },
    ]);
    expect(evs.filter((e) => e.type === "tool.done")).toHaveLength(1);
    expect(evs.find((e) => e.type === "turn.done" && e.turnId === "turn_resp_ho_plain")).toMatchObject({ outcome: { type: "success" } });
    expect(evs.some((e) => e.type === "subagent.start" || e.type === "handoff")).toBe(false);
  });
});

// Handoff brackets that never get handoff_occurred (the never-run handoff
// close). agents-core <=0.8.0 streams a
// handoff_requested for EVERY transfer the model calls but runs only the
// first: each ignored one gets a tool_output "Multiple handoffs detected,
// ignoring this one." (0.8.0 toolExecution.mjs:750-755) and no
// handoff_occurred. (agents-core 0.18.0 builds an `aborted` result per handoff
// call when the run's signal aborts, but its cancelled stream drops it
// (result.mjs #cancelStream): that shape is pinned here as a defensive leg,
// not a wire the streamed SDK produces.) A tool_output
// for a call whose bracket is open means that handoff never ran: its nested
// turn closes there with turn.abort + subagent.done (§8.0 item 29: stopped ⇒
// aborted), and brackets are matched by callId, not FIFO.
describe("createOpenaiNormalizer — handoff brackets closed by a tool_output (<=0.8.0 peers)", () => {
  function fc(callId: string, name: string): JsonValue[] {
    return [
      rawModel({ type: "response.output_item.added", item: { id: `fc_${callId}`, type: "function_call", status: "in_progress", arguments: "", call_id: callId, name } }),
      rawModel({ type: "response.function_call_arguments.done", item_id: `fc_${callId}`, arguments: "{}" }),
    ];
  }
  const requested = (callId: string, name: string): JsonValue =>
    runItem("handoff_requested", {
      type: "handoff_call_item",
      rawItem: { type: "function_call", name, callId, status: "completed", arguments: "{}" },
      agent: { name: "spike" },
    });
  const occurred = (callId: string, name: string, target: string): JsonValue =>
    runItem("handoff_occurred", {
      type: "handoff_output_item",
      rawItem: { type: "function_call_result", name, callId, status: "completed", output: { type: "text", text: `{"assistant":"${target}"}` } },
      sourceAgent: { name: "spike" },
      targetAgent: { name: target },
    });
  const IGNORED = "Multiple handoffs detected, ignoring this one.";
  const ignoredOutput = (callId: string, name: string): JsonValue =>
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: { type: "function_call_result", name, callId, status: "completed", output: IGNORED },
      output: IGNORED,
    });
  const abortedOutput = (callId: string, name: string): JsonValue =>
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: { type: "function_call_result", name, callId, status: "incomplete", output: { type: "text", text: "aborted" } },
      output: "aborted",
    });
  const src = (id: string, calls: [string, string][]): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    ...calls.flatMap(([c, n]) => fc(c, n)),
    rawModel({ type: "response.completed", response: { id, status: "completed" } }),
  ];
  const echoRound: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_ho2_echo" } }),
    rawModel({ type: "response.output_text.delta", item_id: "m_echo", delta: "x" }),
    rawModel({ type: "response.completed", response: { id: "resp_ho2_echo", status: "completed" } }),
  ];
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function fold(evs: AgEvent[]): Reducer {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  }
  const terminalsOf = (evs: AgEvent[], tid: string): AgEvent[] =>
    evs.filter((e) => (e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error") && e.turnId === tid);
  /** §10 item 36 per nested turn: exactly one terminal, subagent.done right after it, no usage. */
  function expectClosedBracket(evs: AgEvent[], tid: string, type: "turn.done" | "turn.abort"): void {
    const terms = terminalsOf(evs, tid);
    expect(terms).toHaveLength(1);
    expect(terms[0]?.type).toBe(type);
    expect(terms[0]).not.toHaveProperty("usage");
    const i = evs.findIndex((e) => e === terms[0]);
    expect(evs[i + 1]).toMatchObject({ type: "subagent.done", turnId: tid });
  }

  // agents-core <=0.8.0, two transfers: A runs, B is ignored.
  const OLD_TWO: JsonValue[] = [
    ...src("resp_ho2_src", [["call_a", "transfer_to_Echoer"], ["call_b", "transfer_to_Shouter"]]),
    requested("call_a", "transfer_to_Echoer"),
    requested("call_b", "transfer_to_Shouter"),
    ignoredOutput("call_b", "transfer_to_Shouter"),
    occurred("call_a", "transfer_to_Echoer", "Echoer"),
    ...echoRound,
  ];

  it("<=0.8.0, two transfers: the ignored one's bracket closes AT its tool_output (turn.abort, then subagent.done), before its tool.done; nothing is left for flush", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const isIgnored = (e: JsonValue): boolean =>
      typeof e === "object" && e !== null && !Array.isArray(e) && e["name"] === "tool_output";
    for (const e of OLD_TWO.slice(0, OLD_TWO.findIndex(isIgnored))) n.push(e);
    const batch = n.push(ignoredOutput("call_b", "transfer_to_Shouter"));
    expect(batch.map((e) => [e.type, "turnId" in e ? e.turnId : undefined])).toEqual([
      ["turn.abort", "turn_inv1_handoff_2"],
      ["subagent.done", "turn_inv1_handoff_2"],
      ["tool.done", "turn_resp_ho2_src"],
    ]);
    // An existing optional field left absent: no reason value is invented.
    expect(batch[0]).not.toHaveProperty("reason");
    expect(batch[2]).toMatchObject({ toolCallId: "call_b", content: [{ type: "text", text: IGNORED }], outcome: "ok" });
  });

  it("<=0.8.0, two transfers, whole stream: each nested turn has exactly one terminal (the run one success, the ignored one aborted); handoff owned by the SOURCE turn; source success; no park; §10.36 fold identical", () => {
    const evs = run(OLD_TWO);
    expectClosedBracket(evs, "turn_inv1_handoff_1", "turn.done");
    expectClosedBracket(evs, "turn_inv1_handoff_2", "turn.abort");
    expect(evs.find((e) => e.type === "handoff")).toMatchObject({ turnId: "turn_resp_ho2_src", toAgentName: "Echoer" });
    expect(evs.find((e) => e.type === "turn.done" && e.turnId === "turn_resp_ho2_src")).toMatchObject({ outcome: { type: "success" } });
    // Nothing is closed at flush: every abort happened in push().
    expect(evs.filter((e) => e.type === "turn.abort")).toHaveLength(1);
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns.find((t) => t.turnId === "turn_inv1_handoff_2")?.outcome).toMatchObject({ type: "aborted" });
    expect(res.turns.find((t) => t.turnId === "turn_resp_ho2_src")?.handoffs).toMatchObject([{ toAgentName: "Echoer" }]);
    expect(res.turns.find((t) => t.turnId === "turn_inv1_handoff_1")).not.toHaveProperty("handoffs");
    const without = evs.filter((e) => e.type !== "subagent.done").map((e, seq) => ({ ...e, seq }));
    expect(fold(without).result()).toEqual(res);
  });

  it("<=0.8.0, THREE transfers (two ignored): each ignored bracket closes at its own tool_output, distinct nested turns, no flush close", () => {
    const evs = run([
      ...src("resp_ho2_three", [["call_a", "transfer_to_Echoer"], ["call_b", "transfer_to_Shouter"], ["call_c", "transfer_to_Whisperer"]]),
      requested("call_a", "transfer_to_Echoer"),
      requested("call_b", "transfer_to_Shouter"),
      requested("call_c", "transfer_to_Whisperer"),
      ignoredOutput("call_b", "transfer_to_Shouter"),
      ignoredOutput("call_c", "transfer_to_Whisperer"),
      occurred("call_a", "transfer_to_Echoer", "Echoer"),
      { type: "__host_complete__" },
    ]);
    expectClosedBracket(evs, "turn_inv1_handoff_1", "turn.done");
    expectClosedBracket(evs, "turn_inv1_handoff_2", "turn.abort");
    expectClosedBracket(evs, "turn_inv1_handoff_3", "turn.abort");
    expect(evs.filter((e) => e.type === "turn.abort").map((e) => ("turnId" in e ? e.turnId : undefined))).toEqual([
      "turn_inv1_handoff_2",
      "turn_inv1_handoff_3",
    ]);
    expect(evs.find((e) => e.type === "turn.done" && e.turnId === "turn_resp_ho2_three")).toMatchObject({ outcome: { type: "success" } });
    expect(fold(evs).needsResync).toBe(false);
  });

  it("defensive (not a streamed 0.18.0 wire: its cancelled stream drops these), two transfers each with an `aborted` tool_output: only the primary has a bracket (0.18.0 streams handoff_requested for the primary only); it aborts, both tool.done are errors, no handoff event; the drain releases the source round's close", () => {
    const evs = run([
      ...src("resp_ho2_abort", [["call_a", "transfer_to_Echoer"], ["call_b", "transfer_to_Shouter"]]),
      requested("call_a", "transfer_to_Echoer"),
      abortedOutput("call_a", "transfer_to_Echoer"),
      abortedOutput("call_b", "transfer_to_Shouter"),
      { type: "__host_complete__" },
    ]);
    expectClosedBracket(evs, "turn_inv1_handoff_1", "turn.abort");
    expect(evs.filter((e) => e.type === "subagent.start")).toHaveLength(1);
    expect(evs.some((e) => e.type === "handoff")).toBe(false);
    expect(evs.filter((e) => e.type === "tool.done").map((e) => [Reflect.get(e, "toolCallId"), Reflect.get(e, "outcome")])).toEqual([
      ["call_a", "error"],
      ["call_b", "error"],
    ]);
    // Only the nested abort: the source round closed in push(), not at flush.
    expect(evs.filter((e) => e.type === "turn.abort")).toHaveLength(1);
    expect(terminalsOf(evs, "turn_resp_ho2_abort")).toMatchObject([{ type: "turn.done" }]);
    expect(fold(evs).needsResync).toBe(false);
  });

  it("brackets are matched by callId, not FIFO: handoff_occurred for the SECOND requested call closes the second bracket", () => {
    const evs = run([
      ...src("resp_ho2_order", [["call_a", "transfer_to_Echoer"], ["call_b", "transfer_to_Shouter"]]),
      requested("call_a", "transfer_to_Echoer"),
      requested("call_b", "transfer_to_Shouter"),
      ignoredOutput("call_a", "transfer_to_Echoer"),
      occurred("call_b", "transfer_to_Shouter", "Shouter"),
    ]);
    expectClosedBracket(evs, "turn_inv1_handoff_1", "turn.abort");
    expectClosedBracket(evs, "turn_inv1_handoff_2", "turn.done");
    expect(terminalsOf(evs, "turn_inv1_handoff_2")[0]).toMatchObject({ outcome: { type: "success" } });
  });

  it("a handoff_occurred naming NO open bracket is an orphan: it closes nothing, though other brackets are open", () => {
    const evs = run([
      ...src("resp_ho2_orphan", [["call_a", "transfer_to_Echoer"]]),
      requested("call_a", "transfer_to_Echoer"),
      occurred("call_zz", "transfer_to_Echoer", "Echoer"),
    ]);
    expect(evs.filter((e) => e.type === "subagent.done")).toHaveLength(0);
    // The still-open bracket is closed by the flush (INV-FLUSH), never success.
    expect(terminalsOf(evs, "turn_inv1_handoff_1")).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }]);
  });

  it("handoff_occurred while ANOTHER bracket is still open: the handoff is owned by the source turn, not the last-restored nested turn", () => {
    const evs = run([
      ...src("resp_ho2_open", [["call_a", "transfer_to_Echoer"], ["call_b", "transfer_to_Shouter"]]),
      requested("call_a", "transfer_to_Echoer"),
      requested("call_b", "transfer_to_Shouter"),
      occurred("call_a", "transfer_to_Echoer", "Echoer"),
      ignoredOutput("call_b", "transfer_to_Shouter"),
    ]);
    expect(evs.find((e) => e.type === "handoff")).toMatchObject({ turnId: "turn_resp_ho2_open" });
    expectClosedBracket(evs, "turn_inv1_handoff_1", "turn.done");
    expectClosedBracket(evs, "turn_inv1_handoff_2", "turn.abort");
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.find((t) => t.turnId === "turn_resp_ho2_open")?.handoffs).toMatchObject([{ toAgentName: "Echoer" }]);
  });

  it("a bracket closes once: a second result for the same transfer call closes nothing more", () => {
    const evs = run([
      ...src("resp_ho2_twice", [["call_a", "transfer_to_Echoer"], ["call_b", "transfer_to_Shouter"]]),
      requested("call_a", "transfer_to_Echoer"),
      requested("call_b", "transfer_to_Shouter"),
      abortedOutput("call_b", "transfer_to_Shouter"),
      abortedOutput("call_b", "transfer_to_Shouter"),
      occurred("call_a", "transfer_to_Echoer", "Echoer"),
    ]);
    expect(terminalsOf(evs, "turn_inv1_handoff_2")).toHaveLength(1);
    expect(evs.filter((e) => e.type === "subagent.done" && e.turnId === "turn_inv1_handoff_2")).toHaveLength(1);
  });

  it("negative control: a tool_output for an ordinary function call (no bracket) emits no turn.abort and no subagent.done", () => {
    const evs = run([
      ...src("resp_ho2_plain", [["call_p", "echo"]]),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_p", status: "completed", output: "hi" },
        output: "hi",
      }),
      { type: "__host_complete__" },
    ]);
    expect(evs.some((e) => e.type === "turn.abort" || e.type === "subagent.done")).toBe(false);
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { type: "success" } });
  });
});

// A transfer whose handoff fails (agents-core 0.22.0). The handoff's invocation
// fails (its `onHandoff` throws, or the model's handoff input is empty or does
// not parse, handoff.mjs:171-199, before `onHandoff` runs) and the handoff has
// an `errorFunction`: that function builds the transfer's result, and the
// runner streams it as a tool_output stamped `executionStatus: "executed"`
// where handoff_occurred was due (0.22.0 runner/toolExecution.mjs:1818-1834); a
// later model call follows. With no `errorFunction` the runner rethrows
// (:1821), no result streams, and the turns close at flush. The sub-run
// failed, so its nested turn closes with turn.error (§8.0 item 29: failed ⇒
// error) and a fixed message, then subagent.done; the result lands as the
// call's tool.done. A second transfer of the same response gets no run-item at
// all in 0.22.0 (executeHandoffCalls drops it from the step); the failed
// transfer's result releases the source round as handoff_occurred does: the
// second call stops being pending and the round closes in that push (§8.0
// item 14's second trigger).
describe("createOpenaiNormalizer — a transfer whose handoff failed (agents-core 0.22.0)", () => {
  const fcItem = (callId: string, name: string): { [k: string]: JsonValue } => ({
    id: `fc_${callId}`, type: "function_call", status: "completed", arguments: "{}", call_id: callId, name,
  });
  const fc = (callId: string, name: string): JsonValue[] => [
    rawModel({ type: "response.output_item.added", item: { ...fcItem(callId, name), status: "in_progress", arguments: "" } }),
    rawModel({ type: "response.function_call_arguments.done", item_id: `fc_${callId}`, arguments: "{}" }),
  ];
  // The source round's usage U and the next response's usage V differ, so a
  // check that U lands on the source round's close is not vacuous.
  const U = { input_tokens: 90, output_tokens: 12, total_tokens: 102 };
  const V = { input_tokens: 7, output_tokens: 3, total_tokens: 10 };
  const src = (id: string, calls: [string, string][], listed: boolean): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    ...calls.flatMap(([c, n]) => fc(c, n)),
    rawModel({ type: "response.completed", response: { id, status: "completed", usage: U, ...(listed ? { output: calls.map(([c, n]) => fcItem(c, n)) } : {}) } }),
  ];
  const requested = (callId: string, name: string): JsonValue =>
    runItem("handoff_requested", {
      type: "handoff_call_item",
      rawItem: { type: "function_call", name, callId, status: "completed", arguments: "{}" },
      agent: { name: "Triage" },
    });
  const FEEDBACK = "handoff failed: boom";
  const failedOutput = (callId: string, name: string, executionStatus: string | null = "executed"): JsonValue =>
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: { type: "function_call_result", name, callId, status: "completed", output: { type: "text", text: FEEDBACK } },
      output: FEEDBACK,
      ...(executionStatus !== null ? { executionStatus } : {}),
    });
  const nextRound: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_after" } }),
    rawModel({ type: "response.output_text.delta", item_id: "m_after", delta: "x" }),
    rawModel({ type: "response.completed", response: { id: "resp_after", status: "completed", usage: V } }),
  ];
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function fold(evs: AgEvent[]): Reducer {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  }
  const terminalsOf = (evs: AgEvent[], tid: string): AgEvent[] =>
    evs.filter((e) => (e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error") && e.turnId === tid);
  const ONE: [string, string][] = [["call_a", "transfer_to_Echoer"]];
  const TWO: [string, string][] = [["call_a", "transfer_to_Echoer"], ["call_b", "transfer_to_Shouter"]];

  it("one transfer: the nested turn closes AT the result with turn.error (fixed message, no usage), then subagent.done, then the call's tool.done", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    for (const e of [...src("resp_src", ONE, false), requested("call_a", "transfer_to_Echoer")]) n.push(e);
    const batch = n.push(failedOutput("call_a", "transfer_to_Echoer"));
    expect(batch.map((e) => [e.type, "turnId" in e ? e.turnId : undefined])).toEqual([
      ["turn.error", "turn_inv1_handoff_1"],
      ["subagent.done", "turn_inv1_handoff_1"],
      ["tool.done", "turn_resp_src"],
      // The source reply's message, now that nothing of it is pending. The run goes on.
      ["message.end", undefined],
    ]);
    expect(batch[0]).toEqual({ type: "turn.error", seq: batch[0]?.seq, turnId: "turn_inv1_handoff_1", message: "Handoff invocation failed" });
    expect(batch[2]).toMatchObject({
      toolCallId: "call_a",
      content: [{ type: "text", text: FEEDBACK }],
      outcome: "ok",
      providerMetadata: { executionStatus: "executed" },
    });
  });

  it("one transfer, whole stream: exactly one terminal for the nested turn; the source round and the next model call close success; the fold records the nested turn as error; no park", () => {
    const evs = run([...src("resp_src", ONE, false), requested("call_a", "transfer_to_Echoer"), failedOutput("call_a", "transfer_to_Echoer"), ...nextRound]);
    expect(terminalsOf(evs, "turn_inv1_handoff_1").map((e) => e.type)).toEqual(["turn.error"]);
    expect(terminalsOf(evs, "turn_resp_src")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(evs.some((e) => e.type === "turn.abort")).toBe(false);
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.find((t) => t.turnId === "turn_inv1_handoff_1")?.outcome).toMatchObject({ type: "error", message: "Handoff invocation failed" });
  });

  it("the message is fixed: a different errorFunction text changes the tool.done content, never the turn.error", () => {
    const other = (callId: string): JsonValue =>
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "transfer_to_Echoer", callId, status: "completed", output: "sk-not-a-secret: the host's own words" },
        output: "sk-not-a-secret: the host's own words",
        executionStatus: "executed",
      });
    const evs = run([...src("resp_src", ONE, false), requested("call_a", "transfer_to_Echoer"), other("call_a"), ...nextRound]);
    expect(evs.find((e) => e.type === "turn.error")).toMatchObject({ message: "Handoff invocation failed" });
    expect(JSON.stringify(evs.find((e) => e.type === "turn.error"))).not.toContain("host's own words");
  });

  // §8.0 item 14's second release trigger and §10 item 46's failed-transfer
  // legs. The failed-transfer stream: transfers c1 (call_a) and c2 (call_b) in
  // one source round with usage U, handoff_requested c1, c1's result stamped
  // `executed` where handoff_occurred was due, no run-item for c2, then one
  // round of the source agent (usage V). The source round and the source turn
  // are the ones that hold c1 and c2.
  const SRC = "turn_resp_src";
  const SRC_MSG = "msg_turn_resp_src";
  const NEXT = "turn_resp_after";
  const usageU = { inputTokens: 90, outputTokens: 12 };
  const ownerOf = (e: AgEvent): string | undefined => (e.type === "message.end" ? e.id : "turnId" in e ? e.turnId : undefined);
  const closesSrc = (e: AgEvent): boolean =>
    (e.type === "message.end" && e.id === SRC_MSG) || ((e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error") && e.turnId === SRC);
  function pushes(s: JsonValue[]): { batches: AgEvent[][]; flushed: AgEvent[]; all: AgEvent[] } {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const batches = s.map((e) => n.push(e));
    const flushed = n.flush();
    return { batches, flushed, all: [...batches.flat(), ...flushed] };
  }
  const blocksOf = (r: Reducer) => r.result().messages.flatMap((m) => m.content);
  /** The source reply ends in this batch: `doneId`'s tool.done, then its message.end with its usage; the turn stays open. */
  function expectReleasedIn(batch: AgEvent[], doneId: string): void {
    const iDone = batch.findIndex((e) => e.type === "tool.done" && e.toolCallId === doneId);
    const iEnd = batch.findIndex((e) => e.type === "message.end" && e.id === SRC_MSG);
    expect(iDone).toBeGreaterThanOrEqual(0);
    expect(iEnd).toBeGreaterThan(iDone);
    expect(batch[iEnd]).toMatchObject({ usage: usageU });
    expect(terminalsOf(batch, SRC)).toEqual([]);
  }
  /** Nothing closes the source round from push(); flush closes it as message.end{U}, then exactly one turn.abort stream-truncated. */
  function expectFlushAbort(batches: AgEvent[][], flushed: AgEvent[]): void {
    expect(batches.flat().filter(closesSrc)).toEqual([]);
    const iEnd = flushed.findIndex((e) => e.type === "message.end" && e.id === SRC_MSG);
    const aborts = flushed.filter((e) => e.type === "turn.abort" && e.turnId === SRC);
    expect(flushed[iEnd]).toMatchObject({ usage: usageU });
    expect(aborts).toHaveLength(1);
    expect(flushed.findIndex((e) => e.type === "turn.abort" && e.turnId === SRC)).toBeGreaterThan(iEnd);
    expect(aborts[0]).toMatchObject({ reason: "stream-truncated" });
    expect(flushed.filter((e) => (e.type === "turn.done" || e.type === "turn.error") && e.turnId === SRC)).toEqual([]);
  }

  function releaseLeg(listed: boolean): void {
    const out = failedOutput("call_a", "transfer_to_Echoer");
    const s = [...src("resp_src", TWO, listed), requested("call_a", "transfer_to_Echoer"), out, ...nextRound];
    const { batches, flushed, all } = pushes(s);
    const at = batches[s.indexOf(out)] ?? [];
    expect(at.map((e) => [e.type, ownerOf(e)])).toEqual([
      ["turn.error", "turn_inv1_handoff_1"],
      ["subagent.done", "turn_inv1_handoff_1"],
      ["tool.done", SRC],
      // An ext event carries no turnId; its owner is the last-opened turn at
      // fold time, the source turn that subagent.done just restored.
      ["ext.openai.dropped-call", undefined],
      ["message.end", SRC_MSG],
    ]);
    expect(at[2]).toMatchObject({ toolCallId: "call_a" });
    expect(at[3]).toEqual({
      type: "ext.openai.dropped-call",
      seq: at[3]?.seq,
      toolCallId: "call_b",
      name: "transfer_to_Shouter",
      forTurnId: SRC,
      reason: "no-run-item-at-failed-handoff",
    });
    expectReleasedIn(at, "call_a");
    // The next reply is a message of the same turn, which has the usage of both.
    expect(all.filter((e) => e.type === "turn.start")).toMatchObject([{ turnId: SRC }]);
    expect(all.find((e) => e.type === "message.start" && e.id === "msg_turn_resp_after")).toMatchObject({ turnId: SRC });
    expect(terminalsOf(all, SRC)).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, usage: { inputTokens: 97, outputTokens: 15 } }]);
    expect(terminalsOf(all, "turn_inv1_handoff_1").map((e) => e.type)).toEqual(["turn.error"]);
    expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "call_b")).toBe(false);
    expect(all.some((e) => e.type === "turn.abort")).toBe(false);
    expect(flushed).toEqual([]);
    const r = fold(all);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.find((t) => t.turnId === SRC)?.outcome).toMatchObject({ type: "success" });
    expect(blocksOf(r).some((b) => b.type === "tool-call" && b.toolCallId === "call_b")).toBe(true);
    expect(blocksOf(r).some((b) => b.type === "tool-result" && b.toolCallId === "call_b")).toBe(false);
  }
  it("two transfers, §10.46 failed-transfer leg: the executed result of the first releases the source round in its own push — c1's tool.done, the ignored call carried as ext.openai.dropped-call, message.end without usage, one turn.done{success, U} — before the next response's turn.start; c2 never gets a tool.done", () => releaseLeg(false));
  it("two transfers (the terminal lists both calls), §10.46 failed-transfer leg: the executed result of the first releases the source round in its own push — c1's tool.done, the ignored call carried as ext.openai.dropped-call, message.end without usage, one turn.done{success, U} — before the next response's turn.start; c2 never gets a tool.done", () => releaseLeg(true));

  it("§10.46 failed-transfer leg, cut after c1's executed result: the source reply ends in that push, and flush aborts the run's turn, as the stream was cut", () => {
    const out = failedOutput("call_a", "transfer_to_Echoer");
    const s = [...src("resp_src", TWO, false), requested("call_a", "transfer_to_Echoer"), out];
    const { batches, flushed, all } = pushes(s);
    expectReleasedIn(batches[s.indexOf(out)] ?? [], "call_a");
    expect(flushed).toMatchObject([{ type: "turn.abort", turnId: SRC, reason: "stream-truncated" }]);
    expect(terminalsOf(all, SRC)).toHaveLength(1);
    expect(fold(all).needsResync).toBe(false);
  });

  function lateLeg(status: string | null): void {
    const late = failedOutput("call_b", "transfer_to_Shouter", status);
    const s = [...src("resp_src", TWO, false), requested("call_a", "transfer_to_Echoer"), failedOutput("call_a", "transfer_to_Echoer"), late, ...nextRound];
    const { batches, all } = pushes(s);
    expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "call_b")).toBe(false);
    expect(batches[s.indexOf(late)]).toMatchObject([
      { type: "ext.openai.dropped-call", toolCallId: "call_b", forTurnId: SRC, reason: "result-after-release" },
    ]);
    expect(terminalsOf(all, SRC)).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(fold(all).needsResync).toBe(false);
  }
  it("§10.46 failed-transfer leg, a late result for the ignored call stamped executed directly after c1's: no tool.done for it (ext.openai.dropped-call result-after-release); no park", () => lateLeg("executed"));
  it("§10.46 failed-transfer leg, a late result for the ignored call with no executionStatus directly after c1's: no tool.done for it (ext.openai.dropped-call result-after-release); no park", () => lateLeg(null));

  it("§10.46 failed-transfer negative legs: c1's result with no executionStatus, or no handoff_requested for c1 — c1's tool.done lands, nothing is released, and flush closes the source round message.end{U} then one turn.abort stream-truncated", () => {
    const feeds: JsonValue[][] = [
      [...src("resp_src", TWO, false), requested("call_a", "transfer_to_Echoer"), failedOutput("call_a", "transfer_to_Echoer", null), ...nextRound],
      [...src("resp_src", TWO, false), failedOutput("call_a", "transfer_to_Echoer"), ...nextRound],
    ];
    for (const s of feeds) {
      const { batches, flushed, all } = pushes(s);
      expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "call_a")).toBe(true);
      expect(all.some((e) => e.type === "ext.openai.dropped-call")).toBe(false);
      expectFlushAbort(batches, flushed);
      expect(fold(all).needsResync).toBe(false);
    }
  });

  // A third call of the source round, beside c1 and c2.
  const lookupCalled = runItem("tool_called", {
    type: "tool_call_item",
    rawItem: { type: "function_call", name: "lookup", callId: "call_f", status: "completed", arguments: "{}" },
  });
  const lookupOutput = runItem("tool_output", {
    type: "tool_call_output_item",
    rawItem: { type: "function_call_result", name: "lookup", callId: "call_f", status: "completed", output: "found" },
    output: "found",
  });
  const THREE: [string, string][] = [...TWO, ["call_f", "lookup"]];

  it("§10.46 failed-transfer leg, a sibling function call acknowledged (tool_called) and still pending: c2 stops being pending, nothing is released, no tool.done for c2 or f, and flush closes the source round message.end{U} then one turn.abort stream-truncated", () => {
    const s = [...src("resp_src", THREE, false), lookupCalled, requested("call_a", "transfer_to_Echoer"), failedOutput("call_a", "transfer_to_Echoer"), ...nextRound];
    const { batches, flushed, all } = pushes(s);
    expect(all.filter((e) => e.type === "ext.openai.dropped-call")).toMatchObject([{ toolCallId: "call_b", reason: "no-run-item-at-failed-handoff" }]);
    expect(all.some((e) => e.type === "tool.done" && (e.toolCallId === "call_b" || e.toolCallId === "call_f"))).toBe(false);
    expectFlushAbort(batches, flushed);
    expect(fold(all).needsResync).toBe(false);
  });

  it("§10.46 failed-transfer leg, a pending shell_call of the source round (tool_called, no output): the second trigger leaves it pending, and flush closes the source round message.end{U} then one turn.abort stream-truncated", () => {
    const SH = { type: "shell_call", id: "sh_s", call_id: "call_s", status: "completed", action: { commands: ["echo hi"] } };
    const s = [
      rawModel({ type: "response.created", response: { id: "resp_src" } }),
      ...fc("call_a", "transfer_to_Echoer"),
      ...fc("call_b", "transfer_to_Shouter"),
      rawModel({ type: "response.output_item.added", item: SH, output_index: 2 }),
      rawModel({ type: "response.output_item.done", item: SH, output_index: 2 }),
      rawModel({ type: "response.completed", response: { id: "resp_src", status: "completed", usage: U, output: [fcItem("call_a", "transfer_to_Echoer"), fcItem("call_b", "transfer_to_Shouter"), SH] } }),
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "shell_call", id: "sh_s", callId: "call_s", status: "completed", action: { commands: ["echo hi"] } } }),
      requested("call_a", "transfer_to_Echoer"),
      failedOutput("call_a", "transfer_to_Echoer"),
      ...nextRound,
    ];
    const { batches, flushed, all } = pushes(s);
    expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "call_s")).toBe(false);
    expect(all.filter((e) => e.type === "ext.openai.dropped-call")).toMatchObject([{ toolCallId: "call_b", reason: "no-run-item-at-failed-handoff" }]);
    expectFlushAbort(batches, flushed);
    expect(fold(all).needsResync).toBe(false);
  });

  it("a host-reordered feed, c1's executed result before the source round's response.completed (the engine sends response.completed first): c2 stops being pending at the result, and the round closes success at response.completed with its usage, nothing at flush", () => {
    const out = failedOutput("call_a", "transfer_to_Echoer");
    const withCompleted = src("resp_src", TWO, false);
    const completed = withCompleted.at(-1) ?? null;
    const s = [...withCompleted.slice(0, -1), requested("call_a", "transfer_to_Echoer"), out, completed, ...nextRound];
    const { batches, flushed, all } = pushes(s);
    const atOut = batches[s.indexOf(out)] ?? [];
    expect(atOut.filter((e) => e.type === "ext.openai.dropped-call")).toMatchObject([{ toolCallId: "call_b", reason: "no-run-item-at-failed-handoff" }]);
    expect(atOut.filter(closesSrc)).toEqual([]);
    const atCompleted = batches[s.indexOf(completed)] ?? [];
    expect(terminalsOf(atCompleted, SRC)).toEqual([]);
    const endAtCompleted = atCompleted.filter((e) => e.type === "message.end" && e.id === SRC_MSG);
    expect(endAtCompleted).toHaveLength(1);
    expect(endAtCompleted[0]).toMatchObject({ usage: usageU });
    expect(terminalsOf(all, SRC)).toHaveLength(1);
    expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "call_b")).toBe(false);
    expect(flushed).toEqual([]);
    expect(fold(all).needsResync).toBe(false);
  });

  it("§10.46 failed-transfer leg, the sibling's result lands after c1's: that push closes the source round — f's tool.done, message.end without usage, one turn.done{success, U}; c2 never gets a tool.done; no park", () => {
    const out = failedOutput("call_a", "transfer_to_Echoer");
    const s = [...src("resp_src", THREE, false), lookupCalled, requested("call_a", "transfer_to_Echoer"), out, lookupOutput, ...nextRound];
    const { batches, flushed, all } = pushes(s);
    expect((batches[s.indexOf(out)] ?? []).filter(closesSrc)).toEqual([]);
    expectReleasedIn(batches[s.indexOf(lookupOutput)] ?? [], "call_f");
    expect(terminalsOf(all, SRC)).toHaveLength(1);
    expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "call_b")).toBe(false);
    expect(flushed).toEqual([]);
    expect(fold(all).needsResync).toBe(false);
  });

  it("negative controls: the same result with no executionStatus (the <=0.8.0 ignored-transfer shape) or an unknown value keeps turn.abort with no reason", () => {
    for (const status of [null, "skipped"]) {
      const evs = run([...src("resp_src", ONE, false), requested("call_a", "transfer_to_Echoer"), failedOutput("call_a", "transfer_to_Echoer", status), ...nextRound]);
      const term = terminalsOf(evs, "turn_inv1_handoff_1");
      expect(term.map((e) => e.type)).toEqual(["turn.abort"]);
      expect(term[0]).not.toHaveProperty("reason");
      expect(evs.some((e) => e.type === "turn.error")).toBe(false);
    }
  });

  it("negative control: an executed result for a call with no open transfer bracket closes no nested turn", () => {
    const evs = run([...src("resp_src", ONE, false), failedOutput("call_a", "transfer_to_Echoer"), ...nextRound]);
    expect(evs.some((e) => e.type === "turn.error" || e.type === "subagent.done")).toBe(false);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "call_a", outcome: "ok" });
  });

  it("negative control, a resumed invoke: the transfer's bracket opened in the earlier invoke and closed there at flush; the failed result in the resumed invoke closes nothing and lands as a plain tool.done", () => {
    // agents-core 0.22.0, an approval beside the transfer: the first invoke
    // pauses with the transfer requested; the handoff runs, and fails, only
    // after the resume, in a new invoke whose normalizer holds no bracket.
    const first = run([...src("resp_src", ONE, false), requested("call_a", "transfer_to_Echoer")]);
    expect(terminalsOf(first, "turn_inv1_handoff_1")).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }]);
    const n2 = createOpenaiNormalizer({ invokeId: "inv2" });
    const resumed = [failedOutput("call_a", "transfer_to_Echoer"), ...nextRound].flatMap((e) => n2.push(e)).concat(n2.flush());
    expect(resumed.some((e) => e.type === "turn.error" || e.type === "subagent.done")).toBe(false);
    expect(resumed.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "call_a", outcome: "ok" });
    const r = fold([...first, ...resumed]);
    expect(r.result().turns.find((t) => t.turnId === "turn_inv1_handoff_1")?.outcome).toMatchObject({ type: "aborted" });
  });
});

// HO-P — the handoff round release (§8.0 item 14, draft.5; the A′ per-call
// rule). Live evidence: handoff-parallel-gpt6sol, one response with two
// transfer function_calls; agents-core 0.18.0 runs the first and filters the
// other out of the step, so no run-item ever names it. At handoff_occurred,
// each call of the source round still without a result that is a
// function_call this invoke started and has had NO run-item streamed for it
// stops being pending: it is carried as ext.openai.dropped-call (never a
// tool.done), and the round's deferred close is released once nothing of the
// round is still pending. A later result for such a call rides the same carry.
describe("createOpenaiNormalizer — HO-P handoff round release (§8.0 item 14)", () => {
  const U = { input_tokens: 90, output_tokens: 12, total_tokens: 102 };
  function fc(callId: string, name: string): JsonValue[] {
    return [
      rawModel({ type: "response.output_item.added", item: { id: `fc_${callId}`, type: "function_call", status: "in_progress", arguments: "", call_id: callId, name } }),
      rawModel({ type: "response.function_call_arguments.done", item_id: `fc_${callId}`, arguments: "{}" }),
    ];
  }
  const requested = (callId: string, name: string): JsonValue =>
    runItem("handoff_requested", {
      type: "handoff_call_item",
      rawItem: { type: "function_call", name, callId, status: "completed", arguments: "{}" },
      agent: { name: "spike" },
    });
  const occurred = (callId: string, name: string, target: string): JsonValue =>
    runItem("handoff_occurred", {
      type: "handoff_output_item",
      rawItem: { type: "function_call_result", name, callId, status: "completed", output: { type: "text", text: `{"assistant":"${target}"}` } },
      sourceAgent: { name: "spike" },
      targetAgent: { name: target },
    });
  const echoerRound: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_p_echo" } }),
    rawModel({ type: "response.output_text.delta", item_id: "msg_p_echo", delta: "handoff-parallel-probe" }),
    rawModel({ type: "response.completed", response: { id: "resp_p_echo", status: "completed", usage: U } }),
  ];
  const PARALLEL: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_p_src" } }),
    ...fc("call_ec", "transfer_to_Echoer"),
    ...fc("call_sh", "transfer_to_Shouter"),
    rawModel({ type: "response.completed", response: { id: "resp_p_src", status: "completed", usage: U } }),
    requested("call_ec", "transfer_to_Echoer"),
    occurred("call_ec", "transfer_to_Echoer", "Echoer"),
    { type: "agent_updated_stream_event", agent: { name: "Echoer" } },
    ...echoerRound,
  ];
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function fold(evs: AgEvent[]): Reducer {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  }

  it("the source reply ends at handoff_occurred: the ignored call is carried as ext.openai.dropped-call, never a tool.done; no turn.abort", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const isRequested = (e: JsonValue): boolean =>
      typeof e === "object" && e !== null && !Array.isArray(e) && e["name"] === "handoff_requested";
    // Everything up to and including handoff_requested; then handoff_occurred's own batch.
    for (const e of PARALLEL.slice(0, PARALLEL.findIndex(isRequested) + 1)) n.push(e);
    const batch = n.push(occurred("call_ec", "transfer_to_Echoer", "Echoer"));
    const owner = (e: AgEvent): string | undefined => (e.type === "message.end" ? e.id : "turnId" in e ? e.turnId : undefined);
    expect(batch.map((e) => [e.type, owner(e)])).toEqual([
      ["turn.done", "turn_inv1_handoff_1"],
      ["subagent.done", "turn_inv1_handoff_1"],
      ["handoff", "turn_resp_p_src"],
      ["tool.done", "turn_resp_p_src"],
      // An ext event carries no turnId (a reserved ext key); its owner is the
      // last-opened turn at fold time — the source turn, which subagent.done
      // just restored (INV-OWNER).
      ["ext.openai.dropped-call", undefined],
      ["message.end", "msg_turn_resp_p_src"],
    ]);
    expect(batch.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "call_ec" });
    expect(batch.find((e) => e.type === "ext.openai.dropped-call")).toMatchObject({
      toolCallId: "call_sh",
      name: "transfer_to_Shouter",
      forTurnId: "turn_resp_p_src",
      reason: "no-run-item-at-handoff",
    });
    expect(batch.at(-1)).toMatchObject({ usage: { inputTokens: 90, outputTokens: 12 } });
  });

  it("whole stream: no tool.done for the dropped call, no turn.abort, no park; the fold keeps its tool-call block with no result", () => {
    const evs = run(PARALLEL);
    expect(evs.some((e) => e.type === "turn.abort")).toBe(false);
    expect(evs.some((e) => e.type === "tool.done" && e.toolCallId === "call_sh")).toBe(false);
    expect(evs.filter((e) => e.type === "ext.openai.dropped-call")).toHaveLength(1);
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns.find((t) => t.turnId === "turn_resp_p_src")?.outcome).toMatchObject({ type: "success" });
    const blocks = res.messages.flatMap((m) => m.content);
    expect(blocks.some((b) => b.type === "tool-call" && b.toolCallId === "call_sh")).toBe(true);
    expect(blocks.some((b) => b.type === "tool-result" && b.toolCallId === "call_sh")).toBe(false);
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("guard (a slow but legitimate result): a pending call that DID get a run item (tool_called) is not dropped — the round stays deferred, as today", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_p_slow" } }),
      ...fc("call_ec2", "transfer_to_Echoer"),
      ...fc("call_slow", "echo"),
      rawModel({ type: "response.completed", response: { id: "resp_p_slow", status: "completed", usage: U } }),
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "function_call", name: "echo", callId: "call_slow", status: "completed", arguments: "{}" } }),
      requested("call_ec2", "transfer_to_Echoer"),
      occurred("call_ec2", "transfer_to_Echoer", "Echoer"),
    ]);
    expect(evs.some((e) => e.type === "ext.openai.dropped-call")).toBe(false);
    // Nothing released it at the handoff: the flush does, honestly (O1).
    expect(evs.find((e) => e.type === "turn.abort")).toMatchObject({ turnId: "turn_resp_p_slow", reason: "stream-truncated" });
  });

  it("a LATER result for a released call (not produced by 0.18.0) is carried as ext.openai.dropped-call{reason:'result-after-release'}, never a tool.done; no park", () => {
    const evs = run([
      ...PARALLEL,
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "transfer_to_Shouter", callId: "call_sh", status: "completed", output: "Multiple handoffs detected, ignoring this one." },
        output: "Multiple handoffs detected, ignoring this one.",
      }),
    ]);
    expect(evs.some((e) => e.type === "tool.done" && e.toolCallId === "call_sh")).toBe(false);
    const late = evs.filter((e) => e.type === "ext.openai.dropped-call").at(-1);
    expect(late).toMatchObject({ toolCallId: "call_sh", forTurnId: "turn_resp_p_src", reason: "result-after-release" });
    expect(fold(evs).needsResync).toBe(false);
  });

  it("only the handoff's SOURCE round is released: a no-run-item call pending in an OLDER round is left to the flush", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_p_old" } }),
      ...fc("call_orphan", "echo"),
      rawModel({ type: "response.completed", response: { id: "resp_p_old", status: "completed", usage: U } }),
      ...PARALLEL,
    ]);
    expect(evs.filter((e) => e.type === "ext.openai.dropped-call").map((e) => Reflect.get(e, "toolCallId"))).toEqual(["call_sh"]);
    expect(evs.find((e) => e.type === "turn.abort")).toMatchObject({ turnId: "turn_resp_p_old" });
    expect(evs.filter((e) => e.type === "turn.start" && e.turnId === "turn_resp_p_old")).toHaveLength(1);
  });

  // §10 item 44 legs f′, g, h, i (draft.5). Stream: transfers c1 and c2 and a
  // non-transfer call f in one source round (usage U), then f's run-item, then
  // handoff_requested/handoff_occurred for c1, then one target round.
  const legU = { input_tokens: 90, output_tokens: 12, total_tokens: 102 };
  function legStream(fItem: JsonValue | undefined, opts: { c2?: boolean; fOutput?: boolean } = {}): JsonValue[] {
    const c2 = opts.c2 ?? true;
    return [
      rawModel({ type: "response.created", response: { id: "resp_leg" } }),
      ...fc("c1", "transfer_to_X"),
      ...(c2 ? fc("c2", "transfer_to_Y") : []),
      ...fc("f", "lookup"),
      rawModel({ type: "response.completed", response: { id: "resp_leg", status: "completed", usage: legU } }),
      ...(fItem !== undefined ? [fItem] : []),
      requested("c1", "transfer_to_X"),
      occurred("c1", "transfer_to_X", "X"),
      ...(opts.fOutput === true
        ? [
            runItem("tool_output", {
              type: "tool_call_output_item",
              rawItem: { type: "function_call_result", name: "lookup", callId: "f", status: "completed", output: "found" },
              output: "found",
            }),
          ]
        : []),
      ...echoerRound,
    ];
  }
  const toolCalledF = runItem("tool_called", {
    type: "tool_call_item",
    rawItem: { type: "function_call", name: "lookup", callId: "f", status: "completed", arguments: "{}" },
  });
  const legOwner = (e: AgEvent): string | undefined => (e.type === "message.end" ? e.id : "turnId" in e ? e.turnId : undefined);
  function pushes(s: JsonValue[]): { batches: AgEvent[][]; flushed: AgEvent[] } {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const batches = s.map((e) => n.push(e));
    return { batches, flushed: n.flush() };
  }
  const isNative = (name: string) => (e: JsonValue): boolean =>
    typeof e === "object" && e !== null && !Array.isArray(e) && e["name"] === name;
  const SRC = "turn_resp_leg";
  const SRC_MSG = "msg_turn_resp_leg";

  it("§10.44 leg f′: an acknowledged call (tool_called f) keeps the round deferred at the handoff; c2 stops being pending; flush releases message.end{U} then turn.abort", () => {
    const s = legStream(toolCalledF);
    const { batches, flushed } = pushes(s);
    const atHandoff = batches[s.findIndex(isNative("handoff_occurred"))] ?? [];
    expect(atHandoff.some((e) => e.type === "tool.done" && e.toolCallId === "c1")).toBe(true);
    // Apart from c1's tool.done, the handoff event (its owner is the source turn)
    // and ext.* carries, nothing in that batch names the source turn.
    expect(
      atHandoff.filter(
        (e) => legOwner(e) === SRC || legOwner(e) === SRC_MSG,
      ).filter((e) => !(e.type === "tool.done" && e.toolCallId === "c1") && e.type !== "handoff" && !e.type.startsWith("ext.")),
    ).toEqual([]);
    const all = [...batches.flat(), ...flushed];
    expect(all.filter((e) => e.type === "tool.done" && (e.toolCallId === "c2" || e.toolCallId === "f"))).toEqual([]);
    const iEnd = flushed.findIndex((e) => e.type === "message.end" && e.id === SRC_MSG);
    const iAbort = flushed.findIndex((e) => e.type === "turn.abort" && e.turnId === SRC);
    expect(flushed[iEnd]).toMatchObject({ usage: { inputTokens: 90, outputTokens: 12 } });
    expect(iAbort).toBeGreaterThan(iEnd);
    expect(flushed[iAbort]).toMatchObject({ reason: "stream-truncated" });
    expect(all.filter((e) => e.type === "turn.abort" && e.turnId === SRC)).toHaveLength(1);
    expect(all.filter((e) => e.type === "turn.done" && e.turnId === SRC)).toHaveLength(0);
    expect(fold(all).needsResync).toBe(false);
  });

  for (const withC2 of [true, false]) {
    it(`§10.44 leg g${withC2 ? "" : " (no c2)"}: f's result after the handoff drains the round — f's tool.done, message.end{U}, and one turn.done for the run; ${withC2 ? "c2 never gets a tool.done" : "nothing is released at the handoff"}`, () => {
      const s = legStream(toolCalledF, { c2: withC2, fOutput: true });
      const { batches, flushed } = pushes(s);
      const atHandoff = batches[s.findIndex(isNative("handoff_occurred"))] ?? [];
      expect(atHandoff.some((e) => (e.type === "message.end" && e.id === SRC_MSG) || ((e.type === "turn.done" || e.type === "turn.abort") && e.turnId === SRC))).toBe(false);
      // The target agent's reply can have ended by then: the turn's close waits for f's result too.
      const atF = batches[s.findIndex(isNative("tool_output"))] ?? [];
      const iF = atF.findIndex((e) => e.type === "tool.done" && e.toolCallId === "f");
      const iEnd = atF.findIndex((e) => e.type === "message.end" && e.id === SRC_MSG);
      expect(iF).toBeGreaterThanOrEqual(0);
      expect(iEnd).toBeGreaterThan(iF);
      expect(atF[iEnd]).toMatchObject({ usage: { inputTokens: 90, outputTokens: 12 } });
      const all = [...batches.flat(), ...flushed];
      const done = all.filter((e) => e.type === "turn.done" && e.turnId === SRC);
      expect(done).toMatchObject([{ outcome: { type: "success" } }]);
      expect(all.indexOf(done[0] as AgEvent)).toBeGreaterThan(all.indexOf(atF[iEnd] as AgEvent));
      expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "c2")).toBe(false);
      expect(flushed).toEqual([]);
      const r = fold(all);
      expect(r.needsResync).toBe(false);
      const res = r.result();
      expect(res.turns.find((t) => t.turnId === SRC)?.outcome).toMatchObject({ type: "success" });
      const blocks = res.messages.flatMap((m) => m.content);
      expect(blocks.some((b) => b.type === "tool-result" && b.toolCallId === "f")).toBe(true);
      expect(blocks.some((b) => b.type === "tool-result" && b.toolCallId === "c2")).toBe(false);
    });
  }

  it("§10.44 leg h: an approval-pending call (tool_approval_requested f) keeps its message open; flush closes the turn as paused, naming only f's ask, with the usage of both replies", () => {
    const approval = runItem("tool_approval_requested", {
      type: "tool_approval_item",
      rawItem: { type: "function_call", name: "lookup", callId: "f", status: "completed", arguments: "{}" },
    });
    const s = legStream(approval);
    const { batches, flushed } = pushes(s);
    const all = [...batches.flat(), ...flushed];
    expect(all.some((e) => e.type === "hitl.ask" && e.toolCallId === "f")).toBe(true);
    const atHandoff = batches[s.findIndex(isNative("handoff_occurred"))] ?? [];
    expect(atHandoff.some((e) => (e.type === "message.end" && e.id === SRC_MSG) || ((e.type === "turn.done" || e.type === "turn.abort") && e.turnId === SRC))).toBe(false);
    const done = flushed.filter((e) => e.type === "turn.done" && e.turnId === SRC);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({
      outcome: { type: "paused", asks: [{ askId: expect.stringMatching(/^approval_f@[0-9a-f]{32}$/), kind: "approval", toolCallId: "f" }] },
      usage: { inputTokens: 180, outputTokens: 24 },
    });
    expect(Reflect.get(Reflect.get(done[0] ?? {}, "outcome") ?? {}, "asks")).toHaveLength(1);
    expect(all.some((e) => e.type === "turn.abort" && e.turnId === SRC)).toBe(false);
  });

  it("§10.44 leg i: f's only run-item carries a name the normalizer does not map — it counts as a run-item, so the output equals leg f′'s (seq stripped, ext.* excluded)", () => {
    const unmapped = runItem("future_tool_event", {
      type: "future_item",
      rawItem: { type: "function_call", name: "lookup", callId: "f", status: "completed", arguments: "{}" },
    });
    const view = (s: JsonValue[]): unknown[] => {
      const { batches, flushed } = pushes(s);
      return [...batches.flat(), ...flushed]
        .filter((e) => !e.type.startsWith("ext."))
        .map((e) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== "seq")));
    };
    const iOut = view(legStream(unmapped));
    expect(iOut).toEqual(view(legStream(toolCalledF)));
    const { batches, flushed } = pushes(legStream(unmapped));
    const all = [...batches.flat(), ...flushed];
    expect(all.some((e) => e.type === "tool.done" && e.toolCallId === "f")).toBe(false);
    expect(flushed.filter((e) => e.type === "turn.abort" && e.turnId === SRC)).toMatchObject([{ reason: "stream-truncated" }]);
  });

  it("an unmapped run-item naming an id that is NOT an awaited call clears nothing: c2 is still released at the handoff", () => {
    const stray = runItem("future_tool_event", {
      type: "future_item",
      rawItem: { type: "function_call", name: "other", callId: "not_a_call_here", status: "completed", arguments: "{}" },
    });
    const evs = run([...PARALLEL.slice(0, 6), stray, ...PARALLEL.slice(6)]);
    expect(evs.filter((e) => e.type === "ext.openai.dropped-call")).toMatchObject([{ toolCallId: "call_sh", reason: "no-run-item-at-handoff" }]);
    expect(evs.find((e) => e.type === "turn.done" && e.turnId === "turn_resp_p_src")).toMatchObject({ outcome: { type: "success" } });
  });

  it("a single handoff is untouched: no ext.openai.dropped-call", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_p_one" } }),
      ...fc("call_one", "transfer_to_Echoer"),
      rawModel({ type: "response.completed", response: { id: "resp_p_one", status: "completed", usage: U } }),
      requested("call_one", "transfer_to_Echoer"),
      occurred("call_one", "transfer_to_Echoer", "Echoer"),
      { type: "__host_complete__" },
    ]);
    expect(evs.some((e) => e.type === "ext.openai.dropped-call")).toBe(false);
    expect(evs.find((e) => e.type === "turn.done" && e.turnId === "turn_resp_p_one")).toMatchObject({ outcome: { type: "success" } });
  });
});

// The host-supplied partition root. `threadId` is the host's: a
// normalizer constructed with one stamps it on every turn.start and
// message.start (nested turns included) and never places it in a turnId or
// parentTurnId; constructed with none it stamps the placeholder label
// "openai", which is not a partition root.
describe("createOpenaiNormalizer — options.threadId (partition root)", () => {
  const T = "th_host_pkg07b";
  const U = { input_tokens: 9, output_tokens: 3, total_tokens: 12 };
  const fcItem = (callId: string, name: string): JsonValue =>
    rawModel({ type: "response.output_item.added", item: { id: `fc_${callId}`, type: "function_call", call_id: callId, name, arguments: "" } });
  // Two rounds with a handoff between them (a nested turn), a fallback round
  // with no response.created, and a failed response with a misalignment notice.
  const HANDOFF: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_t1" } }),
    fcItem("call_t", "transfer_to_Echoer"),
    rawModel({ type: "response.completed", response: { id: "resp_t1", status: "completed", usage: U } }),
    runItem("handoff_requested", {
      type: "handoff_call_item",
      rawItem: { type: "function_call", name: "transfer_to_Echoer", callId: "call_t", status: "completed", arguments: "{}" },
      agent: { name: "spike" },
    }),
    runItem("handoff_occurred", {
      type: "handoff_output_item",
      rawItem: { type: "function_call_result", name: "transfer_to_Echoer", callId: "call_t", status: "completed", output: { type: "text", text: "{}" } },
      sourceAgent: { name: "spike" },
      targetAgent: { name: "Echoer" },
    }),
    rawModel({ type: "response.created", response: { id: "resp_t2" } }),
    rawModel({ type: "response.output_text.delta", item_id: "m_t2", delta: "hi" }),
    rawModel({ type: "response.completed", response: { id: "resp_t2", status: "completed", usage: U } }),
  ];
  const FALLBACK: JsonValue[] = [rawModel({ type: "response.output_text.delta", item_id: "m_fb", delta: "no created" })];
  const RESUMED: JsonValue[] = [
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: { type: "function_call_result", name: "echo", callId: "call_r", status: "completed", output: "ok" },
      output: "ok",
    }),
    rawModel({ type: "response.created", response: { id: "resp_r" } }),
    rawModel({ type: "response.output_text.delta", item_id: "m_r", delta: "done" }),
    rawModel({ type: "response.completed", response: { id: "resp_r", status: "completed" } }),
  ];
  const FAILED: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_f" } }),
    rawModel({
      type: "response.failed",
      response: { id: "resp_f", status: "failed", error: { code: "misaligned", message: "stopped", misalignment: { detailed_explanation: "why" } } },
    }),
  ];
  const STREAMS: [string, JsonValue[]][] = [["handoff", HANDOFF], ["fallback", FALLBACK], ["resumed", RESUMED], ["failed", FAILED]];
  function run(s: JsonValue[], options?: { threadId?: string }): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1", ...(options ?? {}) });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  const threadIdsOf = (evs: AgEvent[]): unknown[] => evs.filter((e) => "threadId" in e).map((e) => Reflect.get(e, "threadId"));

  for (const [label, stream] of STREAMS) {
    it(`${label}: with threadId T, every stamped threadId is T, no turnId or parentTurnId is T, and the fold roots every turn and message at T`, () => {
      const evs = run(stream, { threadId: T });
      const ids = threadIdsOf(evs);
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids)).toEqual(new Set([T]));
      expect(evs.some((e) => Reflect.get(e, "turnId") === T || Reflect.get(e, "parentTurnId") === T)).toBe(false);
      const r = new Reducer();
      for (const e of evs) r.push(e);
      expect(r.needsResync).toBe(false);
      const res = r.result();
      expect(res.turns.length).toBeGreaterThan(0);
      expect(res.turns.every((t) => t.threadId === T)).toBe(true);
      expect(res.messages.every((m) => m.threadId === T)).toBe(true);
    });

    it(`${label}: with no threadId option the placeholder label "openai" is stamped, as before`, () => {
      const ids = threadIdsOf(run(stream));
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids)).toEqual(new Set(["openai"]));
    });
  }

  it("the nested (handoff) turn is rooted at T too", () => {
    const r = new Reducer();
    for (const e of run(HANDOFF, { threadId: T })) r.push(e);
    const nested = r.result().turns.find((t) => t.turnId === "turn_inv1_handoff_1");
    expect(nested).toMatchObject({ threadId: T, parentTurnId: "turn_resp_t1" });
  });

  it("a handoff_requested before any turn of the invoke has opened never names the host thread as its parent", () => {
    const evs = run(
      [
        runItem("handoff_requested", {
          type: "handoff_call_item",
          rawItem: { type: "function_call", name: "transfer_to_Echoer", callId: "call_early", status: "completed", arguments: "{}" },
          agent: { name: "spike" },
        }),
      ],
      { threadId: T },
    );
    const start = evs.find((e) => e.type === "subagent.start");
    expect(start).toBeDefined();
    expect(Reflect.get(start ?? {}, "parentTurnId")).not.toBe(T);
    // The resumed invoke's own turn, opened here: a real parent carrying T.
    expect(Reflect.get(start ?? {}, "parentTurnId")).toBe("turn_inv1_cb7bf5ae1");
  });

  it("the ext.openai.* vendor segment is unchanged by a threadId", () => {
    const evs = run([{ type: "some_future_envelope" }], { threadId: T });
    expect(evs.some((e) => e.type === "ext.openai.unparsed")).toBe(true);
  });
});

// A resumed invoke whose step items start with handoff_requested.
// agents-core 0.18.0's resumeAcceptedModelResponse streams step items without
// the raw model stream, so the transfer's handoff_requested can be the first
// thing the facet sees: no turn of the invoke is open yet. The facet opens the
// resumed invoke's own turn (turn_<stem>_c<mark of callId>) there and parents the nested
// bracket to it, so the nested turn has a real parent carrying the host thread
// (SPEC §1.2: a nested turn's parentTurnId points at the enclosing turn;
// Partition root and §10 item 55: nested turns included), even when this invoke
// is folded on its own.
describe("createOpenaiNormalizer — a resumed handoff: the bracket's parent is the resumed invoke's own turn", () => {
  const T = "th_host_rh";
  const requested = (callId: string): JsonValue =>
    runItem("handoff_requested", {
      type: "handoff_call_item",
      rawItem: { type: "function_call", name: "transfer_to_Echoer", callId, status: "completed", arguments: "{}" },
      agent: { name: "spike" },
    });
  const occurred = (callId: string): JsonValue =>
    runItem("handoff_occurred", {
      type: "handoff_output_item",
      rawItem: { type: "function_call_result", name: "transfer_to_Echoer", callId, status: "completed", output: { type: "text", text: '{"assistant":"Echoer"}' } },
      sourceAgent: { name: "spike" },
      targetAgent: { name: "Echoer" },
    });
  const targetRound: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_rh_target" } }),
    rawModel({ type: "response.output_text.delta", item_id: "m_rh", delta: "echoed" }),
    rawModel({ type: "response.completed", response: { id: "resp_rh_target", status: "completed" } }),
  ];
  const RESUMED_HANDOFF: JsonValue[] = [
    requested("call_rh"),
    occurred("call_rh"),
    { type: "agent_updated_stream_event", agent: { name: "Echoer" } },
    ...targetRound,
  ];
  function run(s: JsonValue[], options?: { threadId?: string }): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1", ...(options ?? {}) });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  const idOf = (e: AgEvent): unknown => Reflect.get(e, "turnId");

  it("the resume turn opens AT handoff_requested, before the bracket, and is the bracket's parent", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1", threadId: T });
    const batch = n.push(requested("call_rh"));
    expect(batch.map((e) => [e.type, idOf(e)])).toEqual([
      ["turn.start", "turn_inv1_c5c91fe68"],
      ["subagent.start", "turn_inv1_handoff_1"],
    ]);
    expect(batch[0]).toMatchObject({ threadId: T });
    expect(batch[1]).toMatchObject({ parentTurnId: "turn_inv1_c5c91fe68" });
  });

  it("the resume turn opens exactly once: handoff_occurred joins it (handoff and the transfer's tool.done land there)", () => {
    const evs = run(RESUMED_HANDOFF, { threadId: T });
    expect(evs.filter((e) => e.type === "turn.start" && idOf(e) === "turn_inv1_c5c91fe68")).toHaveLength(1);
    expect(evs.find((e) => e.type === "handoff")).toMatchObject({ turnId: "turn_inv1_c5c91fe68", toAgentName: "Echoer" });
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({
      toolCallId: "call_rh",
      turnId: "turn_inv1_c5c91fe68",
      messageId: "turn_inv1_c5c91fe68:call_rh:result",
    });
    // The target's first response adopts the resumed invoke's turn (the existing resume design).
    expect(evs.find((e) => e.type === "message.start" && Reflect.get(e, "role") === "assistant")).toMatchObject({ turnId: "turn_inv1_c5c91fe68" });
  });

  it("folded ON ITS OWN, every turn (the nested one included) is rooted at T, and the nested turn's parent is a real turn; no park", () => {
    const r = new Reducer();
    for (const e of run(RESUMED_HANDOFF, { threadId: T })) r.push(e);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns.every((t) => t.threadId === T)).toBe(true);
    expect(res.messages.every((m) => m.threadId === T)).toBe(true);
    const nested = res.turns.find((t) => t.turnId === "turn_inv1_handoff_1");
    expect(nested).toMatchObject({ parentTurnId: "turn_inv1_c5c91fe68", threadId: T, outcome: { type: "success" } });
    expect(res.turns.some((t) => t.turnId === nested?.parentTurnId)).toBe(true);
  });

  it("an ignored tool_called before the handoff_requested (a function_call step item) changes nothing: still one resume turn, opened at the handoff", () => {
    const toolCalled = runItem("tool_called", {
      type: "tool_call_item",
      rawItem: { type: "function_call", name: "echo", callId: "call_fn", status: "completed", arguments: "{}" },
    });
    const evs = run([toolCalled, ...RESUMED_HANDOFF], { threadId: T });
    const starts = evs.filter((e) => e.type === "turn.start");
    expect(starts.map(idOf)).toEqual(["turn_inv1_c5c91fe68"]);
    expect(evs.find((e) => e.type === "subagent.start")).toMatchObject({ parentTurnId: "turn_inv1_c5c91fe68" });
  });

  it("INV-TURN: no event owned by the resume turn precedes its turn.start (the turn.start moved earlier, nothing moved before it)", () => {
    const evs = run(RESUMED_HANDOFF, { threadId: T });
    const iStart = evs.findIndex((e) => e.type === "turn.start" && idOf(e) === "turn_inv1_c5c91fe68");
    expect(iStart).toBe(0);
    const owned = evs.map((e, i) => [e, i] as const).filter(([e]) => idOf(e) === "turn_inv1_c5c91fe68" || Reflect.get(e, "parentTurnId") === "turn_inv1_c5c91fe68");
    expect(owned.length).toBeGreaterThan(2);
    for (const [, i] of owned) expect(i).toBeGreaterThanOrEqual(iStart);
  });

  it("unchanged: with nothing after the transfer, flush still closes the resume turn with turn.abort (the honest flush), not success", () => {
    const evs = run([requested("call_rh"), occurred("call_rh")], { threadId: T });
    expect(evs.filter((e) => e.type === "turn.abort" && idOf(e) === "turn_inv1_c5c91fe68")).toHaveLength(1);
    expect(evs.some((e) => e.type === "turn.done" && idOf(e) === "turn_inv1_c5c91fe68")).toBe(false);
  });

  it("negative control: a handoff_requested after a turn opened keeps that turn as the parent (no resume turn)", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_rh_src" } }),
      rawModel({ type: "response.output_item.added", item: { id: "fc_rh", type: "function_call", call_id: "call_src", name: "transfer_to_Echoer", arguments: "" } }),
      rawModel({ type: "response.completed", response: { id: "resp_rh_src", status: "completed" } }),
      requested("call_src"),
      occurred("call_src"),
    ]);
    expect(evs.some((e) => e.type === "turn.start" && String(idOf(e)).startsWith("turn_inv1_c"))).toBe(false);
    expect(evs.find((e) => e.type === "subagent.start")).toMatchObject({ parentTurnId: "turn_resp_rh_src" });
  });
});

describe("createOpenaiNormalizer — context compaction", () => {
  // The order of the real SDK: the item's own raw events, the terminal event with it in the
  // output, and its run-item last, after the reply has closed.
  const compaction = (n: number): { [k: string]: JsonValue } => ({ type: "compaction", id: `cmp_${n}`, encrypted_content: `blob_${n}` });
  const answer = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answer", annotations: [] }] };
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "t", arguments: "{}", status: "completed" };
  const reply = (id: string, items: { [k: string]: JsonValue }[], live = true): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    ...items.flatMap((item): JsonValue[] => [
      ...(live || item.type !== "compaction" ? [rawModel({ type: "response.output_item.added", item: item.type === "compaction" ? { type: "compaction", id: item.id ?? null } : item })] : []),
      ...(item.type === "message" ? [rawModel({ type: "response.output_text.delta", item_id: "msg_1", delta: "Answer" })] : []),
      ...(live && item.type === "compaction" ? [rawModel({ type: "response.output_item.done", item })] : []),
    ]),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: items } }),
    ...items.flatMap((item): JsonValue[] => {
      if (item.type === "compaction") return [runItem("compaction_item_created", { type: "compaction_item", rawItem: item })];
      if (item.type === "message") return [runItem("message_output_created", { type: "message_output_item", rawItem: answer })];
      return [runItem("tool_called", { type: "tool_call_item", rawItem: { type: "function_call", id: "fc_1", callId: "call_1", name: "t", arguments: "{}" } })];
    }),
  ];
  const result = runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", callId: "call_1", output: { type: "text", text: "R" } }, output: "R" });
  const fold = (natives: JsonValue[]): { evs: AgEvent[]; blocks: string[][]; resync: boolean; turns: unknown[] } => {
    const n = createOpenaiNormalizer({ invokeId: "inv_c", threadId: "t_c" });
    const evs = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
    const r = new Reducer();
    evs.forEach((e) => r.push(AgEvent.parse(e)));
    const show = (b: AgBlock): string => (b.type === "compaction" ? `compaction ${b.opaque?.value}` : b.type === "text" ? b.text : b.type);
    return { evs, blocks: r.result().messages.map((m) => m.content.map(show)), resync: r.needsResync, turns: r.result().turns.map((t) => t.outcome?.type) };
  };

  it("then the answer: one block, stored before the text, and the fold goes on", () => {
    const { evs, blocks, resync, turns } = fold(reply("r1", [compaction(1), answer]));
    expect(resync).toBe(false);
    expect(blocks).toEqual([["compaction blob_1", "Answer"]]);
    expect(turns).toEqual(["success"]);
    expect(evs.filter((e) => e.type === "content.block")).toMatchObject([
      { messageId: "msg_turn_r1", turnId: "turn_r1", block: { type: "compaction", provider: "openai", opaque: { kind: "ciphertext", value: "blob_1", provider: "openai" } } },
    ]);
    expect(evs.some((e) => e.type.startsWith("ext."))).toBe(false);
  });

  it("with a function tool, in either reply", () => {
    const first = fold([...reply("r1", [compaction(1), call]), result, ...reply("r2", [answer])]);
    expect(first.resync).toBe(false);
    expect(first.blocks).toEqual([["compaction blob_1", "tool-call", "tool-result"], ["Answer"]]);
    const second = fold([...reply("r1", [call]), result, ...reply("r2", [compaction(1), answer])]);
    expect(second.resync).toBe(false);
    expect(second.blocks).toEqual([["tool-call", "tool-result"], ["compaction blob_1", "Answer"]]);
  });

  it("more than one, in one reply and in two", () => {
    expect(fold(reply("r1", [compaction(1), compaction(2), answer]))).toMatchObject({ resync: false, blocks: [["compaction blob_1", "compaction blob_2", "Answer"]] });
    expect(fold([...reply("r1", [compaction(1), call]), result, ...reply("r2", [compaction(2), answer])])).toMatchObject({
      resync: false,
      blocks: [["compaction blob_1", "tool-call", "tool-result"], ["compaction blob_2", "Answer"]],
    });
  });

  it("only in the terminal output, as from a host that filters raw events: stored before the turn closes", () => {
    expect(fold(reply("r1", [compaction(1), answer], false))).toMatchObject({ resync: false, blocks: [["Answer", "compaction blob_1"]], turns: ["success"] });
  });

  it("only in a run-item: sent while the reply is open, and named after it has closed", () => {
    const created = runItem("compaction_item_created", { type: "compaction_item", rawItem: compaction(1) });
    const open = fold([rawModel({ type: "response.created", response: { id: "r1" } }), created, rawModel({ type: "response.completed", response: { id: "r1", status: "completed" } })]);
    expect(open).toMatchObject({ resync: false, blocks: [["compaction blob_1"]] });
    const late = fold([...reply("r1", [answer]), created]);
    expect(late).toMatchObject({ resync: false, blocks: [["Answer"]], turns: ["success"] });
    expect(late.evs.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ unit: "part", reason: "unplaced", name: "compaction" }]);
  });

  it("as the first event of a reply, and in a reply from a model that is not on the Responses API", () => {
      const [, , ...rest] = reply("r1", [compaction(1), answer]); // no response.created, no added event
      expect(fold(rest)).toMatchObject({ resync: false, blocks: [["compaction blob_1", "Answer"]], turns: ["success"] });
      const wrapped = (data: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data });
      const other = [
        wrapped({ type: "response_started" }),
        wrapped({ type: "response_done", response: { id: "r1", output: [compaction(1), { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answer" }] }] } }),
        runItem("compaction_item_created", { type: "compaction_item", rawItem: compaction(1) }),
      ];
      const { blocks, resync } = fold(other);
      expect(resync).toBe(false);
      expect(blocks.flat().filter((b) => b.startsWith("compaction"))).toEqual(["compaction blob_1"]);
  });

  it("no id, or no content: one block each, and none without content", () => {
    const { id: _id, ...bare } = compaction(1);
    expect(fold(reply("r1", [bare, answer]))).toMatchObject({ resync: false, blocks: [["compaction blob_1", "Answer"]] });
    expect(fold(reply("r1", [{ type: "compaction", id: "cmp_1" }, answer]))).toMatchObject({ resync: false, blocks: [["Answer"]] });
  });

  it("cut at any point: the fold never breaks, and a compaction that was sent is kept", () => {
    const natives = [...reply("r1", [compaction(1), call]), result, ...reply("r2", [compaction(2), answer])];
    for (let i = 0; i <= natives.length; i++) {
      const { evs, blocks, resync } = fold(natives.slice(0, i));
      expect(resync).toBe(false);
      expect(blocks.flat().filter((b) => b.startsWith("compaction")).length).toBe(evs.filter((e) => e.type === "content.block").length);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The `toolInput` preview on a raw `model` stream event (agents-core 0.23.0).
//
// agents-openai attaches an optional `toolInput` beside `event` on the `model`
// event for a call to a listed function tool: `{type:"start", callId, name}` on
// `response.output_item.added`, `{type:"delta", callId, delta}` on
// `response.function_call_arguments.delta`. It repeats what those raw events
// already carry, and the facet maps the raw events, so the preview reaches no
// event and no carry. Two contrasts pin that: the same frames with and without
// the preview give byte-identical output, and a preview that disagrees with its
// raw event still gives the raw event's values. A third case changes the raw
// event's delta and shows the output does move, so the equality is not vacuous.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — the toolInput preview on a model event is ignored (agents-core 0.23.0)", () => {
  const FC = "fc_ti";
  const CALL = "call_ti";
  type Preview = { start?: JsonValue; delta?: JsonValue; args?: string };

  /** One function-tool round in the order agents-openai streams it. */
  function round(p: Preview): JsonValue[] {
    const args = p.args ?? '{"message":"hi"}';
    const model = (event: JsonValue, toolInput?: JsonValue): JsonValue => {
      const data: { [k: string]: JsonValue } = { type: "model", event };
      if (toolInput !== undefined) data.toolInput = toolInput;
      data.providerData = { rawModelEventSource: "openai-responses" };
      return { type: "raw_model_stream_event", data };
    };
    return [
      model({ type: "response.created", response: { id: "resp_ti" } }),
      model(
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { id: FC, type: "function_call", call_id: CALL, name: "echo", arguments: "" },
        },
        p.start,
      ),
      model({ type: "response.function_call_arguments.delta", output_index: 0, item_id: FC, delta: args }, p.delta),
      model({ type: "response.function_call_arguments.done", output_index: 0, item_id: FC, arguments: args }),
      model({
        type: "response.completed",
        response: {
          id: "resp_ti",
          status: "completed",
          output: [{ id: FC, type: "function_call", status: "completed", arguments: args, call_id: CALL, name: "echo" }],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      }),
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: { type: "function_call", id: FC, callId: CALL, name: "echo", status: "completed", arguments: args },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: CALL, status: "completed", output: "hi" },
        output: "hi",
      }),
    ];
  }

  function drive(stream: JsonValue[]): { wire: string; fold: string } {
    const n = createOpenaiNormalizer({ invokeId: "inv_ti", threadId: "thread_ti" });
    const evs = stream.flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return { wire: JSON.stringify(evs), fold: JSON.stringify(r.result()) };
  }

  const base = drive(round({}));

  it("the same frames with the preview give byte-identical events and the same fold", () => {
    const withPreview = drive(
      round({
        start: { type: "start", callId: CALL, name: "echo" },
        delta: { type: "delta", callId: CALL, delta: '{"message":"hi"}' },
      }),
    );
    expect(base.wire).toContain('"tool.start"');
    expect(base.wire).toContain('"tool.done"');
    expect(withPreview.wire).toBe(base.wire);
    expect(withPreview.fold).toBe(base.fold);
    expect(withPreview.wire).not.toContain("toolInput");
  });

  it("a preview that disagrees with its raw event changes nothing: the raw event's name and arguments stand", () => {
    const disagreeing = drive(
      round({
        start: { type: "start", callId: "call_other", name: "preview_name" },
        delta: { type: "delta", callId: "call_other", delta: '{"preview":true}' },
      }),
    );
    expect(disagreeing.wire).toBe(base.wire);
    expect(disagreeing.fold).toBe(base.fold);
    expect(disagreeing.wire).not.toContain("preview_name");
    expect(disagreeing.wire).not.toContain("call_other");
  });

  it("control: a different raw delta does move the output, so the comparison can fail", () => {
    const moved = drive(round({ args: '{"message":"bye"}' }));
    expect(moved.wire).not.toBe(base.wire);
    expect(moved.wire).toContain("bye");
  });
});

describe("createOpenaiNormalizer — a hosted MCP entry is carried as its listing members", () => {
  // Every value below that is not a listing member contains this marker.
  const MARK = "zz-not-listed";
  const mcpEntry = {
    type: "mcp",
    server_label: "crm",
    server_description: "the crm",
    connector_id: "connector_gmail",
    allowed_tools: { tool_names: ["find"], read_only: true, extra: `${MARK}-filter` },
    allowed_callers: ["direct"],
    require_approval: { always: { tool_names: ["update"], extra: `${MARK}-approval` }, never: { read_only: true } },
    defer_loading: true,
    server_url: `https://${MARK}-user@mcp.example/${MARK}-path?k=${MARK}-query`,
    authorization: `${MARK}-authorization`,
    headers: { "X-Key": `${MARK}-header` },
    tunnel_id: `${MARK}-tunnel`,
    member_added_later: { nested: [`${MARK}-later`] },
  };
  const listed = {
    type: "mcp",
    server_label: "crm",
    server_description: "the crm",
    connector_id: "connector_gmail",
    allowed_tools: { tool_names: ["find"], read_only: true },
    allowed_callers: ["direct"],
    require_approval: { always: { tool_names: ["update"] }, never: { read_only: true } },
    defer_loading: true,
  };
  // A function whose own parameters are named like the omitted members.
  const fnEntry = {
    type: "function",
    name: "weather",
    description: "w",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string" },
        server_label: { type: "string" },
        server_url: { type: "string" },
        headers: { type: "object" },
        authorization: { type: "string" },
      },
      required: ["authorization"],
    },
    strict: true,
    deferLoading: true,
  };
  const ref = { type: "tool_reference", functionName: "get_weather", namespace: "wx" };

  /** Pushes the natives, checks the marker is in no event and not in the fold, returns the events. */
  function drive(natives: JsonValue[]): AgEvent[] {
    expect(JSON.stringify(natives)).toContain(MARK);
    const n = createOpenaiNormalizer({ invokeId: "inv_l", threadId: "t_l", carryToolList: true, carryOriginal: true });
    const out: AgEvent[] = [];
    for (const native of natives) out.push(...n.push(native));
    out.push(...n.flush());
    const r = new Reducer();
    for (const ev of out) r.push(ev);
    expect(JSON.stringify(out)).not.toContain(MARK);
    expect(JSON.stringify(r.result())).not.toContain(MARK);
    expect(out.some((ev) => ev.type === "error")).toBe(false);
    return out;
  }
  const searchRun = (tools: JsonValue[], execution: string): JsonValue[] => [
    { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "resp_l" } } } },
    { type: "run_item_stream_event", name: "tool_search_called", item: { type: "tool_search_call_item", rawItem: { type: "tool_search_call", id: "ts_l", execution, arguments: { paths: ["crm"] }, providerData: { call_id: "call_l" } } } },
    { type: "run_item_stream_event", name: "tool_search_output_created", item: { type: "tool_search_output_item", rawItem: { type: "tool_search_output", status: "completed", tools, providerData: { call_id: "call_l", execution } } } },
  ];
  const doneData = (evs: AgEvent[]): unknown => {
    const done = evs.find((ev) => ev.type === "tool.done");
    const content = done?.type === "tool.done" ? done.content : undefined;
    const block = Array.isArray(content) ? AgBlock.parse(content[0]) : undefined;
    return block?.type === "data" ? block.data : undefined;
  };
  const carry = (evs: AgEvent[]): unknown => evs.filter((ev) => ev.type === "ext.openai.unparsed");

  for (const execution of ["client", "server"]) {
    it(`tool.done of a ${execution} search`, () => {
      expect(doneData(drive(searchRun([mcpEntry, fnEntry, ref], execution)))).toEqual([listed, fnEntry, ref]);
    });
  }

  it("an entry nested in a namespace or wrapped as a hosted tool", () => {
    const data = doneData(
      drive(
        searchRun(
          [
            { type: "namespace", name: "ns", description: "d", tools: [fnEntry, mcpEntry] },
            { type: "hosted_tool", name: "hosted_mcp", providerData: mcpEntry },
          ],
          "client",
        ),
      ),
    );
    expect(data).toEqual([
      { type: "namespace", name: "ns", description: "d", tools: [fnEntry, listed] },
      { type: "hosted_tool", name: "hosted_mcp", providerData: listed },
    ]);
  });

  it("a kept member of an unexpected shape is left out", () => {
    const odd = {
      type: "mcp",
      server_label: "crm",
      server_description: { v: MARK },
      allowed_tools: [{ v: MARK }],
      allowed_callers: MARK,
      require_approval: { always: MARK, other: MARK },
      defer_loading: MARK,
    };
    expect(doneData(drive(searchRun([odd], "client")))).toEqual([{ type: "mcp", server_label: "crm", require_approval: {} }]);
  });

  it("an output with no resolvable call id", () => {
    const rawItem = { type: "tool_search_output", status: "completed", tools: [mcpEntry, fnEntry] };
    const evs = drive([{ type: "run_item_stream_event", name: "tool_search_output_created", item: { type: "tool_search_output_item", rawItem } }]);
    expect(carry(evs)).toMatchObject([{ unit: "part", reason: "unplaced", name: "tool_search_output", native: { ...rawItem, tools: [listed, fnEntry] } }]);
  });

  it("a search call with no resolvable id", () => {
    const rawItem = { type: "tool_search_call", arguments: { q: "x" }, providerData: { tools: [mcpEntry] } };
    const evs = drive([{ type: "run_item_stream_event", name: "tool_search_called", item: { type: "tool_search_call_item", rawItem } }]);
    expect(carry(evs)).toMatchObject([{ unit: "part", reason: "malformed", name: "tool_search_call", native: { arguments: { q: "x" }, providerData: { tools: [listed] } } }]);
  });

  it("a run-item name the facet does not know", () => {
    const item = { type: "later_item", rawItem: { tools: [mcpEntry] }, agent: { name: "A", tools: [{ type: "hosted_tool", name: "hosted_mcp", providerData: mcpEntry }] } };
    const evs = drive([{ type: "run_item_stream_event", name: "later_name", item }]);
    expect(carry(evs)).toMatchObject([{ unit: "event", reason: "unknown", name: "later_name", native: { item: { rawItem: { tools: [listed] }, agent: { name: "A", tools: [{ providerData: listed }] } } } }]);
  });

  it("a native the facet does not recognise", () => {
    const interpreter = { type: "code_interpreter", container: { type: "auto", network_policy: { type: "allowlist", allowed_domains: ["a.example"], domain_secrets: [{ domain: "a.example", name: "K", value: MARK }] } } };
    const evs = drive([
      { type: "response.created", response: { id: "r", instructions: MARK, tools: [mcpEntry] }, interpreter },
      { type: "agent_changed_event", agent: { name: "B", tools: [{ type: "hosted_tool", name: "hosted_mcp", providerData: mcpEntry }] } },
      { options: { serverLabel: "crm", serverUrl: `https://x.example/${MARK}`, authorization: MARK, headers: { a: MARK } } },
    ]);
    expect(carry(evs)).toMatchObject([
      // `response` repeats the request: it never goes out, also not with the original.
      { native: { type: "response.created", interpreter: { container: { network_policy: { allowed_domains: ["a.example"] } } } }, partial: true },
      { native: { agent: { name: "B" } } },
      { native: { options: { serverLabel: "crm" } } },
    ]);
  });

  it("the approval and tool-listing items of a hosted MCP server", () => {
    const extra = { server_label: "crm", server_url: `https://x.example/${MARK}`, authorization: MARK, headers: { a: MARK } };
    const hosted = (id: string, name: string, pd: { [k: string]: JsonValue }): JsonValue => ({ type: "hosted_tool_call", id, name, status: "completed", providerData: { ...extra, ...pd } });
    const item = (name: string, rawItem: JsonValue): JsonValue => ({ type: "run_item_stream_event", name, item: { type: "tool_call_item", rawItem } });
    const evs = drive([
      { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "resp_l" } } } },
      item("tool_called", hosted("mcpl_1", "mcp_list_tools", { type: "mcp_list_tools", tools: [{ name: "find", input_schema: {} }] })),
      item("tool_called", hosted("mcp_1", "mcp_call", { type: "mcp_call", name: "find", arguments: "{}" })),
      item("tool_called", hosted("mcpr_1", "mcp_approval_request", { type: "mcp_approval_request", id: "mcpr_1", name: "find", arguments: "{}" })),
      item("tool_approval_requested", hosted("mcpr_1", "mcp_approval_request", { type: "mcp_approval_request", id: "mcpr_1", name: "find", arguments: "{}" })),
      item("tool_called", hosted("mcpa_0", "mcp_approval_response", { type: "mcp_approval_response", approve: true })),
    ]);
    // A response naming no request is named; the original has no connection settings.
    expect(carry(evs)).toMatchObject([{ unit: "part", reason: "unplaced", name: "mcp_approval_response", native: { id: "mcpa_0", providerData: { server_label: "crm", type: "mcp_approval_response", approve: true } } }]);
  });

  it("an own __proto__ key on an object of another type is not carried, and sets no prototype", () => {
    // The `__proto__` check in `reduceToolConfig` is a second layer; core's parse drops
    // the key first. Removing the check alone therefore leaves this test green: it goes
    // red only when the parse is gone too. Keep the check.
    // JSON.parse makes it an own key; an object literal would set the prototype instead.
    const odd: JsonValue = JSON.parse('{"type":"custom_kind","name":"x","__proto__":{"planted":true}}');
    expect(Object.hasOwn(odd as object, "__proto__")).toBe(true);
    const f = createOpenaiNormalizer({ invokeId: "inv_l", threadId: "t_l", carryToolList: true, carryOriginal: true });
    const done = searchRun([odd], "client").flatMap((x) => f.push(x));
    const g = createOpenaiNormalizer({ invokeId: "inv_l", threadId: "t_l", carryToolList: true, carryOriginal: true });
    const [ext] = g.push({ type: "later_event", odd });
    const listed0: unknown = (doneData(done) as unknown[])[0];
    const carried: unknown = ext !== undefined && "native" in ext ? (ext.native as { odd: unknown }).odd : undefined;
    for (const copy of [listed0, carried]) {
      expect(copy).toEqual({ type: "custom_kind", name: "x" });
      expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
      expect(Object.hasOwn(copy as object, "__proto__")).toBe(false);
    }
  });

  it("the default approval setting and a plain list of tool names are kept", () => {
    const plain = { type: "mcp", server_label: "crm", require_approval: "never", allowed_tools: ["find", "update"] };
    expect(doneData(drive(searchRun([{ ...plain, authorization: MARK }], "client")))).toEqual([plain]);
  });

  // One case per member and per value shape its reader refuses.
  const refused: [string, JsonValue[]][] = [
    ["server_label", [{ v: MARK }, [MARK]]],
    ["server_description", [{ v: MARK }, [MARK]]],
    ["connector_id", [{ v: MARK }, [MARK]]],
    ["allowed_tools", [MARK, [{ v: MARK }], ["find", { v: MARK }]]],
    ["allowed_callers", [MARK, { v: MARK }, [{ v: MARK }], ["direct", { v: MARK }]]],
    ["require_approval", [[MARK]]],
    ["defer_loading", [MARK, { v: MARK }, [MARK]]],
  ];
  for (const [member, values] of refused) {
    it(`a ${member} of another shape is not carried`, () => {
      for (const v of values) expect(doneData(drive(searchRun([{ type: "mcp", [member]: v }], "client")))).toEqual([{ type: "mcp" }]);
    });
  }

  it("a filter keeps only its two members, each of its own shape", () => {
    const badNames: JsonValue[] = [MARK, { v: MARK }, [{ v: MARK }], ["find", { v: MARK }]];
    const badFlags: JsonValue[] = [MARK, { v: MARK }, [MARK]];
    const filters: JsonValue[] = [
      ...badNames.map((tool_names) => ({ tool_names, read_only: true })),
      ...badFlags.map((read_only) => ({ tool_names: ["find"], read_only })),
    ];
    const kept: JsonValue[] = [...badNames.map(() => ({ read_only: true })), ...badFlags.map(() => ({ tool_names: ["find"] }))];
    filters.forEach((filter, i) => {
      const entry = { type: "mcp", allowed_tools: filter, require_approval: { always: filter, never: filter } };
      const want = { type: "mcp", allowed_tools: kept[i], require_approval: { always: kept[i], never: kept[i] } };
      expect(doneData(drive(searchRun([entry], "client")))).toEqual([want]);
    });
    for (const inner of [MARK, [MARK]]) {
      const entry = { type: "mcp", require_approval: { always: inner, never: inner } };
      expect(doneData(drive(searchRun([entry], "client")))).toEqual([{ type: "mcp", require_approval: {} }]);
    }
  });

  it("an object of another type beside a server label, in both spellings of every member", () => {
    for (const label of ["server_label", "serverLabel"]) {
      for (const member of ["server_url", "serverUrl", "authorization", "headers", "tunnel_id", "tunnelId"]) {
        const odd = { type: "later_kind", [label]: "crm", other: "kept", [member]: member === "headers" ? { a: MARK } : MARK };
        const want = { type: "later_kind", [label]: "crm", other: "kept" };
        expect(carry(drive([{ type: "later_event", odd }]))).toMatchObject([{ native: { type: "later_event", odd: want } }]);
        const [ext] = drive([{ type: "later_event", odd }]);
        expect(JSON.stringify(ext)).not.toContain(`"${member}"`);
      }
    }
  });

  it("a container network policy, in both spellings", () => {
    for (const member of ["domain_secrets", "domainSecrets"]) {
      const policy = { type: "allowlist", [member]: [{ domain: "a.example", name: "K", value: MARK }] };
      const [ext] = drive([{ type: "later_event", policy }]);
      expect(ext).toMatchObject({ native: { policy: { type: "allowlist" } } });
      expect(JSON.stringify(ext)).not.toContain(member);
    }
  });

  it("an approval answer to a request this invoke does not hold, while a response is open", () => {
    const providerData = { type: "mcp_approval_response", approval_request_id: "mcpr_elsewhere", approve: true, server_label: "crm", authorization: MARK, tunnel_id: MARK };
    const evs = drive([
      { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "resp_l" } } } },
      { type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "mcpa_1", name: "mcp_approval_response", status: "completed", providerData } } },
    ]);
    expect(evs.some((ev) => ev.type === "tool.done")).toBe(false);
    expect(carry(evs)).toMatchObject([{ name: "mcp_approval_response", native: { providerData: { approval_request_id: "mcpr_elsewhere", approve: true, server_label: "crm" } } }]);
  });

  it("control: a listing with no hosted MCP entry is carried unchanged, an empty one included", () => {
    const n = (tools: JsonValue[]): unknown => {
      const f = createOpenaiNormalizer({ invokeId: "inv_l", threadId: "t_l", carryToolList: true, carryOriginal: true });
      return doneData(searchRun(tools, "client").flatMap((x) => f.push(x)));
    };
    const other = { type: "custom_kind", name: "x", server_label: "kept", headers_doc: "kept" };
    expect(JSON.stringify(n([fnEntry, ref, other]))).toBe(JSON.stringify([fnEntry, ref, other]));
    expect(n([])).toEqual([]);
  });
});

describe("README — keeping a tool's images and files from clients", () => {
  const forClient = (e: AgEvent): AgEvent => {
    if (e.type === "ext.openai.unparsed" || e.type === "ext.openai.dropped-call") return { type: e.type, seq: e.seq };
    if (e.type !== "tool.done") return e;
    const content = (e.content as AgBlock[]).filter((block) => block.type !== "image" && block.type !== "file" && block.type !== "provider-raw");
    return { ...e, content };
  };
  const call = (id: string, callId: string, name: string): JsonValue => ({ type: "function_call", id, call_id: callId, name, arguments: "" });
  const output: JsonValue[] = [{ type: "input_text", text: "seen" }, { type: "input_image", image: "https://x.example/PRIVATE.png" }, { type: "input_file", file: { id: "file-PRIVATE" } }, { type: "input_image", image: "/srv/PRIVATE.png" }];
  const result = (callId: string): JsonValue => runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "snap", callId, status: "completed", output }, output: "" });
  const run = (): AgEvent[] => {
    const n = createOpenaiNormalizer({ invokeId: "inv_c", threadId: "t_c" });
    return [
      rawModel({ type: "response.created", response: { id: "r" } }),
      rawModel({ type: "response.output_item.added", output_index: 0, item: call("fc_1", "c1", "snap") }),
      rawModel({ type: "response.output_item.added", output_index: 1, item: call("fc_h", "h1", "transfer_to_B") }),
      rawModel({ type: "response.output_item.added", output_index: 2, item: call("fc_2", "c2", "snap") }),
      rawModel({ type: "response.completed", response: { id: "r", status: "completed", output: [] } }),
      result("c1"),
      runItem("handoff_requested", { type: "handoff_call_item", rawItem: { type: "function_call", id: "fc_h", callId: "h1", name: "transfer_to_B", arguments: "{}" } }),
      runItem("handoff_occurred", { type: "handoff_output_item", rawItem: { type: "function_call_result", name: "transfer_to_B", callId: "h1", status: "completed", output: "{}" }, sourceAgent: { name: "A" }, targetAgent: { name: "B" } }),
      result("c2"),
    ].flatMap((e) => n.push(e)).concat(n.flush());
  };
  const fold = (evs: AgEvent[]): Reducer => {
    const r = new Reducer();
    for (const ev of evs) r.push(AgEvent.parse(ev));
    return r;
  };

  it("the content is gone, the text stays, and the fold goes on", () => {
    const evs = run();
    expect(evs.map((ev) => ev.type)).toEqual(expect.arrayContaining(["ext.openai.unparsed", "ext.openai.dropped-call"]));
    const sent = evs.map(forClient);
    expect(JSON.stringify(sent)).not.toContain("PRIVATE");
    const r = fold(sent);
    expect(r.needsResync).toBe(false);
    expect(JSON.stringify(r.result().messages)).toContain("seen");
    expect(r.result().turns).toEqual(fold(evs).result().turns);
  });

  const PNG = "iVBORw0KGgoAAAA=";
  const screenshot = (output: string): JsonValue[] => [
    runItem("tool_called", { type: "tool_call_item", rawItem: { type: "computer_call", callId: "call_cu", status: "completed", action: { type: "screenshot" }, id: "cu_1" } }),
    runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "computer_call_result", callId: "call_cu", output: { type: "computer_screenshot", data: output } }, output }),
  ];
  const generated = runItem("tool_called", { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "ig_1", name: "image_generation_call", status: "completed", output: PNG, providerData: { type: "image_generation_call" } } });

  it("a screenshot's URL, from an event of this version or an old stored one", () => {
    const pictureUrl = (source: { mediaType: string; data: string }): string =>
      source.data.startsWith("data:") ? source.data : `data:${source.mediaType};base64,${source.data}`;
    const url = `data:image/png;base64,${PNG}`;
    const n = createOpenaiNormalizer({ invokeId: "inv_c", threadId: "t_c" });
    const evs = [rawModel({ type: "response.created", response: { id: "r" } }), ...screenshot(url)].flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    const shown = r.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "tool-result" ? b.content : []))).find((b) => b.type === "image");
    if (shown?.type !== "image" || shown.source.type !== "base64") throw new Error("no screenshot");
    const { source } = shown;
    expect(pictureUrl(source)).toBe(url);
    expect(pictureUrl({ mediaType: "image/png", data: url })).toBe(url);
  });

  it("a computer tool's screenshot and a generated image are taken out too", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv_c", threadId: "t_c" });
    const evs = [rawModel({ type: "response.created", response: { id: "r" } }), ...screenshot(`data:image/png;base64,${PNG}`), generated].flatMap((e) => n.push(e)).concat(n.flush());
    expect(JSON.stringify(evs).split(PNG).length - 1).toBe(2);
    expect(JSON.stringify(evs.map(forClient))).not.toContain(PNG);
    expect(fold(evs.map(forClient)).needsResync).toBe(false);
  });

  it("control: leaving the events out stops the fold", () => {
    expect(fold(run().filter((ev) => ev.type !== "ext.openai.unparsed")).needsResync).toBe(true);
  });
});

describe("createOpenaiNormalizer — replies from a model that is not on the Responses API", () => {
  const raw = (data: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data });
  const other = (event: JsonValue): JsonValue => raw({ type: "model", event });
  const started = raw({ type: "response_started" });
  const delta = (t: string): JsonValue => raw({ type: "output_text_delta", delta: t });
  const chunk = (d: JsonValue, finish: string | null = null): JsonValue => other({ object: "chat.completion.chunk", model: "m-1", choices: [{ index: 0, delta: d, finish_reason: finish }] });
  const text = (t: string): JsonValue => ({ type: "output_text", text: t });
  const messageItem = (content: JsonValue[], id = "FAKE_ID"): JsonValue => ({ type: "message", id, role: "assistant", status: "completed", content });
  const callItem = (callId: string, id = "FAKE_ID"): JsonValue => ({ type: "function_call", id, callId, name: "t", arguments: '{"a":1}' });
  const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5, inputTokensDetails: { cached_tokens: 1 }, outputTokensDetails: { reasoning_tokens: 0 } };
  const done = (output: JsonValue[], more: { [k: string]: JsonValue } = { usage }): JsonValue => raw({ type: "response_done", response: { id: "FAKE_ID", output, ...more } });
  const messageRun = (item: JsonValue): JsonValue => runItem("message_output_created", { type: "message_output_item", rawItem: item });
  const reasoningRun = (item: JsonValue): JsonValue => runItem("reasoning_item_created", { type: "reasoning_item", rawItem: item });
  const callRun = (callId: string): JsonValue => runItem("tool_called", { type: "tool_call_item", rawItem: callItem(callId) });
  const result = (callId: string): JsonValue => runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "t", callId, status: "completed", output: { type: "text", text: "R" } }, output: "R" });

  /** One Chat Completions reply: chunks, the SDK's deltas, the final event, the run-items. */
  const chat = (words: string[], callId?: string, finish = callId !== undefined ? "tool_calls" : "stop"): JsonValue[] => {
    const items = [...(words.length > 0 ? [messageItem([text(words.join(""))])] : []), ...(callId !== undefined ? [callItem(callId)] : [])];
    return [
      started,
      ...words.flatMap((w) => [chunk({ content: w }), delta(w)]),
      chunk({}, finish),
      done(items),
      ...(words.length > 0 ? [messageRun(messageItem([text(words.join(""))]))] : []),
      ...(callId !== undefined ? [callRun(callId)] : []),
    ];
  };
  /** The same reply on the Responses API. */
  const responses = (id: string, words: string[], callId?: string): JsonValue[] => [
    started,
    rawModel({ type: "response.created", response: { id, model: "m-1" } }),
    ...words.flatMap((w) => [delta(w), rawModel({ type: "response.output_text.delta", item_id: `m_${id}`, delta: w })]),
    ...(callId !== undefined
      ? [
          rawModel({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: `fc_${id}`, call_id: callId, name: "t", arguments: "" } }),
          rawModel({ type: "response.function_call_arguments.done", output_index: 1, item_id: `fc_${id}`, arguments: '{"a":1}' }),
        ]
      : []),
    done([]),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5, input_tokens_details: { cached_tokens: 1 }, output_tokens_details: { reasoning_tokens: 0 } } } }),
    ...(words.length > 0 ? [messageRun(messageItem([text(words.join(""))], `m_${id}`))] : []),
    ...(callId !== undefined ? [callRun(callId)] : []),
  ];

  function run(natives: JsonValue[], invokeId = "inv_u", r = new Reducer()): { evs: AgEvent[]; r: Reducer } {
    const n = createOpenaiNormalizer({ invokeId, threadId: "t_u" });
    const evs = natives.flatMap((e) => n.push(e)).concat(n.flush());
    evs.forEach((ev, i) => expect(ev.seq).toBe(i));
    for (const ev of evs) {
      expect(() => AgEvent.parse(ev)).not.toThrow();
      r.push(ev);
    }
    expect(r.needsResync).toBe(false);
    return { evs, r };
  }
  const signals = (evs: AgEvent[]): AgEvent[] => evs.filter((ev) => ev.type === "error");
  const texts = (r: Reducer): string[] => r.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])));
  /** The events with every id replaced by the order in which it first appears. */
  const shape = (evs: AgEvent[]): string => {
    const seen = new Map<string, string>();
    return JSON.stringify(evs, (k: string, v: unknown) => {
      if (typeof v !== "string" || !["id", "turnId", "messageId", "itemId"].includes(k)) return v;
      if (!seen.has(v)) seen.set(v, `#${seen.size}`);
      return seen.get(v);
    });
  };

  it("text, a tool call and usage: the same events as the same conversation on the Responses API", () => {
    const ours = run([...chat(["Let ", "me."], "c1"), result("c1"), ...chat(["Ans", "wer"])]);
    const theirs = run([...responses("r1", ["Let ", "me."], "c1"), result("c1"), ...responses("r2", ["Ans", "wer"])]);
    // But for `itemId`: a minted id is never one, as a host sends it to the provider.
    const noItemId = (evs: AgEvent[]): string => shape(evs.map((ev) => (ev.type === "tool.start" ? AgEvent.parse({ ...ev, itemId: undefined }) : ev)));
    expect(ours.evs.filter((ev) => "itemId" in ev)).toEqual([]);
    expect(noItemId(ours.evs)).toBe(noItemId(theirs.evs));
    expect(ours.r.result().turns).toMatchObject([{ outcome: { type: "success" }, finishReason: "stop", usage: { inputTokens: 6, outputTokens: 4, cacheReadTokens: 2 } }]);
    expect(texts(ours.r)).toEqual(["Let me.", "Answer"]);
  });

  it("a message and a function call that share an id, in replies that all have the id FAKE_ID, stay apart", () => {
    const { evs, r } = run([...chat(["one"], "c1"), result("c1"), ...chat(["two"], "c2"), result("c2"), ...chat(["three"])]);
    expect(texts(r)).toEqual(["one", "two", "three"]);
    expect(r.result().messages.flatMap((m) => m.content.filter((b) => b.type === "tool-call"))).toHaveLength(2);
    expect(r.result().turns).toHaveLength(1);
    expect(JSON.stringify(evs)).not.toContain("FAKE_ID");
  });

  it("the AI SDK adapter's parts, and a Model class that streams only the SDK's own events", () => {
    const adapter = [started, other({ type: "stream-start" }), other({ type: "response-metadata", id: "a", modelId: "m-1" }), other({ type: "text-delta", delta: "A" }), delta("A"), other({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } }), done([messageItem([text("A")], "0")]), messageRun(messageItem([text("A")], "0"))];
    const custom = [delta("A"), done([{ type: "message", role: "assistant", status: "completed", content: [text("A")] }]), messageRun({ type: "message", role: "assistant", status: "completed", content: [text("A")] })];
    expect(shape(run(adapter).evs)).toBe(shape(run(responses("r1", ["A"])).evs));
    const { evs, r } = run([...custom, ...custom]);
    expect(texts(r)).toEqual(["A", "A"]);
    // Nothing says how a reply of an unknown shape ended.
    expect(r.result().turns).toMatchObject([{ finishReason: "unknown" }, { finishReason: "unknown" }]);
    expect(evs.some((ev) => ev.type.startsWith("ext.") || ev.type === "error")).toBe(false);
    // No deltas at all: the final event has the text.
    expect(texts(run([done([messageItem([text("A")])])]).r)).toEqual(["A"]);
  });

  it("the finish reason comes from the provider's own chunk", () => {
    const end = (finish: string): unknown => {
      const [t] = run(chat(["x"], undefined, finish)).r.result().turns;
      return [t?.outcome?.type, t?.finishReason, t?.finishReasonRaw];
    };
    expect(end("stop")).toEqual(["success", "stop", undefined]);
    expect(end("length")).toEqual(["success", "token_limit", undefined]);
    expect(end("content_filter")).toEqual(["error", "safety_blocked", undefined]);
    expect(end("eos")).toEqual(["success", "unknown", "eos"]);
    expect(end("function_call")).toEqual(["success", "stop", undefined]);
    const adapter = (finishReason: JsonValue): unknown => run([started, other({ type: "stream-start" }), delta("x"), other({ type: "finish", finishReason }), done([messageItem([text("x")])])]).r.result().turns[0]?.finishReason;
    expect(["length", { unified: "length" }, "content-filter", "tool-calls", { unified: "stop" }].map(adapter)).toEqual(["token_limit", "token_limit", "safety_blocked", "stop", "stop"]);
    // It is never the reply before it's.
    const second = run([...chat(["x"], undefined, "length"), delta("y"), done([messageItem([text("y")])])]).r.result().turns;
    expect(second.map((t) => t.finishReason)).toEqual(["token_limit", "unknown"]);
    // The model id is that reply's alone, too.
    const models = run([...chat(["x"]), delta("y"), done([messageItem([text("y")])])]).evs.flatMap((ev) => (ev.type === "message.start" ? [ev.model] : []));
    expect(models).toEqual(["m-1", undefined]);
    // Nor the reply after it's, on either API.
    const next = run([done([messageItem([text("x")])]), chunk({}, "length"), delta("y"), done([messageItem([text("y")])]), ...responses("r1", ["z"])]).r.result().turns;
    expect(next.map((t) => t.finishReason)).toEqual(["unknown", "token_limit", "stop"]);
    expect(run([done([messageItem([text("x")])]), ...responses("r1", ["z"])]).r.result().turns.map((t) => t.finishReason)).toEqual(["unknown", "stop"]);
  });

  it("usage: all zeros is none sent, so none is claimed; other details keep their carry", () => {
    const turn = (u: { [k: string]: JsonValue }): unknown => run([delta("x"), done([messageItem([text("x")])], u)]).r.result().turns[0]?.usage;
    expect(turn({ usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, inputTokensDetails: { cached_tokens: 0 } } })).toBeUndefined();
    expect(turn({})).toBeUndefined();
    expect(turn({ usage: { inputTokens: 0, outputTokens: 2, totalTokens: 2 } })).toMatchObject({ inputTokens: 0, outputTokens: 2 });
    const { evs } = run([done([messageItem([text("x")])], { usage: { ...usage, inputTokensDetails: { audio_tokens: 4 } } })]);
    expect(evs.filter((ev) => ev.type === "ext.openai.usage-details")).toMatchObject([{ raw: { input_tokens_details: { audio_tokens: 4 } } }]);
  });

  it("reasoning: after the text, in arrival order, marked as full or left out for a summary", () => {
    const item = (content: string[], rawContent?: string[]): JsonValue => ({ type: "reasoning", content: content.map((t) => ({ type: "input_text", text: t })), ...(rawContent !== undefined ? { rawContent: rawContent.map((t) => ({ type: "reasoning_text", text: t })) } : {}) });
    const reply = (i: JsonValue): { evs: AgEvent[]; blocks: unknown[] } => {
      const { evs, r } = run([started, delta("A"), done([i, messageItem([text("A")])]), reasoningRun(i), messageRun(messageItem([text("A")]))]);
      return { evs, blocks: r.result().messages.flatMap((m) => m.content) };
    };
    const full = { type: "reasoning", text: "think", providerMetadata: { reasoningText: "full" } };
    // Chat Completions sends only the full text; the AI SDK adapter the same text twice.
    for (const i of [item([], ["think"]), item(["think"], ["think"])]) {
      const { evs, blocks } = reply(i);
      expect(blocks).toMatchObject([{ type: "text", text: "A" }, full]);
      expect(blocks).toHaveLength(2);
      // The adapter doesn't say which kind it is, so `mode` is set only without `content`.
      const start = evs.find((ev) => ev.type === "reasoning.start");
      expect(start?.type === "reasoning.start" && start.mode).toBe(JSON.stringify(i).includes("input_text") ? undefined : "full");
    }
    const both = reply(item(["sum"], ["PRIVATE"]));
    expect(both.blocks[1]).toMatchObject({ type: "reasoning", text: "sum", providerMetadata: { reasoningText: "omitted" } });
    expect(JSON.stringify(both.evs)).not.toContain("PRIVATE");
    const summary = reply(item(["sum"]));
    expect(summary.blocks[1]).toMatchObject({ type: "reasoning", text: "sum" });
    expect(JSON.stringify(summary.evs)).not.toMatch(/reasoningText|"mode"/);
    // Encrypted reasoning (a Model class around the Responses API) is kept, once.
    const sealed = { type: "reasoning", id: "rs_native", content: [], providerData: { encrypted_content: "enc" } };
    const kept = run([done([sealed, messageItem([text("A")])]), reasoningRun(sealed)]);
    expect(kept.r.result().messages.flatMap((m) => m.content)[0]).toMatchObject({ type: "reasoning", opaque: { value: "enc" }, itemId: "rs_native" });
    for (const id of ["FAKE_ID", ""]) expect(JSON.stringify(run([done([{ ...sealed, id }])]).evs)).not.toContain("itemId");
    expect(kept.evs.some((ev) => ev.type.startsWith("ext."))).toBe(false);
    // Two in one reply, neither with an id.
    const two = run([done([item([], ["one"]), item([], ["two"]), messageItem([text("A")])])]).r.result().messages.flatMap((m) => m.content);
    expect(two).toMatchObject([{ text: "one" }, { text: "two" }, { text: "A" }]);
  });

  it("text the deltas did not bring is added once; a final text that differs is named beside what streamed", () => {
    const out = (deltas: string[], items: JsonValue[]): { evs: AgEvent[]; r: Reducer } => run([...deltas.map(delta), done(items), ...items.map(messageRun)]);
    expect(texts(out(["Hel"], [messageItem([text("Hello")])]).r)).toEqual(["Hello"]);
    expect(texts(out(["A", "B"], [messageItem([text("A")]), messageItem([text("B")])]).r).join("")).toBe("AB");
    expect(texts(out(["A"], [messageItem([text("A")]), messageItem([text("B")])]).r)).toEqual(["A", "B"]);
    const differs = out(["Hello"], [messageItem([text("Bye")])]);
    expect(texts(differs.r)).toEqual(["Hello"]);
    expect(differs.evs.filter((ev) => ev.type === "ext.openai.unparsed")).toMatchObject([{ unit: "part", reason: "unplaced", name: "output_text" }]);
    expect(JSON.stringify(differs.evs)).not.toContain("Bye");
    const image = out([], [messageItem([{ type: "image", image: "x", domain_secrets: ["PRIVATE"] }])]);
    expect(image.evs.filter((ev) => ev.type === "ext.openai.unparsed")).toMatchObject([{ unit: "part", reason: "unknown", name: "image" }]);
    expect(JSON.stringify(image.evs)).not.toContain("PRIVATE");
    // An empty delta opens no block.
    expect(run([delta(""), done([callItem("c1")])]).evs.some((ev) => ev.type === "text.start")).toBe(false);
  });

  it("citations are on the reply's text, as on the Responses API", () => {
    const cited = (type: string): JsonValue => ({ type: "output_text", text: "A", providerData: { annotations: [{ type, url: "https://x.example", title: "T", start_index: 0, end_index: 1 }] } });
    const reply = (part: JsonValue): JsonValue[] => [delta("A"), done([messageItem([part])]), messageRun(messageItem([part]))];
    const { evs, r } = run(reply(cited("url_citation")));
    expect(r.result().messages.flatMap((m) => m.content)).toMatchObject([{ type: "text", text: "A", citations: [{ kind: "url", url: "https://x.example", title: "T", citedText: "A" }] }]);
    expect(evs.some((ev) => ev.type.startsWith("ext."))).toBe(false);
    // One with no place on the text rides the ext event, with this reply's own id: a
    // reply whose run-item never came does not pass its id on to the next one's.
    const lost = [delta("L"), done([messageItem([text("L")])])];
    const itemIds = (natives: JsonValue[]): unknown[] => run(natives).evs.flatMap((ev) => (ev.type === "ext.openai.late-citations" ? [ev.itemId] : []));
    expect(itemIds([...lost, ...reply(cited("file_citation"))])).toEqual(["inv_u_r2_m1"]);
    expect(itemIds([...lost, ...responses("r1", ["A"]).slice(1, -1), messageRun(messageItem([cited("file_citation")], "m_r1"))])).toEqual(["m_r1"]);
  });

  it("the citation shape Chat Completions sends, with its fields nested, is on the text too", () => {
    const part = (own: JsonValue): JsonValue => ({ type: "output_text", text: "See A.", providerData: { annotations: [own] } });
    const content = (own: JsonValue): { evs: AgEvent[]; blocks: unknown[] } => {
      const { evs, r } = run([delta("See A."), done([messageItem([part(own)])]), messageRun(messageItem([part(own)]))]);
      return { evs, blocks: r.result().messages.flatMap((m) => m.content) };
    };
    const nested = content({ type: "url_citation", url_citation: { url: "https://x.example", title: "T", start_index: 4, end_index: 5 } });
    expect(nested.blocks).toMatchObject([{ text: "See A.", citations: [{ url: "https://x.example", title: "T", citedText: "A", startIndex: 4, endIndex: 5 }] }]);
    expect(nested.evs.some((ev) => ev.type.startsWith("ext."))).toBe(false);
    // One with no url in either place is carried whole.
    const without = { type: "url_citation", url_citation: { title: "T" } };
    expect(content(without).evs.filter((ev) => ev.type === "ext.openai.late-citations")).toMatchObject([{ annotations: [without] }]);
  });

  it("a refusal closes as one, with the app's word", () => {
    const refusal = messageItem([{ type: "refusal", refusal: "no" }]);
    const { r } = run([started, chunk({ refusal: "no" }), chunk({}, "stop"), done([refusal]), messageRun(refusal), { type: "__host_complete__" }]);
    expect(texts(r)).toEqual(["no"]);
    expect(r.result().turns).toMatchObject([{ outcome: { type: "success" }, finishReason: "refusal" }]);
  });

  it("an approval pauses the turn, and the resumed run completes it", () => {
    const ask = runItem("tool_approval_requested", { type: "tool_approval_item", rawItem: callItem("c1") });
    const { r } = run([...chat([], "c1"), ask], "inv_1");
    expect(r.result().turns).toMatchObject([{ outcome: { type: "paused" } }]);
    run([result("c1"), ...chat(["Done"])], "inv_2", r);
    expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
    expect(texts(r)).toEqual(["Done"]);
  });

  it("agents on different model APIs: each reply is mapped once, in any order", () => {
    const [a, b] = [chat(["CHAT"]), responses("r1", ["RESP"])];
    expect(texts(run([...a, ...b]).r)).toEqual(["CHAT", "RESP"]);
    expect(texts(run([...b, ...a]).r)).toEqual(["RESP", "CHAT"]);
    expect(texts(run([...b, ...a, ...responses("r2", ["LAST"])]).r)).toEqual(["RESP", "CHAT", "LAST"]);
    expect(texts(run([...a, ...a, ...b, ...a]).r)).toEqual(["CHAT", "CHAT", "RESP", "CHAT"]);
    // With no event between the two but the reply itself.
    const [, created, d1, d2, , completed] = b;
    const bare = [created, d1, d2, completed].flatMap((e) => (e === undefined ? [] : [e]));
    expect(texts(run([...bare, messageRun(messageItem([text("RESP")], "m_r1")), delta("X"), done([messageItem([text("X")])])]).r)).toEqual(["RESP", "X"]);
    // A chat chunk inside a Responses reply opens nothing.
    expect(run([...b.slice(0, 3), chunk({ content: "?" }), ...b.slice(3)]).evs).toEqual(run(b).evs);
  });

  it("a guardrail error after such a reply marks its turn", () => {
    const { r } = run([...chat(["x"]), ...responses("r1", ["y"]), ...chat(["NO"]), { type: "__host_error__", code: "g", message: "m", guardrail: { type: "output" } }]);
    expect(r.result().turns.map((t) => t.guardrails?.length ?? 0)).toEqual([0, 0, 1, 0]);
  });

  it("a Responses event that comes after the reply was mapped from the SDK's events is carried, never mapped too", () => {
    const late = rawModel({ type: "response.output_text.delta", item_id: "m_r1", delta: "A" });
    const completed = rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } });
    for (const natives of [[delta("A"), late, done([messageItem([text("A")])]), completed], [delta("A"), done([messageItem([text("A")])]), completed], [delta("A"), late, completed, done([messageItem([text("A")])])]]) {
      const { evs, r } = run(natives);
      expect(texts(r)).toEqual(["A"]);
      expect(r.result().turns).toHaveLength(1);
      expect(evs.filter((ev) => ev.type === "ext.openai.unparsed")).toHaveLength(natives.filter((e) => e === late || e === completed).length);
    }
    // A new Responses reply after a finished one is a reply of its own.
    for (const first of [[delta("A")], []]) {
      const { evs, r } = run([...first, done([messageItem([text("A")])]), ...responses("r1", ["B"]).slice(1)]);
      expect(texts(r)).toEqual(["A", "B"]);
      expect(r.result().turns.map((t) => t.turnId)).toEqual(["turn_inv_u_r1", "turn_r1"]);
      expect(evs.some((ev) => ev.type.startsWith("ext."))).toBe(false);
    }
  });

  it("a host that filters the model events out of a Responses stream still gets the reply", () => {
    const filtered = [started, delta("hi"), done([messageItem([text("hi")], "m_r1")]), messageRun(messageItem([text("hi")], "m_r1"))];
    expect(texts(run(filtered).r)).toEqual(["hi"]);
  });

  it("a stream cut at any point: valid, no resync, and the cut reply's turn is aborted", () => {
    const all = [...chat(["Let ", "me."], "c1"), result("c1"), ...chat(["Ans", "wer"])];
    for (let i = 0; i <= all.length; i++) run(all.slice(0, i));
    const cut = run(all.slice(0, 4)).r.result().turns;
    expect(cut).toMatchObject([{ outcome: { type: "aborted", reason: "stream-truncated" } }]);
    // The next reply is a message of its own, whatever the cut one's shape.
    const next = run([started, delta("cut"), ...chat(["whole"])]).r;
    expect(texts(next)).toEqual(["cut", "whole"]);
    expect(next.result().messages).toHaveLength(2);
    expect(next.result().turns.map((t) => t.outcome?.type)).toEqual(["success"]);
    for (const rest of [chat(["x"]), [delta("x"), done([messageItem([text("x")])])]]) {
      const after = run([delta("cut"), { type: "__host_error__", code: "g", message: "m" }, ...rest]).r;
      expect(after.result().turns.map((t) => t.outcome?.type)).toEqual(["error"]); // the run is over
      expect(texts(after)).toEqual(["cut"]);
    }
    expect(signals(run(all.slice(0, 4)).evs)).toEqual([]);
  });

  /** The event types a flush may send (SPEC §5.0 INV-FLUSH): closes and carries. */
  const FLUSH = /^(text\.end|reasoning\.end|step\.done|subagent\.done|message\.end|turn\.abort|turn\.error|ext\.openai\..+)$/;

  it("cut anywhere, a flush lands no content and claims no success", () => {
    const full: JsonValue = { type: "reasoning", content: [], rawContent: [{ type: "reasoning_text", text: "think" }], providerData: { encrypted_content: "enc" } };
    const reasoned = [started, chunk({ reasoning: "think" }), chunk({ content: "x" }), delta("x"), chunk({}, "stop"), done([full, messageItem([text("x")])]), reasoningRun(full), messageRun(messageItem([text("x")]))];
    const adapter = [started, other({ type: "stream-start" }), other({ type: "text-start", id: "0" }), delta("A"), other({ type: "finish", finishReason: "stop" }), done([messageItem([text("A")])])];
    const streams = [
      [...chat(["Let ", "me."], "c1"), result("c1"), ...chat(["Ans", "wer"])],
      [...chat([], "c1"), result("c1"), ...reasoned],
      [...adapter, ...responses("r1", ["B"])],
      [...responses("r1", ["B"], "c1"), result("c1"), ...chat(["C"])],
      [done([full, messageItem([text("bare")]), callItem("c1")]), callRun("c1"), result("c1")],
    ];
    for (const all of streams) {
      for (let i = 0; i <= all.length; i++) {
        const n = createOpenaiNormalizer({ invokeId: "inv_u", threadId: "t_u" });
        const pushed = all.slice(0, i).flatMap((e) => n.push(e));
        const flushed = n.flush();
        expect(flushed.filter((ev) => !FLUSH.test(ev.type))).toEqual([]);
        const r = new Reducer();
        for (const ev of [...pushed, ...flushed]) r.push(ev);
        expect(r.needsResync).toBe(false);
        expect(r.result().turns.every((t) => t.outcome != null)).toBe(true);
      }
    }
  });

  it("a reply cut before its text has a message of its own; the turn is aborted when nothing follows", () => {
    for (const cut of [[started, chunk({ tool_calls: [{ index: 0, id: "c1" }] })], [started, other({ type: "stream-start" }), other({ type: "reasoning-start", id: "0" })]]) {
      const outcomes = (natives: JsonValue[]): unknown[] => run(natives).r.result().turns.map((t) => t.outcome?.type);
      expect(outcomes(cut)).toEqual(["aborted"]);
      expect(outcomes([...cut, ...chat(["x"])])).toEqual(["success"]);
      expect(outcomes([...responses("r1", ["x"]), ...cut])).toEqual(["success", "aborted"]);
      expect(outcomes([...cut, ...responses("r1", ["x"])])).toEqual(["success"]);
    }
    // A Responses reply that was cut is not joined with the reply after it.
    const { r } = run([...responses("r1", ["par"]).slice(0, 4), ...chat(["whole"])]);
    expect(texts(r)).toEqual(["par", "whole"]);
    expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["success"]);
    // Events that show no reply open no turn.
    const chunkOf = (choices: JsonValue[]): JsonValue => other({ object: "chat.completion.chunk", choices });
    expect(run([started, chunkOf([]), other({ type: "stream-start" }), other({ type: "response-metadata", id: "a" }), other({ type: "keepalive" })].slice(0, 4)).evs).toEqual([]);
    expect(run([started, other({ type: "text-start" })]).evs).toEqual([]);
  });

  it("a host error that ends a reply is the only error", () => {
    const stop: JsonValue = { type: "__host_error__", code: "g", message: "m", guardrail: { type: "input" } };
    for (const start of [chunk({ content: "NO" }), other({ type: "stream-start" })]) {
      const { evs, r } = run([started, start, delta("NO"), stop, ...chat(["next"])]);
      expect(evs.filter((ev) => ev.type === "error")).toEqual([]);
      expect(r.result().turns).toMatchObject([{ outcome: { type: "error", code: "g" }, guardrails: [{ target: "input" }] }]);
      expect(texts(r)).not.toContain("next"); // the run is over
    }
    // Thrown right after `response_done`, before any run-item: the reply is whole.
    const { r } = run([started, chunk({ content: "NO" }), delta("NO"), chunk({}, "stop"), done([messageItem([text("NO")])]), stop]);
    expect(r.result().turns).toMatchObject([{ outcome: { type: "success" }, finishReason: "stop", guardrails: [{ target: "input" }] }, { outcome: { type: "error" } }]);
  });

  describe("tool calls whose id is empty or repeated", () => {
    const call = (callId: string, name: string, args = "{}"): JsonValue => ({ type: "function_call", id: "FAKE_ID", callId, name, arguments: args });
    const called = (rawItem: JsonValue): JsonValue => runItem("tool_called", { type: "tool_call_item", rawItem });
    const asked = (rawItem: JsonValue): JsonValue => runItem("tool_approval_requested", { type: "tool_approval_item", rawItem });
    const out = (callId: string, name: string, t: string): JsonValue => runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name, callId, status: "completed", output: { type: "text", text: t } }, output: t });
    /** Each stored call: its name, input and result text. */
    const calls = (r: Reducer): unknown[] => {
      const blocks = r.result().messages.flatMap((m) => m.content);
      return blocks.flatMap((b) => (b.type === "tool-call" ? [[b.name, b.input, blocks.flatMap((x) => (x.type === "tool-result" && x.toolCallId === b.toolCallId ? x.content.flatMap((c) => (c.type === "text" ? [c.text] : [])) : []))]] : []));
    };

    it("two calls with no id in one reply", () => {
      const items = [call("", "t", '{"x":1}'), call("", "u", '{"y":2}'), call("", "t", '{"x":3}')];
      const { evs, r } = run([started, done(items), ...items.map(called), out("", "t", "R1"), out("", "u", "R2"), out("", "t", "R3"), ...chat(["A"])]);
      expect(calls(r)).toEqual([["t", { x: 1 }, ["R1"]], ["u", { y: 2 }, ["R2"]], ["t", { x: 3 }, ["R3"]]]);
      expect(texts(r)).toEqual(["A"]);
      expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["success"]);
      expect(evs.every((ev) => ev.type !== "tool.start" || ev.toolCallId !== "")).toBe(true);
    });

    it("one id in two rounds, after a Responses reply that used it too", () => {
      const round = (n: number): JsonValue[] => [started, done([call("call_0", "t", `{"n":${n}}`)]), called(call("call_0", "t", `{"n":${n}}`)), out("call_0", "t", `R${n}`)];
      const { evs, r } = run([...round(1), ...round(2), ...chat(["A"])]);
      expect(calls(r)).toEqual([["t", { n: 1 }, ["R1"]], ["t", { n: 2 }, ["R2"]]]);
      expect(texts(r)).toEqual(["A"]);
      // The first keeps the provider's id.
      expect(evs.flatMap((ev) => (ev.type === "tool.start" ? [ev.toolCallId] : []))).toEqual(["call_0", "inv_u_r2_fc1"]);
      const mixed = run([...responses("r1", [], "call_0"), result("call_0"), ...round(2), ...chat(["A"])]).r;
      expect(calls(mixed)).toEqual([["t", { a: 1 }, ["R"]], ["t", { n: 2 }, ["R2"]]]);
    });

    it("results that arrive in another order find their call by the tool's name", () => {
      const items = [call("", "t"), call("", "u")];
      const { r } = run([started, done(items), ...items.map(called), out("", "u", "U"), out("", "t", "T")]);
      expect(calls(r)).toEqual([["t", {}, ["T"]], ["u", {}, ["U"]]]);
    });

    it("an approval names the call it is for, and the other call's result is not taken for it", () => {
      const [ask, go] = [call("", "t", '{"x":1}'), call("", "t", '{"x":2}')];
      const { evs, r } = run([started, done([ask, go]), called(ask), called(go), asked(ask), out("", "t", "R2")]);
      expect(calls(r)).toEqual([["t", { x: 1 }, []], ["t", { x: 2 }, ["R2"]]]);
      expect(evs.flatMap((ev) => (ev.type === "hitl.ask" ? [ev.toolCallId] : []))).toEqual(["inv_u_r1_fc1"]);
      expect(r.result().turns).toMatchObject([{ outcome: { type: "paused" } }]);
      const second = run([started, done([ask, go]), called(ask), called(go), asked(go), out("", "t", "R1")]);
      expect(second.evs.flatMap((ev) => (ev.type === "hitl.ask" ? [ev.toolCallId] : []))).toEqual(["inv_u_r1_fc2"]);
      expect(calls(second.r)).toEqual([["t", { x: 1 }, ["R1"]], ["t", { x: 2 }, []]]);
    });

    it("an approval never names an earlier call that is the same in all but its reply", () => {
      const same = call("c1", "t", '{"city":"Turin"}');
      const first = [started, done([same]), called(same), out("c1", "t", "R1")];
      for (const between of [[], [...chat(["to B"])]]) {
        const { evs, r } = run([...first, ...between, started, done([same]), called(same), asked(same)]);
        const minted = between.length > 0 ? "inv_u_r3_fc1" : "inv_u_r2_fc1";
        expect(evs.flatMap((ev) => (ev.type === "hitl.ask" ? [ev.toolCallId] : []))).toEqual([minted]);
        expect(r.result().turns.at(-1)?.outcome).toMatchObject({ type: "paused", asks: [{ toolCallId: minted }] });
        expect(calls(r)).toEqual([["t", { city: "Turin" }, ["R1"]], ["t", { city: "Turin" }, []]]);
      }
    });

    it("identical calls in one reply: each approval has its own, and never one that has its result", () => {
      const same = call("", "t");
      const start = [started, done([same, same]), called(same), called(same)];
      const asks = (natives: JsonValue[]): unknown[] => run([...start, ...natives]).evs.flatMap((ev) => (ev.type === "hitl.ask" ? [ev.toolCallId] : []));
      expect(asks([asked(same), asked(same)])).toEqual(["inv_u_r1_fc1", "inv_u_r1_fc2"]);
      expect(asks([out("", "t", "R1"), asked(same)])).toEqual(["inv_u_r1_fc2"]);
      const results = run([...start, out("", "t", "R1"), out("", "t", "R2")]).r;
      expect(calls(results)).toEqual([["t", {}, ["R1"]], ["t", {}, ["R2"]]]);
      // Several transfers in one reply, as SDK 0.6 and earlier send them: the ignored ones' results first.
      const transfer = call("", "transfer_to_B");
      const requested = runItem("handoff_requested", { type: "handoff_call_item", rawItem: transfer });
      const occurred = runItem("handoff_occurred", { type: "handoff_output_item", rawItem: { type: "function_call_result", name: "transfer_to_B", callId: "", status: "completed", output: "{}" }, sourceAgent: { name: "A" }, targetAgent: { name: "B" } });
      const ignored = (t: string): JsonValue => out("", "transfer_to_B", t);
      const { r } = run([started, done([transfer, transfer, transfer]), requested, requested, requested, ignored("two"), ignored("three"), occurred]);
      expect(calls(r)).toEqual([["transfer_to_B", {}, ["{}"]], ["transfer_to_B", {}, ["two"]], ["transfer_to_B", {}, ["three"]]]);
      // Newer ones send nothing of the ignored transfer.
      expect(calls(run([started, done([transfer, transfer]), requested, occurred]).r)).toEqual([["transfer_to_B", {}, ["{}"]], ["transfer_to_B", {}, []]]);
      // A transfer that failed has a result of its own, marked as executed.
      const failed = runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "transfer_to_B", callId: "", status: "completed", output: { type: "text", text: "failed" } }, output: "failed", executionStatus: "executed" });
      expect(run([started, done([transfer, transfer]), requested, failed]).evs.flatMap((ev) => (ev.type === "tool.done" ? [ev.toolCallId] : []))).toEqual(["inv_u_r1_fc1"]);
    });

    it("a result goes to the latest reply's call, not to one the SDK skipped before it", () => {
      const same = call("c1", "t");
      const { r } = run([started, done([same]), called(same), out("c1", "t", "R1"), started, done([same]), started, done([same]), called(same), out("c1", "t", "R3"), ...chat(["end"])]);
      expect(calls(r)).toEqual([["t", {}, ["R1"]], ["t", {}, []], ["t", {}, ["R3"]]]);
      expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["success"]);
    });

    it("an own id is never one that was used, by a call or by a result of an earlier run", () => {
      const taken = run([started, done([call("inv_u_r2_fc1", "t")]), called(call("inv_u_r2_fc1", "t")), out("inv_u_r2_fc1", "t", "R1"), started, done([call("", "t")]), called(call("", "t")), out("", "t", "R2")]);
      expect(calls(taken.r)).toEqual([["t", {}, ["R1"]], ["t", {}, ["R2"]]]);
      const { r } = run([out("c1", "t", "OLD"), started, done([call("c1", "t")]), called(call("c1", "t")), out("c1", "t", "NEW"), ...chat(["end"])]);
      expect(calls(r)).toEqual([["t", {}, ["NEW"]]]);
      expect(texts(r)).toEqual(["end"]);
    });

    it("the limit: an approval of such a call is not completed by the next run, and the conversation goes on", () => {
      const r = new Reducer();
      const [first, second] = [call("", "t", '{"n":1}'), call("", "t", '{"n":2}')];
      run([started, done([first]), called(first), asked(first)], "inv_1", r);
      const resumed = run([out("", "t", "R1"), started, done([second]), called(second), asked(second)], "inv_2", r).evs;
      run([out("", "t", "R2"), ...chat(["end"])], "inv_3", r);
      expect(resumed.flatMap((ev) => (ev.type === "tool.done" ? [[ev.toolCallId, ev.turnId, ev.messageId]] : []))).toEqual([["inv_2_resumed_fc1", "turn_inv_2_c0172b24e", "turn_inv_2_c0172b24e:inv_2_resumed_fc1:result"]]);
      expect(calls(r)).toEqual([["t", { n: 1 }, []], ["t", { n: 2 }, []]]);
      expect(texts(r)).toEqual(["end"]);
      expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["paused", "paused", "success"]);
      // Two results in one resumed run each have their own.
      const two = run([out("", "t", "A"), out("", "u", "B"), ...chat(["end"])]).evs;
      expect(two.flatMap((ev) => (ev.type === "tool.done" ? [ev.toolCallId] : []))).toEqual(["inv_u_resumed_fc1", "inv_u_resumed_fc2"]);
    });

    it("a Responses call with an empty id keeps its result", () => {
      const { r } = run([...responses("r1", [], ""), result(""), ...chat(["end"])]);
      expect(calls(r)).toEqual([["t", { a: 1 }, ["R"]]]);
      expect(r.result().turns.map((t) => [t.turnId, t.outcome?.type])).toEqual([["turn_r1", "success"]]);
    });

    it("two resumed runs of one conversation: each has its own turn and its own result", () => {
      const r = new Reducer();
      const push = (natives: JsonValue[], invokeId: string): void => {
        const n = createOpenaiNormalizer({ invokeId, threadId: "t_u" });
        for (const ev of natives.flatMap((e) => n.push(e)).concat(n.flush())) r.push(ev);
      };
      const c = call("c1", "t");
      const pause = [started, done([c]), called(c), asked(c)];
      const resume = [out("c1", "t", "R"), ...chat(["end"])];
      push(pause, "i1");
      push(resume, "i2");
      push(pause, "i3");
      expect(r.needsResync).toBe(false);
      push(resume, "i4");
      expect(r.needsResync).toBe(false);
      expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["paused", "success", "paused", "success"]);
      expect(r.result().messages.filter((m) => m.role === "tool")).toHaveLength(2);
    });

    it("a handoff", () => {
      const transfer = call("", "transfer_to_B");
      const { r } = run([
        started,
        done([transfer]),
        runItem("handoff_requested", { type: "handoff_call_item", rawItem: transfer }),
        runItem("handoff_occurred", { type: "handoff_output_item", rawItem: { type: "function_call_result", name: "transfer_to_B", callId: "", status: "completed", output: "{}" }, sourceAgent: { name: "A" }, targetAgent: { name: "B" } }),
        ...chat(["B here"]),
      ]);
      expect(calls(r)).toEqual([["transfer_to_B", {}, ["{}"]]]);
      expect(texts(r)).toEqual(["B here"]);
      expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["success", "success"]);
    });
  });

  it("a hosted tool call and the answer in one reply stay in its turn", () => {
    const hosted: JsonValue = { type: "hosted_tool_call", id: "ws_1", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", id: "ws_1", action: { type: "search", query: "q" } } };
    const m = messageItem([text("Found.")], "msg_1");
    const { r } = run([started, delta("Found."), done([hosted, m]), runItem("tool_called", { type: "tool_call_item", rawItem: hosted }), messageRun(m)]);
    expect(r.result().turns).toMatchObject([{ turnId: "turn_inv_u_r1", outcome: { type: "success" } }]);
    expect(r.result().turns).toHaveLength(1);
    expect(r.result().messages.flatMap((x) => x.content.map((b) => b.type))).toEqual(expect.arrayContaining(["text", "tool-call", "tool-result"]));
  });

  it("a reply the content filter withheld whole closes as one it withheld in part", () => {
    const withheld = messageItem([{ type: "refusal", refusal: "Response withheld by the provider's content filter." }]);
    const whole = run([started, chunk({}, "content_filter"), done([withheld]), messageRun(withheld)]).r.result().turns;
    const part = run(chat(["par"], undefined, "content_filter")).r.result().turns;
    for (const turns of [whole, part]) expect(turns).toMatchObject([{ outcome: { type: "error" }, finishReason: "safety_blocked", safety: [{ category: "content_filter", blocked: true }] }]);
  });

  it("usage details as a list, one entry for each request, are added up", () => {
    const listed = { inputTokens: 10, outputTokens: 4, totalTokens: 14, inputTokensDetails: [{ cached_tokens: 6 }, { cached_tokens: 1 }], outputTokensDetails: [{ reasoning_tokens: 3 }] };
    expect(run([done([messageItem([text("x")])], { usage: listed })]).r.result().turns[0]?.usage).toMatchObject({ inputTokens: 10, cacheReadTokens: 7, reasoningTokens: 3 });
  });

  it("a Responses reply is mapped once wherever its response_done copy is, and the same response_done twice is one reply", () => {
    const [s0, created, d1, d2, , completed, item] = responses("r1", ["hi"]);
    const copy = raw({ type: "response_done", response: { id: "r1", output: [messageItem([text("hi")], "m_r1")], usage } });
    const list = (...e: (JsonValue | undefined)[]): JsonValue[] => e.flatMap((x) => (x === undefined ? [] : [x]));
    const last = run(list(s0, created, d1, d2, completed, item, copy));
    expect(texts(last.r)).toEqual(["hi"]);
    expect(last.r.result().turns).toHaveLength(1);
    // First of all: the reply is the SDK's, and every late Responses event is only named.
    const first = run([...list(s0, copy, created, d1, d2, completed, item), ...responses("r2", ["yo"])]);
    expect(texts(first.r)).toEqual(["hi", "yo"]);
    expect(first.r.result().turns).toHaveLength(2);
    expect(first.evs.filter((ev) => ev.type === "ext.openai.unparsed")).toHaveLength(3);
    const twice = run([...chat(["x"], "c1").slice(0, 5), done([messageItem([text("x")]), callItem("c1")]), callRun("c1"), result("c1")]);
    expect(texts(twice.r)).toEqual(["x"]);
    expect(twice.evs.filter((ev) => ev.type === "tool.start")).toHaveLength(1);
    expect(twice.evs.filter((ev) => ev.type === "ext.openai.unparsed")).toMatchObject([{ unit: "event", reason: "unplaced", name: "response_done" }]);
    // A reply that starts after such late events, with no Responses event of its own.
    expect(texts(run([...list(s0, copy, created), started, delta("new")]).r)).toEqual(["hi", "new"]);
    // Late events inside an open reply don't stop its own deltas.
    expect(texts(run([delta("A"), rawModel({ type: "response.output_text.delta", item_id: "m_r1", delta: "A" }), delta("B")]).r)).toEqual(["AB"]);
    // Two different ones in a row are two replies.
    expect(texts(run([done([messageItem([text("one")])]), done([messageItem([text("two")])])]).r)).toEqual(["one", "two"]);
    // Late Responses events end with their terminal, or with the next reply's first event.
    const late = rawModel({ type: "response.output_text.delta", item_id: "m_r1", delta: "A" });
    for (const end of [[], [rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } })]]) {
      const { r } = run([delta("A"), late, done([messageItem([text("A")])]), ...end, ...responses("r2", ["B"]).slice(1)]);
      expect(texts(r)).toEqual(["A", "B"]);
      expect(r.result().turns.map((t) => t.turnId)).toEqual(["turn_inv_u_r1", "turn_r2"]);
    }
    const closed = rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } });
    const alone = rawModel({ type: "response.completed", response: { id: "r2", status: "completed", output: [] } });
    expect(run([delta("A"), late, closed, done([messageItem([text("A")])]), messageRun(messageItem([text("A")])), alone]).r.result().turns.map((t) => t.turnId)).toEqual(["turn_inv_u_r1", "turn_r2"]);
    // A Model class that gives every reply the same id: two replies.
    const same = (t: string): JsonValue[] => [raw({ type: "response_done", response: { id: "c", output: [messageItem([text(t)])] } }), messageRun(messageItem([text(t)]))];
    expect(texts(run([...same("one"), ...same("two")]).r)).toEqual(["one", "two"]);
  });

  it("full reasoning in a run-item of a reply that was cut has the mark too", () => {
    const item = (content: string[]): JsonValue => ({ type: "reasoning", id: "u1", content: content.map((t) => ({ type: "input_text", text: t })), rawContent: [{ type: "reasoning_text", text: "RAW" }] });
    const block = (i: JsonValue): unknown => run([started, delta("A"), reasoningRun(i)]).r.result().messages.flatMap((m) => m.content).find((b) => b.type === "reasoning");
    for (const i of [item(["RAW"]), item([])]) expect(block(i)).toMatchObject({ text: "RAW", providerMetadata: { reasoningText: "full" } });
    expect(block(item(["sum"]))).toMatchObject({ text: "sum", providerMetadata: { reasoningText: "omitted" } });
    // Its id is not one a provider issued, unless it comes with encrypted reasoning.
    expect(block(item(["RAW"]))).not.toHaveProperty("itemId");
    const sealed = (id: string): unknown => block({ type: "reasoning", id, content: [], providerData: { encrypted_content: "enc" } });
    expect(sealed("rs_1")).toMatchObject({ opaque: { value: "enc" }, itemId: "rs_1" });
    expect(sealed("FAKE_ID")).not.toHaveProperty("itemId");
  });

  it("an error inside an AI SDK stream is named, with nothing of it", () => {
    const { evs, r } = run([started, other({ type: "stream-start" }), delta("Hi"), other({ type: "error", error: { name: "AI_APICallError", message: "PRIVATE", requestBodyValues: { key: "PRIVATE" } } })]);
    expect(evs.filter((ev) => ev.type.startsWith("ext."))).toMatchObject([{ type: "ext.openai.unparsed", unit: "event", reason: "other", name: "error" }]);
    expect(JSON.stringify(evs)).not.toContain("PRIVATE");
    expect(r.result().turns).toMatchObject([{ outcome: { type: "aborted" } }]);
    // The host passes the error it was thrown.
    const passed = run([started, other({ type: "stream-start" }), delta("Hi"), other({ type: "error", error: "x" }), { type: "__host_error__", code: "provider", message: "m" }]).r;
    expect(passed.result().turns).toMatchObject([{ outcome: { type: "error", code: "provider" } }]);
  });

  it("a reply with a call that never ran shows the call, on a turn that closes as aborted", () => {
    const { r } = run([started, done([callItem("c1")])]);
    expect(r.result().turns).toMatchObject([{ outcome: { type: "aborted" } }]);
    expect(r.result().messages.flatMap((m) => m.content.map((b) => b.type))).toEqual(["tool-call"]);
  });

  it("a handoff in either direction keeps both agents' text", () => {
    const transfer = (id: string): JsonValue[] => [
      runItem("handoff_requested", { type: "handoff_call_item", rawItem: { type: "function_call", id: "fc", callId: id, name: "t", arguments: '{"a":1}' } }),
      runItem("handoff_occurred", { type: "handoff_output_item", rawItem: { type: "function_call_result", name: "t", callId: id, status: "completed", output: "{}" }, sourceAgent: { name: "A" }, targetAgent: { name: "B" } }),
    ];
    const withoutCall = (natives: JsonValue[]): JsonValue[] => natives.slice(0, -1);
    for (const natives of [[...withoutCall(chat(["one"], "h1")), ...transfer("h1"), ...responses("r2", ["two"])], [...withoutCall(responses("r1", ["one"], "h1")), ...transfer("h1"), ...chat(["two"])]]) {
      const { r } = run(natives);
      expect(texts(r)).toEqual(["one", "two"]);
      expect(r.result().turns.map((t) => t.outcome?.type)).toEqual(["success", "success"]);
    }
  });

  it("control: a Responses stream is mapped from its own events only, cut anywhere, with response_done on either side of the close", () => {
    const [s0, created, d1, d2, doneR, completed, item] = responses("r1", ["hi"]);
    const swapped = [s0, created, d1, d2, completed, doneR, item].flatMap((e) => (e === undefined ? [] : [e]));
    const plain = [...responses("r1", ["hi"]), ...responses("r2", ["yo"], "c1"), result("c1")];
    const sdkCopies = (e: JsonValue): boolean => !/"type":"(output_text_delta|response_done|response_started)"/.test(JSON.stringify(e));
    for (const all of [plain, swapped]) {
      for (let i = 0; i <= all.length; i++) expect(run(all.slice(0, i)).evs).toEqual(run(all.slice(0, i).filter(sdkCopies)).evs);
    }
    expect(run([started, doneR ?? null, completed ?? null].filter((e) => e !== null)).r.result().turns).toHaveLength(1);
    expect(run([started, other({ type: "keepalive" })]).evs).toEqual([]);
    expect(signals(run([callRun("c1"), result("c1"), messageRun(messageItem([text("x")]))]).evs)).toEqual([]);
  });
});

describe("createOpenaiNormalizer — image and file parts of a tool result", () => {
  const PNG = "iVBORw0KGgo=";
  const PDF = "JVBERi0=";
  const start: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_m" } }),
    rawModel({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_m", call_id: "call_m", name: "snap", arguments: "" } }),
    rawModel({ type: "response.function_call_arguments.done", item_id: "fc_m", arguments: "{}" }),
    rawModel({ type: "response.completed", response: { id: "resp_m", status: "completed", output: [] } }),
  ];
  function run(output: JsonValue): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv_m", threadId: "t_m", carryOriginal: true });
    const rawItem = { type: "function_call_result", name: "snap", callId: "call_m", status: "completed", output };
    const out = [...start, runItem("tool_output", { type: "tool_call_output_item", rawItem, output: "", executionStatus: "executed" })].flatMap((e) => n.push(e)).concat(n.flush());
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    const r = new Reducer();
    for (const ev of out) r.push(ev);
    expect(r.needsResync).toBe(false);
    const done = out.find((ev) => ev.type === "tool.done");
    const landed = r.result().messages.flatMap((m) => m.content).find((b) => b.type === "tool-result");
    // The fold keeps what the event carried.
    expect(landed?.type === "tool-result" ? landed.content : undefined).toEqual(done?.type === "tool.done" ? done.content : undefined);
    return out;
  }
  const content = (evs: AgEvent[]): unknown => {
    const done = evs.find((ev) => ev.type === "tool.done");
    return done?.type === "tool.done" ? done.content : undefined;
  };
  const exts = (evs: AgEvent[]): AgEvent[] => evs.filter((ev) => ev.type.startsWith("ext."));

  // The array forms are what @openai/agents streams; the bare-object
  // forms are the other arm of the SDK's own type for this field.
  const cases: [string, JsonValue, JsonValue][] = [
    ["an image as a data URL", [{ type: "input_image", image: `data:image/png;base64,${PNG}` }], { type: "image", source: { type: "base64", mediaType: "image/png", data: PNG } }],
    ["an image by URL", [{ type: "input_image", image: "https://x.example/i.png" }], { type: "image", source: { type: "url", url: "https://x.example/i.png" } }],
    ["an image by file id", [{ type: "input_image", image: { id: "file-1" } }], { type: "image", source: { type: "file", fileId: "file-1" } }],
    ["an image as bare base64, its type read from the bytes", [{ type: "input_image", image: PNG }], { type: "image", source: { type: "base64", mediaType: "image/png", data: PNG } }],
    ["an image's requested detail", [{ type: "input_image", image: { id: "file-1" }, detail: "low" }], { type: "image", source: { type: "file", fileId: "file-1" }, providerMetadata: { detail: "low" } }],
    ["a file as a data URL", [{ type: "input_file", file: `data:application/pdf;base64,${PDF}`, filename: "a.pdf" }], { type: "file", source: { type: "base64", mediaType: "application/pdf", data: PDF }, filename: "a.pdf" }],
    ["a file by URL", [{ type: "input_file", file: { url: "https://x.example/b.pdf" }, filename: "b.pdf" }], { type: "file", source: { type: "url", url: "https://x.example/b.pdf" }, filename: "b.pdf" }],
    ["a file by file id", [{ type: "input_file", file: { id: "file-2" }, filename: "c.pdf" }], { type: "file", source: { type: "file", fileId: "file-2" }, filename: "c.pdf" }],
    ["a file as bare base64, its type read from the bytes", [{ type: "input_file", file: PDF }], { type: "file", source: { type: "base64", mediaType: "application/pdf", data: PDF } }],
    ["a bare JPEG", [{ type: "input_image", image: "/9j/4AAQSkZJ" }], { type: "image", source: { type: "base64", mediaType: "image/jpeg", data: "/9j/4AAQSkZJ" } }],
    ["a bare WebP", [{ type: "input_image", image: "UklGRiQAAABX" }], { type: "image", source: { type: "base64", mediaType: "image/webp", data: "UklGRiQAAABX" } }],
    ["a bare GIF", [{ type: "input_image", image: "R0lGODlhAQAB" }], { type: "image", source: { type: "base64", mediaType: "image/gif", data: "R0lGODlhAQAB" } }],
    ["a data URL with no type and bytes of no known type", [{ type: "input_file", file: "data:;base64,AAAA" }], { type: "file", source: { type: "base64", mediaType: "application/octet-stream", data: "AAAA" } }],
    ["a plain-text data URL whose text could be base64", [{ type: "input_file", file: "data:text/plain,abcd" }], { type: "file", source: { type: "url", url: "data:text/plain,abcd" } }],
    ["a data URL whose payload is not base64", [{ type: "input_file", file: "data:text/plain;base64,a%20b" }], { type: "file", source: { type: "url", url: "data:text/plain;base64,a%20b" } }],
    ["a data URL under url", [{ type: "input_file", file: { url: `data:application/pdf;base64,${PDF}` } }], { type: "file", source: { type: "base64", mediaType: "application/pdf", data: PDF } }],
    ["a bare object whose data is a data URL", { type: "image", image: { data: `data:image/png;base64,${PNG}`, mediaType: "image/png" } }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PNG } }],
    ["an empty detail", [{ type: "input_image", image: { id: "file-1" }, detail: "" }], { type: "image", source: { type: "file", fileId: "file-1" } }],
    ["an image's providerData", [{ type: "input_image", image: { id: "file-1" }, detail: "low", providerData: { a: 1, detail: "x" } }], { type: "image", source: { type: "file", fileId: "file-1" }, providerMetadata: { detail: "low", providerData: { a: 1, detail: "x" } } }],
    ["a file's providerData, reduced as every raw carry is", [{ type: "input_file", file: { id: "file-2" }, providerData: { b: 2, tool: { type: "mcp", server_label: "crm", not_listed: "x" } } }], { type: "file", source: { type: "file", fileId: "file-2" }, providerMetadata: { providerData: { b: 2, tool: { type: "mcp", server_label: "crm" } } } }],
    ["a data URL that is not base64", [{ type: "input_file", file: "data:text/plain,hello" }], { type: "file", source: { type: "url", url: "data:text/plain,hello" } }],
    ["a data URL that names no type", [{ type: "input_image", image: `data:;base64,${PNG}` }], { type: "image", source: { type: "base64", mediaType: "image/png", data: PNG } }],
    ["a bare image object with data", { type: "image", image: { data: PNG, mediaType: "image/png" } }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PNG } }],
    ["a bare image object with a file id", { type: "image", image: { fileId: "file-3" } }, { type: "image", source: { type: "file", fileId: "file-3" } }],
    ["a bare file object with data and its own filename", { type: "file", file: { data: PDF, mediaType: "application/pdf", filename: "d.pdf" } }, { type: "file", source: { type: "base64", mediaType: "application/pdf", data: PDF }, filename: "d.pdf" }],
  ];
  for (const [name, output, block] of cases) {
    it(name, () => {
      const evs = run(output);
      expect(content(evs)).toEqual([block]);
      expect(exts(evs)).toEqual([]);
    });
  }

  it("text, image and file parts keep their order", () => {
    const evs = run([{ type: "input_file", file: { id: "file-2" } }, { type: "input_text", text: "a" }, { type: "input_image", image: { id: "file-1" } }, { type: "input_text", text: "b" }]);
    expect(content(evs)).toEqual([
      { type: "file", source: { type: "file", fileId: "file-2" } },
      { type: "text", text: "a" },
      { type: "image", source: { type: "file", fileId: "file-1" } },
      { type: "text", text: "b" },
    ]);
  });

  it("large inline data is carried whole", () => {
    const data = "iVBORw0KGgoA" + "A".repeat(12_000_000);
    expect(content(run([{ type: "input_image", image: `data:image/png;base64,${data}` }]))).toEqual([{ type: "image", source: { type: "base64", mediaType: "image/png", data } }]);
    expect(content(run([{ type: "input_image", image: data }]))).toEqual([{ type: "image", source: { type: "base64", mediaType: "image/png", data } }]);
  });

  it("a part that can't be read gets a notice each, with the part as the original", () => {
    const odd: JsonValue[] = [
      { type: "input_image" },
      { type: "input_image", image: "" },
      { type: "input_image", image: "not base64 !" },
      { type: "input_file", file: { url: 5 } },
      // Paths and words, also when spelled in the base64 alphabet, padded or not.
      { type: "input_image", image: "/static/img/cat" },
      { type: "input_image", image: "/static/img1" },
      { type: "input_image", image: "screenshot" },
      { type: "input_image", image: "./out/i.png" },
      { type: "input_image", image: "C:\\x.png" },
      { type: "input_image", image: "note: none" },
      { type: "input_file", file: { url: "/files/report" } },
      { type: "input_file", file: { url: PDF } },
      { type: "input_file", file: "data:nothing" },
      { type: "image", image: { data: "not base64 !", mediaType: "image/png" } },
      // Starts as a PNG does, and is not base64.
      { type: "input_image", image: "iVBORw0KGgo/a b" },
      { type: "input_image", image: "iVBORw0KGgoAA" },
      "a string",
      null,
      7,
    ];
    const evs = run([{ type: "input_text", text: "a" }, ...odd]);
    expect(content(evs)).toEqual([{ type: "text", text: "a" }]);
    expect(exts(evs)).toMatchObject(odd.map((native) => ({ type: "ext.openai.unparsed", unit: "part", reason: "malformed", native })));
    expect(exts(evs)).toHaveLength(odd.length);
  });

  it("control: a generated image whose bytes are no known image type keeps the generic type", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv_m", threadId: "t_m" });
    const rawItem = { type: "hosted_tool_call", id: "ig_m", name: "image_generation_call", status: "completed", output: PDF, providerData: { type: "image_generation_call" } };
    const evs = [rawModel({ type: "response.created", response: { id: "resp_g" } }), runItem("tool_called", { type: "tool_call_item", rawItem })].flatMap((e) => n.push(e)).concat(n.flush());
    expect(content(evs)).toEqual([{ type: "file", source: { type: "base64", mediaType: "application/octet-stream", data: PDF } }]);
  });

  it("a part of a new kind goes out whole, in its place, and without a notice", () => {
    const part = { type: "later_part", deep: [{ a: 1, response: "R", usage: { cost: 1 } }], text: "seen" };
    const evs = run([{ type: "input_text", text: "a" }, part, { type: "input_text", text: "b" }]);
    expect(content(evs)).toEqual([{ type: "text", text: "a" }, { type: "provider-raw", vendor: "openai", raw: part }, { type: "text", text: "b" }]);
    expect(exts(evs)).toEqual([]);
    expect(content(run(part))).toEqual([{ type: "provider-raw", vendor: "openai", raw: part }]);
  });

  it("nobody can tell who sent it: a key in it stays, as in the texts of a tool, unless the result failed", () => {
    const part = { type: "later_part", keep: "K", api_key: "abc", note: `sk-proj-${"a1B2c3D4".repeat(6)}`, tool: { type: "mcp", server_label: "crm", not_listed: "x" }, error: { message: "m" } };
    expect(content(run([part]))).toEqual([{ type: "provider-raw", vendor: "openai", raw: part }]);
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const failed = (status: string, customData?: JsonValue) =>
      content([rawModel({ type: "response.created", response: { id: "r" } }), runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "t", callId: `c_${status}`, status, output: [part] }, ...(customData !== undefined ? { customData } : {}) })].flatMap((e) => n.push(e)));
    const clean = [{ type: "provider-raw", vendor: "openai", raw: { type: "later_part", keep: "K", note: "[removed]", tool: { type: "mcp", server_label: "crm" }, error: { message: "The request failed. Details are not shown." } } }];
    expect(failed("incomplete")).toEqual(clean);
    expect(failed("completed", { isError: true })).toEqual(clean);
  });

  it("a handoff's result carries its parts the same way", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv_m", threadId: "t_m" });
    const fcall = { type: "function_call", id: "fc_h", callId: "call_h", name: "transfer_to_B", arguments: "{}" };
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_h" } }),
      rawModel({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_h", call_id: "call_h", name: "transfer_to_B", arguments: "" } }),
      rawModel({ type: "response.completed", response: { id: "resp_h", status: "completed", output: [] } }),
      runItem("handoff_requested", { type: "handoff_call_item", rawItem: fcall }),
      runItem("handoff_occurred", {
        type: "handoff_output_item",
        rawItem: { type: "function_call_result", name: "transfer_to_B", callId: "call_h", status: "completed", output: [{ type: "input_image", image: { id: "file-1" } }, { type: "input_audio", data: "AA" }] },
        sourceAgent: { name: "A" },
        targetAgent: { name: "B" },
      }),
    ].flatMap((e) => n.push(e)).concat(n.flush());
    expect(content(evs)).toEqual([{ type: "image", source: { type: "file", fileId: "file-1" } }, { type: "provider-raw", vendor: "openai", raw: { type: "input_audio", data: "AA" } }]);
    expect(exts(evs)).toEqual([]);
  });

  it("control: a text-only result is unchanged", () => {
    expect(JSON.stringify(content(run([{ type: "input_text", text: "a" }, { type: "input_text", text: "" }])))).toBe('[{"type":"text","text":"a"},{"type":"text","text":""}]');
    expect(JSON.stringify(content(run({ type: "text", text: "a" })))).toBe('[{"type":"text","text":"a"}]');
    expect(content(run("s"))).toEqual([{ type: "text", text: "s" }]);
    expect(content(run(""))).toEqual([]);
  });
});

describe("createOpenaiNormalizer — a guardrail error the host passes in marks the reply it blocked", () => {
  const raw = (data: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data });
  const reply = (id: string, text: string): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    rawModel({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: `m_${id}` } }),
    rawModel({ type: "response.output_text.delta", item_id: `m_${id}`, delta: text }),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: [] } }),
  ];
  const toolRound = (id: string, callId: string, name = "t"): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    rawModel({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: `fc_${callId}`, call_id: callId, name, arguments: "" } }),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: [] } }),
    runItem("tool_called", { type: "tool_call_item", rawItem: { type: "function_call", id: `fc_${callId}`, callId, name, arguments: "{}" } }),
  ];
  const result = (callId: string): JsonValue => runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "t", callId, status: "completed", output: { type: "text", text: "R" } }, output: "R" });
  const blocked = (guardrail?: JsonValue): JsonValue => ({ type: "__host_error__", code: "guardrail_tripwire", message: "This reply was blocked.", ...(guardrail !== undefined ? { guardrail } : {}) });
  const OUT = { type: "output" };
  function run(natives: JsonValue[]): { evs: AgEvent[]; r: Reducer } {
    const n = createOpenaiNormalizer({ invokeId: "inv_g", threadId: "t_g" });
    const evs = natives.flatMap((e) => n.push(e)).concat(n.flush());
    evs.forEach((ev, i) => expect(ev.seq).toBe(i));
    for (const ev of evs) expect(() => AgEvent.parse(ev)).not.toThrow();
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    return { evs, r };
  }
  const record = { target: "output", passed: false, action: "terminate" };
  /** Each stored turn: its id, outcome and guardrail records. */
  const turns = (r: Reducer): unknown[] => r.result().turns.map((t) => [t.turnId, t.outcome?.type, t.guardrails]);

  it("a finished reply: the record is on its closed turn, and the error keeps its own turn", () => {
    const { evs, r } = run([...reply("r1", "NO"), blocked({ type: "output", name: "policy" })]);
    expect(turns(r)).toEqual([["turn_r1", "success", [{ ...record, guardrailName: "policy" }]], ["turn_inv_g_1", "error", undefined]]);
    expect(evs.map((ev) => ev.type)).toEqual(["turn.start", "message.start", "text.start", "text.delta", "text.end", "message.end", "turn.done", "guardrail.result", "turn.start", "turn.error"]);
  });

  it("one record on the run's turn, after a tool round", () => {
    const { r } = run([...toolRound("r1", "c1"), result("c1"), ...reply("r2", "NO"), blocked(OUT)]);
    expect(turns(r)).toEqual([["turn_r1", "success", [record]], ["turn_inv_g_1", "error", undefined]]);
  });

  it("after a handoff, the run's turn, not the nested one", () => {
    const { r } = run([
      ...toolRound("r1", "h1", "transfer_to_B").slice(0, 3),
      runItem("handoff_requested", { type: "handoff_call_item", rawItem: { type: "function_call", id: "fc_h1", callId: "h1", name: "transfer_to_B", arguments: "{}" } }),
      runItem("handoff_occurred", { type: "handoff_output_item", rawItem: { type: "function_call_result", name: "transfer_to_B", callId: "h1", status: "completed", output: "{}" }, sourceAgent: { name: "A" }, targetAgent: { name: "B" } }),
      ...reply("r2", "NO"),
      blocked(OUT),
    ]);
    expect(r.result().turns.filter((t) => t.guardrails !== undefined).map((t) => t.turnId)).toEqual(["turn_r1"]);
  });

  it("an input guardrail part-way through a reply: the open turn has the record and closes as the error", () => {
    const { r } = run([...reply("r1", "NO").slice(0, 3), blocked({ type: "input" })]);
    expect(turns(r)).toEqual([["turn_r1", "error", [{ ...record, target: "input" }]]]);
  });

  it("an input guardrail while a call waits: the run's turn has the record and closes as the error", () => {
    const { evs, r } = run([...toolRound("r1", "c1"), blocked({ type: "input" })]);
    expect(turns(r)).toEqual([["turn_r1", "error", [{ ...record, target: "input" }]]]);
    expect(evs.findIndex((ev) => ev.type === "guardrail.result")).toBeLessThan(evs.findIndex((ev) => ev.type === "turn.error"));
  });

  it("no reply in this run: the turn opened for the error", () => {
    expect(turns(run([blocked({ type: "input" })]).r)).toEqual([["turn_inv_g_1", "error", [{ ...record, target: "input" }]]]);
  });

  it("a resumed run: a reply of an earlier invoke is never marked", () => {
    const first = createOpenaiNormalizer({ invokeId: "inv_1", threadId: "t_g" });
    const second = createOpenaiNormalizer({ invokeId: "inv_2", threadId: "t_g" });
    const r = new Reducer();
    for (const ev of reply("r1", "FINE").flatMap((e) => first.push(e)).concat(first.flush())) r.push(ev);
    for (const ev of [...second.push(blocked({ type: "input" })), ...second.flush()]) r.push(ev);
    expect(turns(r)).toEqual([["turn_r1", "success", undefined], ["turn_inv_2_1", "error", [{ ...record, target: "input" }]]]);
    // A resume whose own reply is blocked marks that reply.
    const third = run([result("c9"), ...reply("r3", "NO"), blocked(OUT)]).r.result().turns;
    expect(third.filter((t) => t.guardrails !== undefined)).toMatchObject([{ turnId: "turn_inv_g_c9029ec71", outcome: { type: "success" } }]);
  });

  it("a blocked reply that was cut before its text: its own turn has the record, never another agent's", () => {
    const cut = [raw({ type: "response_started" }), raw({ type: "model", event: { object: "chat.completion.chunk", choices: [{ index: 0, delta: {} }] } })];
    const { r } = run([...reply("r1", "FINE"), ...cut, blocked(OUT)]);
    expect(turns(r)).toEqual([["turn_r1", "success", undefined], ["turn_inv_g_r1", "error", [record]]]);
  });

  it("the same guardrail error arriving twice marks once", () => {
    const { evs, r } = run([...reply("r1", "NO"), blocked(OUT), blocked(OUT)]);
    expect(evs.filter((ev) => ev.type === "guardrail.result")).toHaveLength(1);
    expect(r.result().turns[0]?.guardrails).toEqual([record]);
    // Another guardrail marks the same reply, not the turn opened for the first error.
    const two = run([...reply("r1", "NO"), blocked(OUT), blocked({ type: "output", name: "second" })]).r;
    expect(turns(two)).toEqual([["turn_r1", "success", [record, { ...record, guardrailName: "second" }]], ["turn_inv_g_1", "error", undefined]]);
  });

  it("a removed message leaves the turn's guardrail record in place", () => {
    const { evs, r } = run([...reply("r1", "NO"), blocked(OUT)]);
    const id = evs.flatMap((ev) => (ev.type === "message.start" ? [ev.id] : []))[0];
    r.push(AgEvent.parse({ type: "message.remove", seq: evs.length, id }));
    expect(r.needsResync).toBe(false);
    expect(JSON.stringify(r.result().messages)).not.toContain("NO");
    expect(turns(r)[0]).toEqual(["turn_r1", "success", [record]]);
  });

  it("nothing but the kind and the name is read from the member", () => {
    const { evs } = run([...reply("r1", "x"), blocked({ type: "output", name: "", outputInfo: { why: "PRIVATE" }, reason: "PRIVATE" })]);
    expect(evs.find((ev) => ev.type === "guardrail.result")).toEqual({ type: "guardrail.result", turnId: "turn_r1", ...record, seq: 7 });
    expect(JSON.stringify(evs)).not.toContain("PRIVATE");
  });

  it("a member of another shape marks nothing; the error is kept, and an ext event names the member without its value", () => {
    const shapes: JsonValue[] = [{ type: "tool", name: "PRIVATE" }, "PRIVATE", null, { name: "PRIVATE" }];
    for (const bad of shapes) {
      const { evs } = run([...reply("r1", "x"), blocked(bad)]);
      expect(evs.some((ev) => ev.type === "guardrail.result")).toBe(false);
      expect(evs.filter((ev) => ev.type === "ext.openai.unparsed")).toMatchObject([{ unit: "member", reason: "malformed", name: "guardrail" }]);
      expect(evs.some((ev) => ev.type === "turn.error")).toBe(true);
      expect(JSON.stringify(evs)).not.toContain("PRIVATE");
    }
  });

  it("control: a host error with no guardrail member marks nothing", () => {
    const { evs } = run([...reply("r1", "x"), blocked()]);
    expect(evs.map((ev) => ev.type)).toEqual(["turn.start", "message.start", "text.start", "text.delta", "text.end", "message.end", "turn.done", "turn.start", "turn.error"]);
  });
});

describe("createOpenaiNormalizer — full reasoning text (`reasoning.content`) is carried and marked", () => {
  const round = (item: { [k: string]: JsonValue }, id = "r1"): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    rawModel({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: `rs_${id}`, summary: [] } }),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: [{ type: "reasoning", id: `rs_${id}`, summary: [], ...item }] } }),
  ];
  const run = (natives: JsonValue[]): { evs: AgEvent[]; blocks: unknown[] } => {
    const n = createOpenaiNormalizer({ invokeId: "inv_f", threadId: "t_f" });
    const evs = natives.flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) {
      expect(() => AgEvent.parse(ev)).not.toThrow();
      r.push(ev);
    }
    expect(r.needsResync).toBe(false);
    return { evs, blocks: r.result().messages.flatMap((m) => m.content) };
  };
  const FULL = { reasoningText: "full" };
  const part = (text: string): JsonValue => ({ type: "reasoning_text", text });

  it("no summary: the text is the block's, and every delta and the stored block have the mark", () => {
    const { evs, blocks } = run(round({ content: [part("one "), part("two")], encrypted_content: "enc" }));
    const deltas = evs.filter((ev) => ev.type === "reasoning.delta");
    expect(deltas).toMatchObject([{ delta: "one ", partIndex: 0, providerMetadata: FULL }, { delta: "two", partIndex: 1, providerMetadata: FULL }]);
    expect(blocks).toMatchObject([{ type: "reasoning", text: "one two", providerMetadata: FULL, opaque: { value: "enc" } }]);
    // The README's filter: the text is gone, the numbering and the mark stay.
    const r = new Reducer();
    const forClients = (ev: AgEvent): AgEvent => {
      const meta = ev.type === "reasoning.delta" ? (ev.providerMetadata as { reasoningText?: string } | undefined) : undefined;
      return meta?.reasoningText === "full" ? { ...ev, delta: "" } : ev;
    };
    for (const ev of evs) r.push(AgEvent.parse(forClients(ev)));
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.flatMap((m) => m.content)).toMatchObject([{ type: "reasoning", text: "", providerMetadata: FULL }]);
    // The block opened before the kind was known, so `mode` says nothing.
    expect(evs.find((ev) => ev.type === "reasoning.start")).not.toHaveProperty("mode");
  });

  it("a summary too: the summary is the text, and the block says that the full text was left out", () => {
    const { evs, blocks } = run(round({ summary: [{ type: "summary_text", text: "SUM" }], content: [part("PRIVATE")] }));
    expect(blocks).toMatchObject([{ type: "reasoning", text: "SUM", providerMetadata: { reasoningText: "omitted" } }]);
    expect(evs.find((ev) => ev.type === "reasoning.delta")).not.toHaveProperty("providerMetadata");
    expect(JSON.stringify(evs)).not.toContain("PRIVATE");
  });

  it("control: a summary alone, or no text at all, has no mark", () => {
    const items: { [k: string]: JsonValue }[] = [{ summary: [{ type: "summary_text", text: "SUM" }] }, {}, { content: [] }, { content: null }, { content: [part("")] }, { content: [{ type: "other", text: "x" }, 7] }];
    for (const item of items) {
      expect(JSON.stringify(run(round(item)).evs)).not.toContain("reasoningText");
    }
  });

  it("a member of that name on the provider's item is never read as the mark", () => {
    for (const reasoningText of ["full", "omitted"]) {
      const { evs } = run(round({ reasoningText, providerMetadata: { reasoningText }, summary: [{ type: "summary_text", text: "SUM", reasoningText }] }));
      expect(JSON.stringify(evs)).not.toContain("reasoningText");
    }
  });

  it("reasoning run-items with no id do not share one", () => {
    const item = (text: string): JsonValue => runItem("reasoning_item_created", { type: "reasoning_item", rawItem: { type: "reasoning", content: [{ type: "input_text", text }] } });
    const { blocks } = run([rawModel({ type: "response.created", response: { id: "r1" } }), item("first"), item("second"), rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } })]);
    expect(blocks).toMatchObject([{ type: "reasoning", text: "first" }, { type: "reasoning", text: "second" }]);
  });
});

describe("createOpenaiNormalizer — a run that ends during a handoff", () => {
  const natives: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "r1" } }),
    rawModel({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "h1", name: "transfer_to_B", arguments: "" } }),
    rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } }),
    runItem("handoff_requested", { type: "handoff_call_item", rawItem: { type: "function_call", callId: "h1", name: "transfer_to_B", arguments: "{}" } }),
  ];
  const closes = (more: JsonValue[]): unknown[] => {
    const n = createOpenaiNormalizer({ invokeId: "inv_h", threadId: "t_h" });
    const evs = [...natives, ...more].flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) r.push(AgEvent.parse(ev));
    expect(r.needsResync).toBe(false);
    return evs.flatMap((ev) => (ev.type === "turn.abort" || ev.type === "turn.error" ? [[ev.type, ev.turnId]] : []));
  };

  it("the nested turn closes before its parent, at the end of the stream and on a host error", () => {
    expect(closes([])).toEqual([["turn.abort", "turn_inv_h_handoff_1"], ["turn.abort", "turn_r1"]]);
    expect(closes([{ type: "__host_error__", code: "x", message: "m" }])).toEqual([["turn.abort", "turn_inv_h_handoff_1"], ["turn.error", "turn_r1"]]);
    // Two transfers in one reply (SDK 0.6 and earlier open both): the later one first.
    const second = runItem("handoff_requested", { type: "handoff_call_item", rawItem: { type: "function_call", callId: "h2", name: "transfer_to_C", arguments: "{}" } });
    expect(closes([second])).toEqual([["turn.abort", "turn_inv_h_handoff_2"], ["turn.abort", "turn_inv_h_handoff_1"], ["turn.abort", "turn_r1"]]);
  });
});

describe("createOpenaiNormalizer — a run the host stopped", () => {
  const STOP: JsonValue = { type: "__host_cancelled__" };
  const raw = (data: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data });
  const delta = (t: string): JsonValue => raw({ type: "output_text_delta", delta: t });
  const text = (id: string, words: string[]): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    ...words.map((w) => rawModel({ type: "response.output_text.delta", item_id: `m_${id}`, delta: w })),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } }),
  ];
  const callItem = { type: "function_call", callId: "c1", name: "t", arguments: "{}" };
  const round = (id: string, name = "t"): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    rawModel({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "c1", name, arguments: "" } }),
    rawModel({ type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{}" }),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } }),
  ];
  const called = runItem("tool_called", { type: "tool_call_item", rawItem: callItem });
  const asked = runItem("tool_approval_requested", { type: "tool_approval_item", rawItem: callItem });
  const result = runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "t", callId: "c1", status: "completed", output: { type: "text", text: "R" } }, output: "R" });
  const transfer = runItem("handoff_requested", { type: "handoff_call_item", rawItem: { ...callItem, name: "transfer_to_B" } });
  const occurred = runItem("handoff_occurred", { type: "handoff_output_item", rawItem: { type: "function_call_result", name: "transfer_to_B", callId: "c1", status: "completed", output: "{}" }, sourceAgent: { name: "A" }, targetAgent: { name: "B" } });
  const other = [delta("Hel"), delta("lo"), raw({ type: "response_done", response: { id: "c", output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] }] } })];
  const streams: JsonValue[][] = [
    [...round("r1"), called, result, ...text("r2", ["a", "b"])],
    [...round("r1"), called, asked],
    [...round("r1", "transfer_to_B"), transfer, occurred, ...text("r2", ["a"])],
    [...other, ...text("r2", ["a"]), ...other],
  ];
  /** Push `natives`, then `after`, then flush. */
  function run(natives: JsonValue[], after: JsonValue[]): { said: AgEvent[]; flushed: AgEvent[]; r: Reducer } {
    const n = createOpenaiNormalizer({ invokeId: "inv_s", threadId: "t_s" });
    const before = natives.flatMap((e) => n.push(e));
    const said = after.flatMap((e) => n.push(e));
    const flushed = n.flush();
    const r = new Reducer();
    [...before, ...said, ...flushed].forEach((ev, i) => {
      expect(ev.seq).toBe(i);
      r.push(AgEvent.parse(ev));
    });
    expect(r.needsResync).toBe(false);
    return { said, flushed, r };
  }
  const outcomes = (r: Reducer): unknown[] => r.result().turns.map((t) => (t.outcome?.type === "aborted" ? t.outcome.reason : t.outcome?.type));

  it("stopped anywhere: what a flush would have closed, at once and with the reason, and the flush adds nothing", () => {
    for (const all of streams) {
      for (let i = 0; i <= all.length; i++) {
        const { flushed: plain, r } = run(all.slice(0, i), []);
        const { said, flushed } = run(all.slice(0, i), [STOP]);
        if (r.result().turns.length === 0) expect(said).toMatchObject([{ type: "turn.start" }, { type: "turn.abort", reason: "cancelled" }]);
        else expect(said).toEqual(plain.map((ev) => (ev.type === "turn.abort" ? { ...ev, reason: "cancelled" } : ev)));
        expect(flushed).toEqual([]);
      }
    }
  });

  it("an open reply, and a tool that had not answered: cancelled, with the round's usage and no invented result", () => {
    expect(outcomes(run(text("r1", ["a", "b"]).slice(0, 2), [STOP]).r)).toEqual(["cancelled"]);
    expect(outcomes(run(other.slice(0, 1), [STOP]).r)).toEqual(["cancelled"]);
    const { said, r } = run([...round("r1"), called], [STOP]);
    expect(outcomes(r)).toEqual(["cancelled"]);
    expect(said).toMatchObject([{ type: "message.end", usage: { inputTokens: 3, outputTokens: 2 } }, { type: "turn.abort", reason: "cancelled" }]);
    expect(r.result().messages.flatMap((m) => m.content.map((b) => b.type))).toEqual(["tool-call"]);
  });

  it("a pending approval still closes as paused", () => {
    const { r } = run([...round("r1"), called, asked], [STOP]);
    expect(r.result().turns).toMatchObject([{ outcome: { type: "paused", asks: [{ toolCallId: "c1" }] } }]);
  });

  it("a handoff in progress: the nested turn first, then its parent", () => {
    const { said } = run([...round("r1", "transfer_to_B"), transfer], [STOP]);
    expect(said.flatMap((ev) => (ev.type === "turn.abort" ? [[ev.turnId, ev.reason]] : []))).toEqual([["turn_inv_s_handoff_1", "cancelled"], ["turn_r1", "cancelled"]]);
  });

  it("every turn closed: nothing", () => {
    for (const natives of [text("r1", ["a"]), other]) expect(run(natives, [STOP]).said).toEqual([]);
  });

  it("nothing of the run has come yet: one turn, cancelled, and what comes after opens no other", () => {
    const { said, r } = run([], [STOP, STOP, { type: "__host_error__", code: "x", message: "m" }, ...text("r1", ["a"])]);
    expect(said.filter((ev) => ev.type.startsWith("turn."))).toMatchObject([{ type: "turn.start" }, { type: "turn.abort", reason: "cancelled" }]);
    expect(said.filter((ev) => ev.type === "ext.openai.unparsed")).toHaveLength(3);
    expect(outcomes(r)).toEqual(["cancelled"]);
    expect(r.needsResync).toBe(false);
  });

  it("a stop after flush() gives nothing: the stream is over", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    expect([...n.flush(), ...n.push(STOP), ...n.push(STOP), ...n.flush()]).toEqual([]);
  });

  it("a stop and a host error: the first decides, the second adds nothing", () => {
    const error: JsonValue = { type: "__host_error__", code: "x", message: "m", guardrail: { type: "output" } };
    const open = text("r1", ["a"]).slice(0, 2);
    expect(run(open, [STOP, error]).said).toEqual(run(open, [STOP]).said);
    expect(run(open, [error, STOP]).said).toEqual(run(open, [error]).said);
    expect(run(open, [STOP, STOP]).said).toEqual(run(open, [STOP]).said);
    const waiting = [...round("r1"), called, asked]; // closes as paused
    expect(run(waiting, [STOP, error]).said).toEqual(run(waiting, [STOP]).said);
  });

  it("a stop that found every turn closed decides nothing: an error after it is reported, once", () => {
    const error: JsonValue = { type: "__host_error__", code: "x", message: "m", guardrail: { type: "output" } };
    for (const natives of [text("r1", ["a"]), other]) {
      const plain = run(natives, [error]).said;
      expect(plain.map((ev) => ev.type)).toEqual(expect.arrayContaining(["guardrail.result", "turn.error"]));
      expect(run(natives, [STOP, error]).said).toEqual(plain);
      expect(run(natives, [STOP, STOP, error, error, STOP]).said).toEqual(plain);
      // A native after both still opens and closes nothing.
      const late = run(natives, [STOP, error, ...text("r9", ["z"])]).said.slice(plain.length);
      expect(late.map((ev) => ev.type)).toEqual(["ext.openai.unparsed", "ext.openai.unparsed", "ext.openai.unparsed"]);
    }
  });

  it("flush() adds no second terminal, and a native that still arrives neither reopens nor closes a turn", () => {
    for (const natives of [text("r1", ["a", "b"]).slice(0, 2), [...round("r1"), called]]) {
      const late = [...text("r1", ["a", "b"]), result, ...text("r2", ["c"]), ...other];
      const { said, flushed, r } = run(natives, [STOP, ...late]);
      expect(flushed).toEqual([]);
      expect(outcomes(r)).toEqual(["cancelled"]);
      expect(said.filter((ev) => ev.type.startsWith("ext.openai."))).toHaveLength(late.length);
      expect(said.filter((ev) => !ev.type.startsWith("ext.openai."))).toEqual(run(natives, [STOP]).said);
    }
  });
});

describe("createOpenaiNormalizer — web citations, in the order the SDK streams them", () => {
  const url = { type: "url_citation", url: "https://x.example", title: "T", start_index: 4, end_index: 9 };
  const file = { type: "file_citation", file_id: "f1", index: 0 };
  /** The terminal event has the annotations on the part; the run-item, after it, in `providerData`. */
  const round = (annotations: JsonValue[], more: JsonValue[] = [], terminal: { [k: string]: JsonValue } = {}, runId = "m1"): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: "r1" } }),
    rawModel({ type: "response.output_text.delta", item_id: "m1", delta: "See Turin." }),
    ...more,
    rawModel({ type: "response.completed", ...terminal, response: { id: "r1", status: "completed", output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "See Turin.", annotations }] }], ...(terminal.type !== undefined ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } }),
    runItem("message_output_created", { type: "message_output_item", rawItem: { type: "message", id: runId, role: "assistant", status: "completed", content: [{ type: "output_text", text: "See Turin.", providerData: { annotations } }] } }),
  ];
  const run = (natives: JsonValue[]): { late: unknown[]; blocks: unknown[]; r: Reducer } => {
    const n = createOpenaiNormalizer({ invokeId: "inv_c", threadId: "t_c" });
    const evs = natives.flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) r.push(AgEvent.parse(ev));
    expect(r.needsResync).toBe(false);
    return { late: evs.flatMap((ev) => (ev.type === "ext.openai.late-citations" ? [ev.annotations] : [])), blocks: r.result().messages.flatMap((m) => m.content), r };
  };
  const cited = { type: "text", text: "See Turin.", citations: [{ kind: "url", url: "https://x.example", title: "T", citedText: "Turin", startIndex: 4, endIndex: 9 }] };

  it("a url citation is on the stored text, once", () => {
    const { late, blocks } = run(round([url]));
    expect(blocks).toMatchObject([cited]);
    expect(late).toEqual([]);
  });

  it("another kind rides ext.openai.late-citations, beside the url ones on the text", () => {
    const { late, blocks } = run(round([url, file]));
    expect(blocks).toMatchObject([cited]);
    expect(late).toEqual([[file]]);
  });

  it("while the round waits for a tool's result, and on a reply that ends as incomplete", () => {
    const call = rawModel({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "c1", name: "t", arguments: "" } });
    const result = runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "t", callId: "c1", status: "completed", output: { type: "text", text: "R" } }, output: "R" });
    const held = run([...round([url], [call]), result]);
    expect(held.blocks[0]).toMatchObject(cited);
    expect(held.late).toEqual([]);
    const cut = run(round([url], [], { type: "response.incomplete" }));
    expect(cut.blocks).toMatchObject([cited]);
    expect(cut.r.result().turns).toMatchObject([{ outcome: { type: "error" } }]);
  });

  it("after a hosted call of the same reply, what has no place on the text is still carried", () => {
    const natives = round([url, file]);
    const search = runItem("tool_called", { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "fs_1", name: "file_search_call", status: "completed", providerData: { type: "file_search_call" } } });
    const { late, blocks } = run([...natives.slice(0, -1), search, ...natives.slice(-1)]);
    expect(blocks[0]).toMatchObject(cited);
    expect(late).toEqual([[file]]);
    // The message's phase too.
    const phased = runItem("message_output_created", { type: "message_output_item", rawItem: { type: "message", id: "m1", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: "See Turin." }] } });
    const n = createOpenaiNormalizer({ invokeId: "inv_c", threadId: "t_c" });
    const evs = [...round([]).slice(0, -1), search, phased].flatMap((ev) => n.push(ev));
    expect(evs.filter((ev) => ev.type === "ext.openai.late-phase")).toMatchObject([{ itemId: "m1", phase: "final_answer" }]);
  });

  it("a run-item with another id than the text's carries them all", () => {
    const { late, blocks } = run(round([url], [], {}, "msg_tmp_1"));
    expect(blocks).toMatchObject([cited]);
    expect(late).toEqual([[url]]);
  });

  it("a terminal message whose text did not stream: its run-item still carries them", () => {
    const [created, delta, ...rest] = round([url]);
    const other = rawModel({ type: "response.output_text.delta", item_id: "m0", delta: "Hi" });
    expect(run([created!, other, ...rest]).late).toEqual([[url]]);
    expect(delta).toBeDefined();
  });

  it("a run-item that lands before the round closes: both kinds are kept", () => {
    const natives = round([url, file]);
    const { late, blocks } = run([...natives.slice(0, 2), natives[3]!, natives[2]!]);
    expect(blocks).toMatchObject([cited]);
    expect(late).toEqual([[file]]);
  });

  it("a phase learned while the round waits does not replace the citations", () => {
    const call = rawModel({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "c1", name: "t", arguments: "" } });
    const phased = runItem("message_output_created", { type: "message_output_item", rawItem: { type: "message", id: "m1", role: "assistant", status: "completed", phase: "commentary", content: [{ type: "output_text", text: "See Turin.", providerData: { annotations: [url] } }] } });
    const { blocks } = run([...round([url], [call]).slice(0, -1), phased]);
    expect(blocks[0]).toMatchObject({ ...cited, phase: "interim" });
  });

  it("two text parts in one message: the second one's offsets count from the start of the text", () => {
    const part = (text: string, from: number, to: number): JsonValue => ({ type: "output_text", text, annotations: [{ ...url, start_index: from, end_index: to }] });
    const { blocks } = run([
      rawModel({ type: "response.created", response: { id: "r1" } }),
      ...["See Turin.", " Or Rome."].map((delta, i) => rawModel({ type: "response.output_text.delta", item_id: "m1", content_index: i, delta })),
      rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [{ type: "message", id: "m1", role: "assistant", content: [part("See Turin.", 4, 9), part(" Or Rome.", 4, 8)] }] } }),
    ]);
    expect(blocks).toMatchObject([{ text: "See Turin. Or Rome.", citations: [{ citedText: "Turin", startIndex: 4, endIndex: 9 }, { citedText: "Rome", startIndex: 14, endIndex: 18 }] }]);
  });

  it("two text parts, while the round waits for a tool: the message's own item does not replace the citations", () => {
    const part = (text: string, from: number, to: number, own: boolean): JsonValue => {
      const annotations = [{ ...url, start_index: from, end_index: to }];
      return { type: "output_text", text, ...(own ? { annotations } : { providerData: { annotations } }) };
    };
    const parts = (own: boolean): JsonValue[] => [part("See Turin.", 4, 9, own), part(" Or Rome.", 4, 8, own)];
    const { blocks, late } = run([
      rawModel({ type: "response.created", response: { id: "r1" } }),
      ...["See Turin.", " Or Rome."].map((delta, i) => rawModel({ type: "response.output_text.delta", item_id: "m1", content_index: i, delta })),
      rawModel({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "c1", name: "t", arguments: "" } }),
      rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [{ type: "message", id: "m1", role: "assistant", content: parts(true) }] } }),
      runItem("message_output_created", { type: "message_output_item", rawItem: { type: "message", id: "m1", role: "assistant", status: "completed", content: parts(false) } }),
      runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "t", callId: "c1", status: "completed", output: "R" }, output: "R" }),
    ]);
    expect(blocks[0]).toMatchObject({ text: "See Turin. Or Rome.", citations: [{ citedText: "Turin", startIndex: 4 }, { citedText: "Rome", startIndex: 14 }] });
    expect(late).toEqual([]);
  });

  it("offsets that do not fit the text are kept as the provider sent them, with no cited text, by either path", () => {
    const far = { ...url, start_index: 0, end_index: 50 };
    const hosted = { type: "web_search_call", id: "ws_1", status: "completed" };
    const search = runItem("tool_called", { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "ws_1", name: "web_search_call", status: "completed", providerData: hosted } });
    const [created, delta, , item] = round([far]);
    // The second reply waits for its search, and only the message's own item brings the citation.
    const waits = [created!, delta!, rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [hosted, { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "See Turin." }] }] } }), search, item!];
    for (const natives of [round([far]), waits]) {
      const { blocks, late } = run(natives);
      expect(blocks.find((b) => JSON.stringify(b).includes("See Turin."))).toMatchObject({ citations: [{ url: "https://x.example", citedText: "", startIndex: 0, endIndex: 50 }] });
      expect(late).toEqual([]);
    }
  });

  it("control: no annotations adds nothing", () => {
    const plain = run(round([]));
    expect(plain.blocks[0]).not.toHaveProperty("citations");
    expect(plain.late).toEqual([]);
  });
});

describe("createOpenaiNormalizer — tool_approval_requested (Task 3, audit M48)", () => {
  it("⇒ hitl.ask{kind:'approval', toolCallId, askId} — the M26 paused-fold discipline is ADK-scoped this batch; openai just emits the ask", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_approval_1" } }),
      runItem("tool_approval_requested", {
        type: "tool_approval_item",
        rawItem: {
          type: "function_call",
          name: "send_email",
          callId: "call_approval_1",
          arguments: '{"to":"x@example.com"}',
          id: "fc_approval_1",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_approval_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    const ask = evs.find((e) => e.type === "hitl.ask") as {
      kind?: string;
      toolCallId?: string;
      askId?: string;
    };
    expect(ask).toBeDefined();
    expect(ask?.kind).toBe("approval");
    expect(ask?.toolCallId).toBe("call_approval_1");
    expect(ask?.askId).toBeDefined();
    expect(typeof ask?.askId).toBe("string");
  });

  it("fold-identity: hitl.ask is live-only (no accumulator mutation) — needsResync stays false", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const stream = [
      rawModel({ type: "response.created", response: { id: "resp_approval_2" } }),
      runItem("tool_approval_requested", {
        type: "tool_approval_item",
        rawItem: {
          type: "function_call",
          name: "send_email",
          callId: "call_approval_2",
          arguments: "{}",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_approval_2", status: "completed" } }),
    ];
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });
});

describe("createOpenaiNormalizer — hosted-MCP approval ids", () => {
  // The order @openai/agents 0.18.0 streams it: the raw items, then
  // response.completed, then the run-items (agents-core streams a response's
  // step items after the raw loop, run.mjs:1935). A hosted-MCP approval request
  // is a hosted_tool_call whose rawItem has no callId: its id is the request id
  // (agents-openai's converter, openaiResponsesConverter.mjs:1446-1459; the
  // approval item, runner/modelOutputs.mjs:463-470). An mcp_approval_response
  // has no id at all (runner/mcpApprovals.mjs:39-49).
  const request = (id: string, q: string) => ({
    type: "mcp_approval_request",
    id,
    server_label: "deepwiki",
    name: "ask_question",
    arguments: `{"q":"${q}"}`,
  });
  const R1 = request("mcpr_1", "a");
  const R2 = request("mcpr_2", "b");
  const U = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
  const rawRound = (rid: string, items: JsonValue[]): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: rid, model: "gpt-6-sol" }, sequence_number: 0 }),
    ...items.flatMap((item, i) => [
      rawModel({ type: "response.output_item.added", item, output_index: i, sequence_number: 2 * i + 1 }),
      rawModel({ type: "response.output_item.done", item, output_index: i, sequence_number: 2 * i + 2 }),
    ]),
    rawModel({ type: "response.completed", response: { id: rid, status: "completed", output: items, usage: U } }),
  ];
  const calledRequest = (r: typeof R1): JsonValue =>
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: { type: "hosted_tool_call", id: r.id, name: "mcp_approval_request", status: "completed", providerData: { ...r } },
    });
  const approvalRequested = (r: typeof R1): JsonValue =>
    runItem("tool_approval_requested", {
      type: "tool_approval_item",
      rawItem: { type: "hosted_tool_call", name: r.name, id: r.id, status: "in_progress", providerData: { ...r } },
    });
  const approvalResponse = (requestId: string, approve: boolean): JsonValue =>
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: { type: "hosted_tool_call", name: "mcp_approval_response", providerData: { approve, approval_request_id: requestId } },
    });
  function run(s: JsonValue[]): { evs: AgEvent[]; r: Reducer } {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const evs = s.flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    return { evs, r };
  }
  const asks = (evs: AgEvent[]) =>
    evs.filter((e) => e.type === "hitl.ask").map((e) => ({ askId: Reflect.get(e, "askId"), toolCallId: Reflect.get(e, "toolCallId") }));
  const startIds = (evs: AgEvent[]) => evs.filter((e) => e.type === "tool.start").map((e) => Reflect.get(e, "toolCallId"));

  it("in the order the SDK streams it, a hosted-MCP approval ask is keyed on its request id: askId approval_<request id> and toolCallId the request id, distinct for two requests", () => {
    const { evs, r } = run([
      ...rawRound("resp_ap_1", [R1, R2]),
      calledRequest(R1),
      approvalRequested(R1),
      calledRequest(R2),
      approvalRequested(R2),
    ]);
    expect(r.needsResync).toBe(false);
    expect(asks(evs)).toEqual([
      { askId: "approval_mcpr_1", toolCallId: "mcpr_1" },
      { askId: "approval_mcpr_2", toolCallId: "mcpr_2" },
    ]);
  });

  it("a function-call approval ask has the callId and a mark in its askId, and toolCallId the callId", () => {
    const { evs } = run([
      rawModel({ type: "response.created", response: { id: "resp_ap_2" } }),
      rawModel({ type: "response.output_item.added", item: { id: "fc_ap_2", type: "function_call", call_id: "call_ap_2", name: "send_email", arguments: "" } }),
      rawModel({ type: "response.completed", response: { id: "resp_ap_2", status: "completed" } }),
      runItem("tool_approval_requested", {
        type: "tool_approval_item",
        rawItem: { type: "function_call", name: "send_email", callId: "call_ap_2", arguments: "{}", id: "fc_ap_2" },
      }),
    ]);
    expect(asks(evs)).toEqual([{ askId: expect.stringMatching(/^approval_call_ap_2@[0-9a-f]{32}$/), toolCallId: "call_ap_2" }]);
  });

  it("an approval ask whose item carries neither a callId nor an id gets a derived askId carrying the invoke stem, and names no call", () => {
    const idless = (): JsonValue => runItem("tool_approval_requested", { type: "tool_approval_item", rawItem: { type: "hosted_tool_call", name: "ask_question" } });
    const { evs } = run([...rawRound("resp_ap_5", []), idless(), idless()]);
    const got = asks(evs);
    expect(got).toHaveLength(2);
    expect(new Set(got.map((a) => a.askId)).size).toBe(2);
    for (const a of got) {
      expect(String(a.askId)).toContain("inv1");
      expect(a.toolCallId).toBeUndefined();
    }
  });

  it("two approval answers in one invoke close their own requests, ok and denied, with no tool.start and no id of their own; the fold does not resync", () => {
    const { evs, r } = run([
      ...rawRound("resp_ap_3", [R1, R2]),
      calledRequest(R1),
      calledRequest(R2),
      approvalResponse("mcpr_1", true),
      approvalResponse("mcpr_2", false),
    ]);
    expect(r.needsResync).toBe(false);
    expect(startIds(evs)).toEqual(["mcpr_1", "mcpr_2"]);
    const dones = evs.filter((e) => e.type === "tool.done").map((e) => [Reflect.get(e, "toolCallId"), Reflect.get(e, "outcome")]);
    expect(dones).toEqual([
      ["mcpr_1", "ok"],
      ["mcpr_2", "denied"],
    ]);
    for (const e of evs) expect(JSON.stringify(e)).not.toContain("approval-response");
  });

  it("an id-less hosted item that is not an approval response gets a collision-free derived id, never its name", () => {
    const idless = (): JsonValue =>
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: { type: "hosted_tool_call", name: "web_search_call", status: "completed", output: "ok" },
      });
    const { evs, r } = run([...rawRound("resp_ap_4", []), idless(), idless()]);
    expect(r.needsResync).toBe(false);
    const ids = startIds(evs);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain("web_search_call");
    // Collision-free across a fold's invokes: each derived id carries the invoke stem.
    for (const id of ids) expect(String(id)).toContain("inv1");
  });
});

describe("createOpenaiNormalizer — built-in round attach", () => {
  // @openai/agents 0.18.0 streams a response's built-in call run-items
  // (tool_called, tool_search_called) AFTER its response.completed
  // (agents-core run.mjs:1935). A round whose terminal output lists a built-in
  // call keeps its close open until those run-items (and any pending result)
  // land, and they attach to that round, never to a turn opened for them.
  const U = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
  const rawRound = (rid: string, items: JsonValue[], text?: { id: string; delta: string }): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: rid, model: "gpt-6-sol" }, sequence_number: 0 }),
    ...items.flatMap((item, i) => [
      rawModel({ type: "response.output_item.added", item, output_index: i, sequence_number: 2 * i + 1 }),
      ...(text !== undefined && isMessage(item, text.id)
        ? [rawModel({ type: "response.output_text.delta", item_id: text.id, delta: text.delta, output_index: i, content_index: 0, sequence_number: 90 })]
        : []),
      rawModel({ type: "response.output_item.done", item, output_index: i, sequence_number: 2 * i + 2 }),
    ]),
    rawModel({ type: "response.completed", response: { id: rid, status: "completed", output: items, usage: U } }),
  ];
  function isMessage(item: JsonValue, id: string): boolean {
    return typeof item === "object" && item !== null && !Array.isArray(item) && item.type === "message" && item.id === id;
  }
  const called = (rawItem: JsonValue): JsonValue => runItem("tool_called", { type: "tool_call_item", rawItem });
  const WS = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q" } };
  const MCP = { type: "mcp_call", id: "mcp_1", server_label: "deepwiki", name: "ask_question", arguments: '{"q":"a"}', output: "answer", error: null };
  const MSG = { type: "message", id: "msg_b1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
  const calledWs = called({ type: "hosted_tool_call", id: "ws_1", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", id: "ws_1", action: WS.action } });
  const calledMcp = called({
    type: "hosted_tool_call",
    id: "mcp_1",
    name: "mcp_call",
    status: "completed",
    output: "answer",
    providerData: { type: "mcp_call", id: "mcp_1", server_label: "deepwiki", name: "ask_question", arguments: '{"q":"a"}', error: null },
  });
  const SH = { type: "shell_call", id: "sh_1", call_id: "call_sh_1", status: "completed", action: { commands: ["echo hi"] } };
  const calledSh = called({ type: "shell_call", id: "sh_1", callId: "call_sh_1", status: "completed", action: { commands: ["echo hi"] }, providerData: { type: "shell_call", id: "sh_1" } });
  const shOutput = runItem("tool_output", {
    type: "tool_call_output_item",
    rawItem: {
      type: "shell_call_output",
      callId: "call_sh_1",
      output: [{ stdout: "hi\n", stderr: "", outcome: { type: "exit", exitCode: 0 } }],
    },
    output: "hi\n",
  });
  const request = (id: string) => ({ type: "mcp_approval_request", id, server_label: "deepwiki", name: "ask_question", arguments: '{"q":"a"}' });
  const calledRequest = (id: string): JsonValue =>
    called({ type: "hosted_tool_call", id, name: "mcp_approval_request", status: "completed", providerData: request(id) });
  const approvalRequested = (id: string): JsonValue =>
    runItem("tool_approval_requested", {
      type: "tool_approval_item",
      rawItem: { type: "hosted_tool_call", name: "ask_question", id, status: "in_progress", providerData: request(id) },
    });
  const answer = (id: string, approve: boolean): JsonValue =>
    called({ type: "hosted_tool_call", name: "mcp_approval_response", providerData: { approve, approval_request_id: id } });
  /** A cited message in its two wire shapes: the raw terminal output keeps an
   *  output_text part's annotations at the top level; agents-openai's
   *  converter nests them under `providerData` in the run-item
   *  (openaiResponsesConverter.mjs convertToMessageContentItem). */
  function citedMessage(id: string, text: string, ann: JsonValue[], extra: { [k: string]: JsonValue } = {}) {
    const base = { type: "message", id, role: "assistant", status: "completed", ...extra };
    return {
      raw: { ...base, content: [{ type: "output_text", text, annotations: ann, logprobs: [] }] },
      converted: { ...base, content: [{ type: "output_text", text, providerData: { annotations: ann, logprobs: [] } }] },
    };
  }

  function run(s: JsonValue[]): { evs: AgEvent[]; r: Reducer } {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const evs = s.flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    return { evs, r };
  }
  const turnIds = (evs: AgEvent[]) => [...new Set(evs.map((e) => Reflect.get(e, "turnId")).filter((t) => typeof t === "string"))];
  const idx = (evs: AgEvent[], type: string, key: string, value: string) => {
    const i = evs.findIndex((e) => e.type === type && Reflect.get(e, key) === value);
    expect(i, `${type} ${key}=${value}`).toBeGreaterThanOrEqual(0);
    return i;
  };
  const terminalsOf = (evs: AgEvent[], tid: string) =>
    evs.filter((e) => (e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error") && Reflect.get(e, "turnId") === tid);

  it("in the order the SDK streams it, a round's hosted calls attach to their own round: web_search and mcp_call land in turn_resp_*, which closes success after them, and no other turn opens", () => {
    const { evs, r } = run([...rawRound("resp_b1", [WS, MCP, MSG], { id: "msg_b1", delta: "done" }), calledWs, calledMcp, runItem("message_output_created", { type: "message_output_item", rawItem: MSG })]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_b1"]);
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(terminalsOf(evs, "turn_resp_b1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, usage: { inputTokens: 10, outputTokens: 5 } }]);
    const done = idx(evs, "turn.done", "turnId", "turn_resp_b1");
    expect(idx(evs, "tool.done", "toolCallId", "ws_1")).toBeLessThan(done);
    expect(idx(evs, "tool.done", "toolCallId", "mcp_1")).toBeLessThan(done);
    const msg = r.result().messages.find((m) => m.id === "msg_turn_resp_b1");
    expect(msg?.content.filter((b) => b.type === "tool-call").map((b) => Reflect.get(b, "toolCallId"))).toEqual(["ws_1", "mcp_1"]);
  });

  it("in the order the SDK streams it, a round's hosted-MCP approval requests stay pending: each tool.start names the MCP tool, no tool.done fires for either, and the round flushes paused naming approval_<request id> for each", () => {
    const { evs, r } = run([
      ...rawRound("resp_a1", [request("mcpr_1"), request("mcpr_2")]),
      calledRequest("mcpr_1"),
      approvalRequested("mcpr_1"),
      calledRequest("mcpr_2"),
      approvalRequested("mcpr_2"),
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_a1"]);
    for (const id of ["mcpr_1", "mcpr_2"]) {
      expect(evs.find((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === id)).toMatchObject({
        name: "ask_question",
        serverName: "deepwiki",
        providerExecuted: true,
        providerMetadata: { type: "mcp_approval_request" },
      });
    }
    expect(evs.filter((e) => e.type === "tool.done")).toEqual([]);
    expect(terminalsOf(evs, "turn_resp_a1")).toMatchObject([
      {
        type: "turn.done",
        outcome: {
          type: "paused",
          asks: [
            { askId: "approval_mcpr_1", kind: "approval", toolCallId: "mcpr_1" },
            { askId: "approval_mcpr_2", kind: "approval", toolCallId: "mcpr_2" },
          ],
        },
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    ]);
    const done = idx(evs, "turn.done", "turnId", "turn_resp_a1");
    expect(idx(evs, "hitl.ask", "askId", "approval_mcpr_2")).toBeLessThan(done);
    expect(evs.filter((e) => e.type === "hitl.ask").map((e) => Reflect.get(e, "turnId"))).toEqual(["turn_resp_a1", "turn_resp_a1"]);
    expect(evs.filter((e) => e.type === "turn.abort")).toEqual([]);
    const blocks = r.result().messages.flatMap((m) => m.content.map((b) => [b.type, Reflect.get(b, "toolCallId")]));
    expect(blocks.filter((b) => b[0] === "tool-call" || b[0] === "tool-result")).toEqual([
      ["tool-call", "mcpr_1"],
      ["tool-call", "mcpr_2"],
    ]);
  });

  it("in the order the SDK streams it, a client-executed shell call's message ends only after its tool_output, and the next reply keeps its own message, model and usage", () => {
    const MSG2 = { type: "message", id: "msg_c2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "it said hi", annotations: [] }] };
    const { evs, r } = run([
      ...rawRound("resp_c1", [SH]),
      calledSh,
      shOutput,
      ...rawRound("resp_c2", [MSG2], { id: "msg_c2", delta: "it said hi" }),
      runItem("message_output_created", { type: "message_output_item", rawItem: MSG2 }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_c1"]);
    const ended = idx(evs, "message.end", "id", "msg_turn_resp_c1");
    expect(ended).toBeGreaterThan(idx(evs, "tool.done", "toolCallId", "call_sh_1"));
    expect(ended).toBeLessThan(idx(evs, "message.start", "id", "msg_turn_resp_c2"));
    expect(evs.find((e) => e.type === "message.start" && e.id === "msg_turn_resp_c2")).toMatchObject({ turnId: "turn_resp_c1", model: "gpt-6-sol" });
    expect(evs.flatMap((e) => (e.type === "message.end" ? [Object(e).usage?.inputTokens] : []))).toEqual([10, 10]);
    expect(r.result().turns.map((t) => t.usage?.inputTokens)).toEqual([20]);
  });

  it("in the order the SDK streams it, two same-invoke approval answers (onApproval) close their requests ok and denied: the first message ends at its last answer, before the second starts", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const head = [...rawRound("resp_o1", [request("mcpr_1"), request("mcpr_2")]), calledRequest("mcpr_1"), calledRequest("mcpr_2"), answer("mcpr_1", true)];
    for (const e of head) n.push(e);
    expect(n.push(answer("mcpr_2", false)).filter((e) => e.type === "message.end").map((e) => Reflect.get(e, "id"))).toEqual(["msg_turn_resp_o1"]);
    const { evs, r } = run([
      ...rawRound("resp_o1", [request("mcpr_1"), request("mcpr_2")]),
      calledRequest("mcpr_1"),
      calledRequest("mcpr_2"),
      answer("mcpr_1", true),
      answer("mcpr_2", false),
      ...rawRound("resp_o2", [MCP]),
      calledMcp,
      { type: "__host_complete__" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_o1"]);
    expect(idx(evs, "message.end", "id", "msg_turn_resp_o1")).toBeLessThan(idx(evs, "message.start", "id", "msg_turn_resp_o2"));
    expect(terminalsOf(evs, "turn_resp_o1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(evs.filter((e) => e.type === "tool.done" && String(Reflect.get(e, "toolCallId")).startsWith("mcpr_"))).toMatchObject([
      { toolCallId: "mcpr_1", outcome: "ok", turnId: "turn_resp_o1" },
      { toolCallId: "mcpr_2", outcome: "denied", turnId: "turn_resp_o1" },
    ]);
    expect(evs.filter((e) => e.type === "tool.start").map((e) => Reflect.get(e, "toolCallId"))).toEqual(["mcpr_1", "mcpr_2", "mcp_1"]);
    expect(evs.find((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === "mcp_1")).toMatchObject({ messageId: "msg_turn_resp_o2", name: "ask_question" });
  });

  it("in the order the SDK streams it, a request a kept decision answers in its own round is asked and closed ok there, and the round closes success, not paused", () => {
    const { evs, r } = run([...rawRound("resp_k1", [request("mcpr_1")]), calledRequest("mcpr_1"), approvalRequested("mcpr_1"), answer("mcpr_1", true), { type: "__host_complete__" }]);
    expect(r.needsResync).toBe(false);
    expect(idx(evs, "hitl.ask", "askId", "approval_mcpr_1")).toBeLessThan(idx(evs, "tool.done", "toolCallId", "mcpr_1"));
    expect(evs.find((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "mcpr_1")).toMatchObject({ outcome: "ok", turnId: "turn_resp_k1" });
    expect(terminalsOf(evs, "turn_resp_k1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
  });

  it("a listed built-in call whose run-item never streams stops holding its message at the next response.created, which keeps its own", () => {
    const MSG2 = { type: "message", id: "msg_s2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
    const { evs, r } = run([...rawRound("resp_s1", [WS]), ...rawRound("resp_s2", [MSG2], { id: "msg_s2", delta: "ok" })]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_s1"]);
    expect(terminalsOf(evs, "turn_resp_s1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(idx(evs, "message.end", "id", "msg_turn_resp_s1")).toBeLessThan(idx(evs, "message.start", "id", "msg_turn_resp_s2"));
  });

  it("§10.59 function-call leg: a function_call with no run-item when the next response starts keeps its round open across that response; its tool_output then closes the round in that push — tool.done on the round's turn, message.end, one turn.done{success, U}", () => {
    // In the order @openai/agents delivers them: the raw items, response_done,
    // response.completed (usage UF), then the run-items. The next response's
    // usage UN differs from UF, so the usage check is not vacuous.
    const UF = { input_tokens: 41, output_tokens: 6, total_tokens: 47 };
    const UN = { input_tokens: 5, output_tokens: 2, total_tokens: 7 };
    const FC = { type: "function_call", id: "fc_fn1", call_id: "call_fn1", name: "echo", arguments: "{}", status: "completed" };
    const MSG2 = { type: "message", id: "msg_fn2", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
    const round = (rid: string, item: JsonValue, usage: JsonValue, text?: { id: string; delta: string }): JsonValue[] => [
      rawModel({ type: "response.created", response: { id: rid, model: "gpt-6-sol" }, sequence_number: 0 }),
      rawModel({ type: "response.output_item.added", item, output_index: 0, sequence_number: 1 }),
      ...(text !== undefined ? [rawModel({ type: "response.output_text.delta", item_id: text.id, delta: text.delta, output_index: 0, content_index: 0, sequence_number: 2 })] : []),
      rawModel({ type: "response.output_item.done", item, output_index: 0, sequence_number: 3 }),
      { type: "raw_model_stream_event", data: { type: "response_done", response: { id: rid, output: [item] } } },
      rawModel({ type: "response.completed", response: { id: rid, status: "completed", output: [item], usage } }),
    ];
    const out = runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: { type: "function_call_result", name: "echo", callId: "call_fn1", status: "completed", output: "ok" },
      output: "ok",
    });
    const s = [...round("resp_fn1", FC, UF), ...round("resp_fn2", MSG2, UN, { id: "msg_fn2", delta: "ok" }), out];
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const batches = s.map((e) => n.push(e));
    const all = [...batches.flat(), ...n.flush()];
    const iNext = idx(all, "message.start", "id", "msg_turn_resp_fn2");
    expect(iNext).toBeGreaterThanOrEqual(0);
    expect(terminalsOf(all.slice(0, iNext), "turn_resp_fn1")).toEqual([]);
    const at = batches[s.indexOf(out)] ?? [];
    const iTool = at.findIndex((e) => e.type === "tool.done" && e.toolCallId === "call_fn1");
    const iEnd = at.findIndex((e) => e.type === "message.end" && e.id === "msg_turn_resp_fn1");
    const iDone = at.findIndex((e) => e.type === "turn.done" && e.turnId === "turn_resp_fn1");
    // The next reply's message has begun: the result names the one that holds its call.
    expect(at[iTool]).toMatchObject({ turnId: "turn_resp_fn1", messageId: "msg_turn_resp_fn1" });
    expect(at[iEnd]).toMatchObject({ usage: { inputTokens: 41, outputTokens: 6 } });
    expect(iEnd).toBeGreaterThan(iTool);
    expect(iDone).toBeGreaterThan(iEnd);
    expect(terminalsOf(all, "turn_resp_fn1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, usage: { inputTokens: 46, outputTokens: 8 } }]);
    const r = new Reducer();
    for (const e of all) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.map((m) => m.content.map((b) => b.type))).toEqual([["tool-call", "tool-result"], ["text"]]);
  });

  it("at the next response.created, a round still waiting on a pending result is not released: only its never-streamed listed calls stop being waited for", () => {
    // A defensive feed: 0.18.0 streams a client-executed call's tool_output
    // before the next model call (run.mjs:1935-1951).
    const { evs, r } = run([
      ...rawRound("resp_q1", [SH, WS]),
      calledSh,
      ...rawRound("resp_q2", []),
      shOutput,
      { type: "__host_complete__" },
    ]);
    expect(r.needsResync).toBe(false);
    const done1 = idx(evs, "turn.done", "turnId", "turn_resp_q1");
    expect(done1).toBeGreaterThan(idx(evs, "tool.done", "toolCallId", "call_sh_1"));
    expect(terminalsOf(evs, "turn_resp_q1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
  });

  it("a last round still waiting on a listed built-in call at end of stream is released at flush as turn.abort stream-truncated, its usage on message.end", () => {
    const { evs } = run([...rawRound("resp_f1", [WS])]);
    expect(terminalsOf(evs, "turn_resp_f1")).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }]);
    expect(evs.find((e) => e.type === "message.end" && Reflect.get(e, "id") === "msg_turn_resp_f1")).toMatchObject({ usage: { inputTokens: 10 } });
  });

  it("a round listing a hosted call and a pending function call closes only when both have landed", () => {
    const FC = { type: "function_call", id: "fc_m1", call_id: "call_m1", name: "echo", arguments: "{}", status: "completed" };
    const { evs, r } = run([
      ...rawRound("resp_m1", [FC, WS]),
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "function_call", id: "fc_m1", callId: "call_m1", name: "echo", arguments: "{}" } }),
      calledWs,
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_m1", status: "completed", output: "ok" },
        output: "ok",
      }),
      { type: "__host_complete__" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_m1"]);
    const done = idx(evs, "turn.done", "turnId", "turn_resp_m1");
    expect(done).toBeGreaterThan(idx(evs, "tool.done", "toolCallId", "call_m1"));
    expect(done).toBeGreaterThan(idx(evs, "tool.done", "toolCallId", "ws_1"));
    expect(terminalsOf(evs, "turn_resp_m1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
  });

  it("a built-in run-item that lands while its response is open joins that response, and the terminal does not wait for it again", () => {
    const { evs, r } = run([
      rawModel({ type: "response.created", response: { id: "resp_e1", model: "gpt-6-sol" } }),
      calledWs,
      rawModel({ type: "response.completed", response: { id: "resp_e1", status: "completed", output: [WS], usage: U } }),
      { type: "__host_complete__" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_e1"]);
    expect(terminalsOf(evs, "turn_resp_e1")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
  });

  it("in the order the SDK streams it, a web-search round's url_citation annotations ride the answer's text.end, not ext.openai.late-citations", () => {
    const ann = [{ type: "url_citation", url: "https://example.com/w", title: "W", start_index: 0, end_index: 4 }];
    const cited = citedMessage("msg_b1", "done", ann);
    const { evs, r } = run([
      ...rawRound("resp_n1", [WS, cited.raw], { id: "msg_b1", delta: "done" }),
      calledWs,
      runItem("message_output_created", { type: "message_output_item", rawItem: cited.converted }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(evs.filter((e) => e.type === "ext.openai.late-citations")).toEqual([]);
    expect(idx(evs, "text.end", "id", "msg_b1")).toBeLessThan(idx(evs, "turn.done", "turnId", "turn_resp_n1"));
    const text = r.result().messages.find((m) => m.id === "msg_turn_resp_n1")?.content.find((b) => b.type === "text");
    expect(text).toMatchObject({ text: "done", citations: [{ url: "https://example.com/w" }] });
  });

  it("a function-call-deferred round's citations ride the answer's text.end when its message run-item lands before the tool result", () => {
    const ann = [{ type: "url_citation", url: "https://example.com/f", title: "F", start_index: 0, end_index: 2 }];
    const FC = { type: "function_call", id: "fc_n2", call_id: "call_n2", name: "echo", arguments: "{}", status: "completed" };
    const cited = citedMessage("msg_n2", "ok", ann);
    const { evs, r } = run([
      rawModel({ type: "response.created", response: { id: "resp_n2", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_n2", delta: "ok" }),
      rawModel({ type: "response.output_item.added", item: { ...FC, arguments: "" }, output_index: 1 }),
      rawModel({ type: "response.completed", response: { id: "resp_n2", status: "completed", output: [cited.raw, FC], usage: U } }),
      runItem("message_output_created", { type: "message_output_item", rawItem: cited.converted }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_n2", status: "completed", output: "ok" },
        output: "ok",
      }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(evs.filter((e) => e.type === "ext.openai.late-citations")).toEqual([]);
    const text = r.result().messages.find((m) => m.id === "msg_turn_resp_n2")?.content.find((b) => b.type === "text");
    expect(text).toMatchObject({ citations: [{ url: "https://example.com/f" }] });
  });

  it("a stashed text block's late phase marker and its citations both ride its text.end", () => {
    const ann = [{ type: "url_citation", url: "https://example.com/q", title: "Q", start_index: 0, end_index: 4 }];
    const plain = citedMessage("msg_n4", "done", ann);
    const late = citedMessage("msg_n4", "done", ann, { phase: "final_answer" });
    const { evs, r } = run([
      ...rawRound("resp_n4", [WS, plain.raw], { id: "msg_n4", delta: "done" }),
      calledWs,
      runItem("message_output_created", { type: "message_output_item", rawItem: late.converted }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(evs.find((e) => e.type === "text.end" && Reflect.get(e, "id") === "msg_n4")).toMatchObject({
      citations: [{ url: "https://example.com/q" }],
      providerMetadata: { phase: "final_answer" },
    });
    expect(evs.filter((e) => e.type === "ext.openai.late-citations" || e.type === "ext.openai.late-phase")).toEqual([]);
  });

  it("a message run-item that lands while its response is open is not waited for again when the terminal lists it beside a built-in call", () => {
    // A defensive feed: 0.18.0 streams a response's run-items only after its
    // raw stream (run.mjs:1929-1935), so this order does not occur there.
    const { evs, r } = run([
      rawModel({ type: "response.created", response: { id: "resp_n5", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_b1", delta: "done" }),
      runItem("message_output_created", { type: "message_output_item", rawItem: MSG }),
      rawModel({ type: "response.completed", response: { id: "resp_n5", status: "completed", output: [WS, MSG], usage: U } }),
      calledWs,
    ]);
    expect(r.needsResync).toBe(false);
    expect(terminalsOf(evs, "turn_resp_n5")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
  });

  it("an id-less message's annotations under providerData ride ext.openai.late-citations beside its message", () => {
    const ann = [{ type: "url_citation", url: "https://example.com/i", title: "I", start_index: 0, end_index: 2 }];
    const idless = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "fallback", providerData: { annotations: ann } }] };
    const { evs } = run([
      rawModel({ type: "response.created", response: { id: "resp_il", model: "gpt-6-sol" } }),
      rawModel({ type: "response.completed", response: { id: "resp_il", status: "completed", output: [], usage: U } }),
      runItem("message_output_created", { type: "message_output_item", rawItem: idless }),
    ]);
    expect(evs.filter((e) => e.type === "text.delta")).toMatchObject([{ delta: "fallback" }]);
    expect(evs.filter((e) => e.type === "ext.openai.late-citations")).toMatchObject([{ annotations: ann }]);
  });

  it("a message whose round closes with its response has its url citation on the text, and the other annotation on ext.openai.late-citations", () => {
    const ann: JsonValue[] = [
      { type: "url_citation", url: "https://example.com/p", title: "P", start_index: 0, end_index: 2 },
      { type: "file_citation", file_id: "file_p", filename: "p.md", index: 1 },
    ];
    const cited = citedMessage("msg_n3", "hi", ann);
    const { evs, r } = run([
      rawModel({ type: "response.created", response: { id: "resp_n3", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_n3", delta: "hi" }),
      rawModel({ type: "response.completed", response: { id: "resp_n3", status: "completed", output: [cited.raw], usage: U } }),
      runItem("message_output_created", { type: "message_output_item", rawItem: cited.converted }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(evs.filter((e) => e.type === "ext.openai.late-citations")).toMatchObject([{ itemId: "msg_n3", annotations: [ann[1]] }]);
    expect(evs.filter((e) => e.type === "text.end")).toMatchObject([{ citations: [{ kind: "url", url: "https://example.com/p", title: "P", citedText: "hi" }] }]);
  });

  it("in the order the SDK streams it, a resumed invoke's leading approval answers close their requests, ok and denied, in turn_<stem>_c<mark of first request id>, and the resumed response's message.start keeps its model; each invoke and the pair fold clean", () => {
    const first = createOpenaiNormalizer({ invokeId: "inv1" });
    const invoke1 = [
      ...rawRound("resp_p1", [request("mcpr_1"), request("mcpr_2")]),
      calledRequest("mcpr_1"),
      approvalRequested("mcpr_1"),
      calledRequest("mcpr_2"),
      approvalRequested("mcpr_2"),
    ].flatMap((e) => first.push(e)).concat(first.flush());
    const second = createOpenaiNormalizer({ invokeId: "inv2" });
    const invoke2 = [answer("mcpr_1", true), answer("mcpr_2", false), ...rawRound("resp_p2", [MCP]), calledMcp, { type: "__host_complete__" }]
      .flatMap((e) => second.push(e))
      .concat(second.flush());
    const first1 = new Reducer();
    for (const ev of invoke1) first1.push(ev);
    expect(first1.needsResync).toBe(false);
    const alone = new Reducer();
    for (const ev of invoke2) alone.push(ev);
    expect(alone.needsResync).toBe(false);
    const both = new Reducer();
    for (const ev of [...invoke1, ...invoke2]) both.push(ev);
    expect(both.needsResync).toBe(false);
    expect(turnIds(invoke2)).toEqual(["turn_inv2_c730afcbf"]);
    // The answers open no tool.start and mint no id of their own.
    expect(invoke2.filter((e) => e.type === "tool.start").map((e) => Reflect.get(e, "toolCallId"))).toEqual(["mcp_1"]);
    for (const e of invoke2) expect(JSON.stringify(e)).not.toContain("approval-response");
    expect(invoke2.filter((e) => e.type === "tool.done" && String(Reflect.get(e, "toolCallId")).startsWith("mcpr_"))).toMatchObject([
      { toolCallId: "mcpr_1", outcome: "ok", turnId: "turn_inv2_c730afcbf" },
      { toolCallId: "mcpr_2", outcome: "denied", turnId: "turn_inv2_c730afcbf" },
    ]);
    const starts = invoke2.filter((e) => e.type === "message.start" && Reflect.get(e, "role") === "assistant");
    expect(starts.map((e) => ({ id: Reflect.get(e, "id"), model: Reflect.get(e, "model") }))).toEqual([{ id: "msg_turn_inv2_c730afcbf", model: "gpt-6-sol" }]);
    expect(invoke2.find((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === "mcp_1")).toMatchObject({
      messageId: "msg_turn_inv2_c730afcbf",
      name: "ask_question",
    });
    const fold = alone.result().messages;
    expect(fold.find((m) => m.id === "msg_turn_inv2_c730afcbf")?.content.map((b) => Reflect.get(b, "toolCallId"))).toContain("mcp_1");
    expect(terminalsOf(invoke2, "turn_inv2_c730afcbf")).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    // Invoke 1 flushed paused naming both asks; the pair's record keeps both results.
    expect(terminalsOf(invoke1, "turn_resp_p1")).toMatchObject([{ type: "turn.done", outcome: { type: "paused" } }]);
    const results = both
      .result()
      .messages.flatMap((m) => m.content)
      .filter((b) => b.type === "tool-result")
      .map((b) => Reflect.get(b, "toolCallId"));
    expect(results).toEqual(expect.arrayContaining(["mcpr_1", "mcpr_2"]));
  });

  it("in the order the SDK streams it, each answer's url citations land on its own message's text block, in their wire order", () => {
    const a1 = { type: "url_citation", url: "https://example.com/1", title: "1", start_index: 0, end_index: 2 };
    const a2 = { type: "url_citation", url: "https://example.com/2", title: "2", start_index: 3, end_index: 5 };
    const a3 = { type: "url_citation", url: "https://example.com/3", title: "3", start_index: 0, end_index: 3 };
    const x = citedMessage("msg_mx", "ab cd", [a1, a2]);
    const y = citedMessage("msg_my", "efg", [a3]);
    const { evs, r } = run([
      rawModel({ type: "response.created", response: { id: "resp_m2", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_mx", delta: "ab cd" }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_my", delta: "efg" }),
      rawModel({ type: "response.completed", response: { id: "resp_m2", status: "completed", output: [WS, x.raw, y.raw], usage: U } }),
      calledWs,
      runItem("message_output_created", { type: "message_output_item", rawItem: x.converted }),
      runItem("message_output_created", { type: "message_output_item", rawItem: y.converted }),
    ]);
    expect(r.needsResync).toBe(false);
    const end = (id: string) => evs.find((e) => e.type === "text.end" && Reflect.get(e, "id") === id);
    expect(end("msg_mx")).toMatchObject({ citations: [{ url: "https://example.com/1", citedText: "ab" }, { url: "https://example.com/2", citedText: "cd" }] });
    expect(end("msg_my")).toMatchObject({ citations: [{ url: "https://example.com/3" }] });
    expect(Reflect.get(end("msg_my") ?? {}, "citations")).toHaveLength(1);
  });

  it("in the order the SDK streams it, a held round's url citations ride its text.end, and its other annotations ride ext.openai.late-citations", () => {
    const url = { type: "url_citation", url: "https://example.com/u", title: "U", start_index: 0, end_index: 4 };
    const file = { type: "file_citation", file_id: "file_1", filename: "notes.md", index: 2 };
    const container = { type: "container_file_citation", container_id: "cntr_1", file_id: "cfile_1", filename: "out.csv", start_index: 0, end_index: 4 };
    const cited = citedMessage("msg_mf", "done", [url, file, container]);
    const { evs, r } = run([
      ...rawRound("resp_mf", [WS, cited.raw], { id: "msg_mf", delta: "done" }),
      calledWs,
      runItem("message_output_created", { type: "message_output_item", rawItem: cited.converted }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(evs.find((e) => e.type === "text.end" && Reflect.get(e, "id") === "msg_mf")).toMatchObject({
      citations: [{ url: "https://example.com/u" }, { kind: "offset", startIndex: 0, endIndex: 4, citedText: "done", title: "out.csv", sourceIds: ["cfile_1"] }],
    });
    expect(evs.filter((e) => e.type === "ext.openai.late-citations")).toMatchObject([{ itemId: "msg_mf", annotations: [file, container] }]);
    // The stored turn names both files.
    expect(r.result().turns[0]).toMatchObject({ sourceIds: ["file_1", "cfile_1"], sources: [{ source: { type: "document", filename: "notes.md" } }, { source: { type: "document", filename: "out.csv" } }] });
  });

  it("a message run-item that lands while its response is open puts its url citations on text.end and its other annotations on ext.openai.late-citations", () => {
    // A defensive feed (see the leg above on 0.18.0's run-item order).
    const url = { type: "url_citation", url: "https://example.com/v", title: "V", start_index: 0, end_index: 2 };
    const file = { type: "file_path", file_id: "file_2", index: 1 };
    const cited = citedMessage("msg_lv", "ok", [url, file]);
    const { evs } = run([
      rawModel({ type: "response.created", response: { id: "resp_lv2", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_lv", delta: "ok" }),
      runItem("message_output_created", { type: "message_output_item", rawItem: cited.converted }),
      rawModel({ type: "response.completed", response: { id: "resp_lv2", status: "completed", output: [cited.raw], usage: U } }),
    ]);
    const endIdx = idx(evs, "text.end", "id", "msg_lv");
    expect(evs[endIdx]).toMatchObject({ citations: [{ url: "https://example.com/v" }] });
    const ext = evs.findIndex((e) => e.type === "ext.openai.late-citations");
    expect(evs[ext]).toMatchObject({ itemId: "msg_lv", annotations: [file] });
    expect(ext).toBeGreaterThan(endIdx);
  });

  it("at flush, a held content_filter round that lists a built-in call closes with its own error turn.done, not turn.abort", () => {
    const { evs } = run([
      rawModel({ type: "response.created", response: { id: "resp_cf", model: "gpt-6-sol" } }),
      rawModel({ type: "response.incomplete", response: { id: "resp_cf", status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [WS], usage: U } }),
    ]);
    expect(terminalsOf(evs, "turn_resp_cf")).toMatchObject([
      { type: "turn.done", outcome: { type: "error" }, finishReason: "safety_blocked", safety: [{ category: "content_filter", blocked: true }] },
    ]);
  });

  it("in the order the SDK streams it, on a resume that also approved a function call, the function's result leads and opens turn_<stem>_c<mark of its callId>, the answer closes its request in that turn, and the resumed response keeps its model", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv2" });
    const evs = [
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "lookup", callId: "call_x1", status: "completed", output: "found" },
        output: "found",
      }),
      answer("mcpr_x1", true),
      ...rawRound("resp_x2", [MCP]),
      calledMcp,
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_inv2_ca1aa6fed"]);
    expect(evs.find((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "mcpr_x1")).toMatchObject({ outcome: "ok", turnId: "turn_inv2_ca1aa6fed" });
    expect(evs.filter((e) => e.type === "tool.start").map((e) => Reflect.get(e, "toolCallId"))).toEqual(["mcp_1"]);
    expect(evs.find((e) => e.type === "message.start" && Reflect.get(e, "id") === "msg_turn_inv2_ca1aa6fed")).toMatchObject({ model: "gpt-6-sol" });
  });

  it("a late hosted call streamed after the same round's handoff_requested closes in its own round, not the transfer's nested turn", () => {
    const TR = { type: "function_call", id: "fc_h1", call_id: "call_h1", name: "transfer_to_billing", arguments: "{}", status: "completed" };
    const { evs } = run([
      rawModel({ type: "response.created", response: { id: "resp_h1", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_item.added", item: { ...TR, arguments: "" }, output_index: 0 }),
      rawModel({ type: "response.completed", response: { id: "resp_h1", status: "completed", output: [TR, WS], usage: U } }),
      runItem("handoff_requested", {
        type: "handoff_call_item",
        rawItem: { type: "function_call", name: "transfer_to_billing", callId: "call_h1", arguments: "{}", id: "fc_h1" },
        agent: { name: "triage" },
      }),
      calledWs,
    ]);
    expect(evs.find((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === "ws_1")).toMatchObject({ turnId: "turn_resp_h1" });
    expect(evs.find((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "ws_1")).toMatchObject({ turnId: "turn_resp_h1" });
  });

  it("a late built-in run-item its terminal did not list still attaches to the invoke's last round while that round's close is deferred", () => {
    const FC = { type: "function_call", id: "fc_u1", call_id: "call_u1", name: "echo", arguments: "{}", status: "completed" };
    const { evs, r } = run([
      rawModel({ type: "response.created", response: { id: "resp_u1", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_item.added", item: { ...FC, arguments: "" }, output_index: 0 }),
      rawModel({ type: "response.completed", response: { id: "resp_u1", status: "completed", output: [FC], usage: U } }),
      calledWs,
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_u1", status: "completed", output: "ok" },
        output: "ok",
      }),
      { type: "__host_complete__" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnIds(evs)).toEqual(["turn_resp_u1"]);
    expect(evs.find((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === "ws_1")).toMatchObject({ turnId: "turn_resp_u1" });
    expect(idx(evs, "turn.done", "turnId", "turn_resp_u1")).toBeGreaterThan(idx(evs, "tool.done", "toolCallId", "call_u1"));
  });
});

describe("createOpenaiNormalizer — hosted call inputs and results", () => {
  // agents-openai's converter keeps a hosted item's inputs, status and error
  // in `providerData` (openaiResponsesConverter.mjs: the mcp_call,
  // mcp_approval_request and mcp_list_tools arms, and the
  // web_search/file_search/image_generation/code_interpreter arm), and puts
  // an image_generation result in `output`. Fed in the order the SDK streams
  // it: response.completed listing the call, then its tool_called.
  const U = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
  function hostedRound(raw: { [k: string]: JsonValue }, rawItem: { [k: string]: JsonValue }): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv1", carryToolList: true });
    return [
      rawModel({ type: "response.created", response: { id: "resp_hc", model: "gpt-6-sol" } }),
      rawModel({ type: "response.completed", response: { id: "resp_hc", status: "completed", output: [raw], usage: U } }),
      runItem("tool_called", { type: "tool_call_item", rawItem }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
  }
  const first = (evs: AgEvent[], type: string) => evs.find((e) => e.type === type);
  const MCP_RAW = { type: "mcp_call", id: "mcp_1", server_label: "deepwiki", name: "ask_question", arguments: '{"q":"a"}', output: "answer", error: null };
  const mcpItem = (over: { [k: string]: JsonValue } = {}): { [k: string]: JsonValue } => {
    // The converter keeps `output` only when the item has one (`output: outputData ?? undefined`).
    const { output, ...providerData } = { ...MCP_RAW, ...over };
    return { type: "hosted_tool_call", id: "mcp_1", name: "mcp_call", status: "completed", ...(typeof output === "string" ? { output } : {}), providerData };
  };

  it("in the order the SDK streams it, a hosted mcp_call carries its arguments as tool.args.assembled and its server_label as tool.start.serverName", () => {
    const evs = hostedRound(MCP_RAW, mcpItem());
    expect(first(evs, "tool.start")).toMatchObject({ toolCallId: "mcp_1", name: "ask_question", serverName: "deepwiki", providerExecuted: true });
    expect(first(evs, "tool.args.assembled")).toMatchObject({ input: { q: "a" } });
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "text", text: "answer" }] });
  });

  it("an mcp_call whose status is failed, or which carries an error, closes with outcome error, its error's type and code, and a fixed text or the tool's own answer", () => {
    // openai-node 7.22.0 McpToolCallError: {code, message, type} or {content, type}.
    const protocolError = { type: "mcp_protocol_error", code: -32000, message: "server unreachable" };
    const failed = hostedRound({ ...MCP_RAW, status: "failed", error: protocolError }, mcpItem({ status: "failed", error: protocolError, output: null }));
    expect(first(failed, "tool.done")).toMatchObject({
      outcome: "error",
      isError: true,
      errorText: TOOL_FAILED,
      errorCode: "mcp_protocol_error",
    });
    expect(Reflect.get(first(failed, "tool.done") ?? {}, "providerMetadata")).toEqual({ status: "failed", error: { type: "mcp_protocol_error", code: -32000, message: "The tool call failed. Details are not shown." } });
    const execError = { type: "mcp_tool_execution_error", content: [{ type: "text", text: "bad arguments" }] };
    const errored = hostedRound({ ...MCP_RAW, error: execError }, mcpItem({ error: execError, output: null }));
    expect(first(errored, "tool.done")).toMatchObject({
      outcome: "error",
      isError: true,
      errorCode: "mcp_tool_execution_error",
      errorText: "bad arguments",
      providerMetadata: { error: { type: "mcp_tool_execution_error" } },
    });
    const statusOnly = hostedRound({ ...MCP_RAW, status: "failed" }, mcpItem({ status: "failed", output: null }));
    expect(first(statusOnly, "tool.done")).toMatchObject({ outcome: "error", isError: true });
  });

  it("a web_search call carries its action without sources as its arguments, and its sources as a data block result", () => {
    const action = { type: "search", query: "weather", sources: [{ type: "url", url: "https://example.com/w" }] };
    const evs = hostedRound(
      { type: "web_search_call", id: "ws_1", status: "completed", action },
      { type: "hosted_tool_call", id: "ws_1", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", id: "ws_1", action } },
    );
    expect(first(evs, "tool.args.assembled")).toMatchObject({ input: { type: "search", query: "weather" } });
    expect(JSON.stringify(first(evs, "tool.args.assembled"))).not.toContain("sources");
    expect(first(evs, "tool.done")).toMatchObject({
      outcome: "ok",
      content: [{ type: "data", name: "web_search_sources", data: [{ type: "url", url: "https://example.com/w" }] }],
    });
    // A web search's own fields are args and result, never tool.done providerMetadata.
    expect(first(evs, "tool.done")).not.toHaveProperty("providerMetadata");
  });

  it("each page that a web search read is a source of the turn, once, live and stored", () => {
    const page = (url: string | number) => ({ type: "url", url });
    const action = { type: "search", query: "w", sources: [page("https://example.com/w"), page("https://example.com/w"), page("http://b.example/?a=1#c"), { type: "api", name: "oai-weather" }, page("https://ann:pw@c.example/"), page("javascript:alert(1)"), page("no address"), page(7), null] };
    const evs = hostedRound(
      { type: "web_search_call", id: "ws_1", status: "completed", action },
      { type: "hosted_tool_call", id: "ws_1", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", id: "ws_1", action } },
    );
    // One with a login is in the search's data only, without it.
    const urls = ["https://example.com/w", "http://b.example/?a=1#c"];
    expect(evs.flatMap((e) => (e.type === "source" ? [[e.sourceId, e.source]] : []))).toEqual(urls.map((url) => [url, { url }]));
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns[0]).toMatchObject({ sourceIds: urls, sources: urls.map((url) => ({ source: { url } })) });
  });

  it("a hosted call whose native status is incomplete closes with outcome error, as an incomplete shell or function result does", () => {
    const fs = hostedRound(
      { type: "file_search_call", id: "fs_9", status: "incomplete", queries: ["x"] },
      { type: "hosted_tool_call", id: "fs_9", name: "file_search_call", status: "incomplete", providerData: { type: "file_search_call", id: "fs_9", queries: ["x"] } },
    );
    expect(first(fs, "tool.done")).toMatchObject({ outcome: "error", isError: true, providerMetadata: { status: "incomplete" } });
    const mcp = hostedRound({ ...MCP_RAW, status: "incomplete" }, mcpItem({ status: "incomplete", output: null }));
    expect(first(mcp, "tool.done")).toMatchObject({ outcome: "error", isError: true, providerMetadata: { status: "incomplete" } });
  });

  it("a web_search call keeps its input whatever an own __proto__ key of its action holds, and the key is not carried", () => {
    for (const value of ['["BAD"]', "[]", '{"BAD":1}', "null", "7"]) {
      const action: JsonValue = JSON.parse(`{"type":"search","__proto__":${value},"query":"q"}`);
      const n = createOpenaiNormalizer({ invokeId: "inv_p" });
      const item = { type: "hosted_tool_call", id: "ws_p", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", action } };
      const evs = [...n.push(runItem("tool_called", { type: "tool_call_item", rawItem: item })), ...n.flush()];
      const inputs = evs.flatMap((ev) => (ev.type === "tool.args.assembled" ? [ev.input] : []));
      expect(inputs).toEqual([{ type: "search", query: "q" }]);
      expect(Object.getPrototypeOf(inputs[0])).toBe(Object.prototype);
      expect(evs.some((ev) => ev.type === "error")).toBe(false);
      expect(JSON.stringify(evs)).not.toMatch(/BAD|__proto__/);
    }
  });

  it("a hosted call whose native status is failed closes with outcome error", () => {
    const evs = hostedRound(
      { type: "web_search_call", id: "ws_2", status: "failed", action: { type: "search", query: "x" } },
      { type: "hosted_tool_call", id: "ws_2", name: "web_search_call", status: "failed", providerData: { type: "web_search_call", id: "ws_2", action: { type: "search", query: "x" } } },
    );
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "error", isError: true });
  });

  it("an mcp_list_tools string error closes with outcome error and the fixed errorText alone", () => {
    const evs = hostedRound(
      { type: "mcp_list_tools", id: "mcpl_2", server_label: "deepwiki", tools: [], error: "listing failed" },
      { type: "hosted_tool_call", id: "mcpl_2", name: "mcp_list_tools", status: "completed", providerData: { type: "mcp_list_tools", id: "mcpl_2", server_label: "deepwiki", tools: [], error: "listing failed" } },
    );
    const done = first(evs, "tool.done");
    expect(done).toMatchObject({ outcome: "error", isError: true, errorText: TOOL_FAILED });
    expect(done).not.toHaveProperty("errorCode");
    expect(done).not.toHaveProperty("providerMetadata");
  });

  it("a hosted call with a non-terminal status closes ok and carries that status as tool.done providerMetadata.status", () => {
    const evs = hostedRound(
      { type: "code_interpreter_call", id: "ci_9", status: "interpreting", code: "1", container_id: "cntr_9", outputs: null },
      { type: "hosted_tool_call", id: "ci_9", name: "code_interpreter_call", status: "interpreting", providerData: { type: "code_interpreter_call", id: "ci_9", code: "1", container_id: "cntr_9", outputs: null } },
    );
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "ok", providerMetadata: { status: "interpreting" } });
  });

  it("an image_generation result's output_format decides its media type and rides tool.done providerMetadata", () => {
    const webp = "UklGRlYAAABXRUJQVlA4";
    const evs = hostedRound(
      { type: "image_generation_call", id: "ig_2", status: "completed", result: webp, output_format: "webp" },
      { type: "hosted_tool_call", id: "ig_2", name: "image_generation_call", status: "completed", output: webp, providerData: { type: "image_generation_call", id: "ig_2", output_format: "webp" } },
    );
    expect(first(evs, "tool.done")).toMatchObject({
      content: [{ type: "image", source: { type: "base64", mediaType: "image/webp", data: webp } }],
      providerMetadata: { output_format: "webp" },
    });
  });

  it("a failed image_generation call's error object closes with outcome error, a fixed errorText, its type as errorCode, and its codes in providerMetadata", () => {
    const error = { code: "moderation_blocked", message: "Image request was rejected.", param: null, type: "image_generation_user_error", moderation_details: { categories: ["violence"], moderation_stage: "input" } };
    const evs = hostedRound(
      { type: "image_generation_call", id: "ig_3", status: "failed", result: null, error },
      { type: "hosted_tool_call", id: "ig_3", name: "image_generation_call", status: "failed", providerData: { type: "image_generation_call", id: "ig_3", error } },
    );
    const done = first(evs, "tool.done");
    expect(done).toMatchObject({ outcome: "error", isError: true, errorText: TOOL_FAILED, errorCode: "image_generation_user_error", content: [] });
    expect(Reflect.get(done ?? {}, "providerMetadata")).toEqual({ status: "failed", error: { code: "moderation_blocked", type: "image_generation_user_error", message: "The tool call failed. Details are not shown." } });
  });

  it("an image_generation result lands as an image block, not text", () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";
    const fields = { revised_prompt: "a red cube", size: "1024x1024", quality: "high", background: "opaque", action: "generate" };
    const evs = hostedRound(
      { type: "image_generation_call", id: "ig_1", status: "completed", result: png, ...fields, output_format: null },
      { type: "hosted_tool_call", id: "ig_1", name: "image_generation_call", status: "completed", output: png, providerData: { type: "image_generation_call", id: "ig_1", ...fields, output_format: null } },
    );
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "image", source: { type: "base64", mediaType: "image/png", data: png } }] });
    // Its own fields ride tool.done providerMetadata; a null field is no field.
    expect(Reflect.get(first(evs, "tool.done") ?? {}, "providerMetadata")).toEqual(fields);
    expect(JSON.stringify(first(evs, "tool.done"))).not.toContain('"type":"text"');
  });

  it("an image_generation result that nothing names as a picture stays a file block", () => {
    const evs = hostedRound(
      { type: "image_generation_call", id: "ig_4", status: "completed", result: "AAAA" },
      { type: "hosted_tool_call", id: "ig_4", name: "image_generation_call", status: "completed", output: "AAAA", providerData: { type: "image_generation_call", id: "ig_4" } },
    );
    expect(first(evs, "tool.done")).toMatchObject({ content: [{ type: "file", source: { type: "base64", mediaType: "application/octet-stream", data: "AAAA" } }] });
  });

  it("an mcp_list_tools listing lands as structured data content, with its server_label as serverName", () => {
    const tools = [{ name: "ask_question", input_schema: { type: "object" } }];
    const evs = hostedRound(
      { type: "mcp_list_tools", id: "mcpl_1", server_label: "deepwiki", tools },
      { type: "hosted_tool_call", id: "mcpl_1", name: "mcp_list_tools", status: "completed", providerData: { type: "mcp_list_tools", id: "mcpl_1", server_label: "deepwiki", tools } },
    );
    expect(first(evs, "tool.start")).toMatchObject({ serverName: "deepwiki" });
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "data", name: "mcp_list_tools", data: tools }] });
  });

  it("a file_search call carries its queries as its arguments and its results as a data block result", () => {
    const results = [{ file_id: "file_1", filename: "notes.md", score: 0.9, text: "the answer" }];
    const evs = hostedRound(
      { type: "file_search_call", id: "fs_1", status: "completed", queries: ["answer"], results },
      { type: "hosted_tool_call", id: "fs_1", name: "file_search_call", status: "completed", providerData: { type: "file_search_call", id: "fs_1", queries: ["answer"], results } },
    );
    expect(first(evs, "tool.args.assembled")).toMatchObject({ input: { queries: ["answer"] } });
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "data", name: "file_search_results", data: results }] });
  });

  it("a code_interpreter call carries its code and container as its arguments and what it gave as text and pictures, in their order", () => {
    const outputs: JsonValue[] = [
      { type: "logs", logs: "42\n" },
      { type: "image", url: "https://example.com/plot.png" },
    ];
    const evs = hostedRound(
      { type: "code_interpreter_call", id: "ci_1", status: "completed", code: "print(6*7)", container_id: "cntr_1", outputs },
      {
        type: "hosted_tool_call",
        id: "ci_1",
        name: "code_interpreter_call",
        status: "completed",
        providerData: { type: "code_interpreter_call", id: "ci_1", code: "print(6*7)", container_id: "cntr_1", outputs },
      },
    );
    expect(first(evs, "tool.args.assembled")).toMatchObject({ input: { code: "print(6*7)", container_id: "cntr_1" } });
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "text", text: "42\n" }, { type: "image", source: { type: "url", url: "https://example.com/plot.png" } }] });
  });

  it("an output of a code_interpreter call that can't be read leaves a notice, and the others stay", () => {
    const outputs: JsonValue[] = [{ type: "logs", logs: "" }, { type: "later", x: 1 }, { type: "logs", logs: 5 }, { type: "image" }, { type: "image", url: "javascript:x" }, { type: "image", url: "file:///a.png" }, { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" }, { type: "logs", logs: "a" }];
    const evs = hostedRound(
      { type: "code_interpreter_call", id: "ci_2", status: "completed", code: "c", container_id: "k", outputs },
      { type: "hosted_tool_call", id: "ci_2", name: "code_interpreter_call", status: "completed", providerData: { type: "code_interpreter_call", id: "ci_2", code: "c", container_id: "k", outputs } },
    );
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "image", source: { type: "base64", mediaType: "image/png", data: "iVBORw0KGgo=" } }, { type: "text", text: "a" }] });
    const unread = evs.filter((e) => e.type === "ext.openai.unparsed");
    expect(unread).toMatchObject([{ unit: "member", reason: "unknown", name: "x" }, { unit: "part", reason: "unknown", name: "later" }, { unit: "part", reason: "malformed", name: "logs" }, { unit: "part", reason: "malformed", name: "image" }, { unit: "part", reason: "malformed", name: "image" }, { unit: "part", reason: "malformed", name: "image" }]);
    expect(JSON.stringify(evs)).not.toMatch(/javascript:|file:/);
  });

  it("nothing in the list of outputs goes without a sign", () => {
    const outputs: JsonValue[] = [7, null, "s", [], { type: "logs", logs: "a", url: "https://a.example/p.png" }];
    const evs = hostedRound(
      { type: "code_interpreter_call", id: "ci_3", status: "completed", code: "c", container_id: "k", outputs },
      { type: "hosted_tool_call", id: "ci_3", name: "code_interpreter_call", status: "completed", providerData: { type: "code_interpreter_call", id: "ci_3", code: "c", container_id: "k", outputs } },
    );
    expect(first(evs, "tool.done")).toMatchObject({ content: [{ type: "text", text: "a" }] });
    const unread = evs.filter((e) => e.type === "ext.openai.unparsed");
    expect(unread.map((e) => [Reflect.get(e, "unit"), Reflect.get(e, "reason"), Reflect.get(e, "name")])).toEqual([...Array<unknown>(4).fill(["part", "malformed", undefined]), ["member", "unplaced", "url"]]);
  });

  it("an MCP call and an MCP approval request name the MCP tool (providerData.name) in tool.start, with the item's type in providerMetadata", () => {
    const call = first(hostedRound(MCP_RAW, mcpItem()), "tool.start");
    expect(call).toMatchObject({ name: "ask_question", serverName: "deepwiki", providerMetadata: { type: "mcp_call" } });
    expect(JSON.stringify(call)).not.toContain("mcpToolName");
    const req = { type: "mcp_approval_request", id: "mcpr_9", server_label: "deepwiki", name: "ask_question", arguments: "{}" };
    const evs = hostedRound(req, { type: "hosted_tool_call", id: "mcpr_9", name: "mcp_approval_request", status: "completed", providerData: { ...req } });
    expect(first(evs, "tool.start")).toMatchObject({ name: "ask_question", serverName: "deepwiki", providerMetadata: { type: "mcp_approval_request" } });
    const ws = hostedRound(
      { type: "web_search_call", id: "ws_9", status: "completed", action: { type: "search", query: "x" } },
      { type: "hosted_tool_call", id: "ws_9", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", id: "ws_9", action: { type: "search", query: "x" } } },
    );
    expect(first(ws, "tool.start")).not.toHaveProperty("providerMetadata");
  });

  it("an mcp_call an approval gated names that request as tool.start providerMetadata.approval_request_id", () => {
    const evs = hostedRound({ ...MCP_RAW, approval_request_id: "mcpr_7" }, mcpItem({ approval_request_id: "mcpr_7" }));
    expect(first(evs, "tool.start")).toMatchObject({ name: "ask_question", providerMetadata: { type: "mcp_call", approval_request_id: "mcpr_7" } });
  });

  it("an mcp_approval_request carries the request's arguments and server_label on its tool.start and stays pending: no tool.done", () => {
    const req = { type: "mcp_approval_request", id: "mcpr_1", server_label: "deepwiki", name: "ask_question", arguments: '{"q":"a"}' };
    const evs = hostedRound(req, { type: "hosted_tool_call", id: "mcpr_1", name: "mcp_approval_request", status: "completed", providerData: { ...req } });
    expect(first(evs, "tool.start")).toMatchObject({ toolCallId: "mcpr_1", serverName: "deepwiki", providerExecuted: true });
    expect(first(evs, "tool.args.assembled")).toMatchObject({ input: { q: "a" } });
    expect(first(evs, "tool.done")).toBeUndefined();
  });

  it("an mcp_call with a non-null providerData.error closes with outcome error, an object or an empty string, with no status", () => {
    const execError = { type: "mcp_tool_execution_error", content: [{ type: "text", text: "bad arguments" }] };
    for (const [error, carried] of [[execError, { type: "mcp_tool_execution_error" }], ["", ""]] as const) {
      // MCP_RAW carries no status.
      const evs = hostedRound({ ...MCP_RAW, error, output: null }, mcpItem({ error, output: null }));
      const dones = evs.filter((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "mcp_1");
      expect(dones).toHaveLength(1);
      expect(dones[0]).toMatchObject({ outcome: "error", isError: true, providerMetadata: { error: carried } });
    }
    // A null error is no error.
    expect(first(hostedRound(MCP_RAW, mcpItem()), "tool.done")).toMatchObject({ outcome: "ok" });
  });

  it("an mcp_call recognised by providerData.type alone reads its status from providerData", () => {
    const evs = hostedRound(
      { ...MCP_RAW, status: "failed", output: null },
      { type: "hosted_tool_call", id: "mcp_1", name: "hosted_mcp", status: "completed", providerData: { ...MCP_RAW, status: "failed", output: null } },
    );
    expect(first(evs, "tool.start")).toMatchObject({ name: "ask_question", providerMetadata: { type: "mcp_call" } });
    expect(first(evs, "tool.done")).toMatchObject({ outcome: "error", isError: true, providerMetadata: { status: "failed" } });
  });

  it("a rejected approval answer's reason rides its tool.done providerMetadata.reason", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv2" });
    const evs = n
      .push(
        runItem("tool_called", {
          type: "tool_call_item",
          rawItem: { type: "hosted_tool_call", name: "mcp_approval_response", providerData: { approve: false, approval_request_id: "mcpr_5", reason: "not this server" } },
        }),
      )
      .concat(n.flush());
    expect(evs.filter((e) => e.type === "tool.done")).toMatchObject([
      { toolCallId: "mcpr_5", outcome: "denied", providerMetadata: { reason: "not this server" } },
    ]);
  });

  it("a second answer to a request already closed in the invoke closes nothing again and rides ext.openai.unparsed", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv2" });
    const answer = (approve: boolean): JsonValue =>
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: { type: "hosted_tool_call", name: "mcp_approval_response", providerData: { approve, approval_request_id: "mcpr_8" } },
      });
    const evs = [answer(true), answer(false)].flatMap((e) => n.push(e)).concat(n.flush());
    expect(evs.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "mcpr_8", outcome: "ok" }]);
    expect(evs.filter((e) => e.type === "ext.openai.unparsed")).toHaveLength(1);
  });

  it("an approval answer that names no request closes nothing and rides ext.openai.unparsed", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv2" });
    const evs = n
      .push(runItem("tool_called", { type: "tool_call_item", rawItem: { type: "hosted_tool_call", name: "mcp_approval_response", providerData: { approve: true } } }))
      .concat(n.flush());
    expect(evs.filter((e) => e.type === "tool.start" || e.type === "tool.done")).toEqual([]);
    expect(evs.filter((e) => e.type === "ext.openai.unparsed")).toHaveLength(1);
  });

  it("an approval answer naming a request the invoke does not hold, while a response is open, closes nothing and rides ext.openai.unparsed", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_u1", model: "gpt-6-sol" } }),
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: { type: "hosted_tool_call", name: "mcp_approval_response", providerData: { approve: true, approval_request_id: "mcpr_u" } },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_u1", status: "completed", output: [], usage: U } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.filter((e) => e.type === "tool.done")).toEqual([]);
    expect(evs.filter((e) => e.type === "ext.openai.unparsed")).toHaveLength(1);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
  });

  it("an approval answer recognised by providerData.type alone closes its request", () => {
    const n = createOpenaiNormalizer({ invokeId: "inv2" });
    const evs = n
      .push(
        runItem("tool_called", {
          type: "tool_call_item",
          rawItem: { type: "hosted_tool_call", name: "approval", providerData: { type: "mcp_approval_response", approve: true, approval_request_id: "mcpr_6" } },
        }),
      )
      .concat(n.flush());
    expect(evs.filter((e) => e.type === "tool.start")).toEqual([]);
    expect(evs.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "mcpr_6", outcome: "ok" }]);
  });
});

describe("createOpenaiNormalizer — default run-item arm (Task 3, audit M48)", () => {
  it("a genuinely-unknown run-item name routes to ext.openai.unparsed (the file's stated convention, now true)", () => {
    const n = createOpenaiNormalizer({ carryOriginal: true });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_unk_1" } }),
      runItem("mcp_list_tools", { type: "mcp_list_tools_item", rawItem: { foo: "bar" } }),
      rawModel({ type: "response.completed", response: { id: "resp_unk_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const unparsed = evs.find((e) => e.type === "ext.openai.unparsed") as {
      name?: string;
      native?: unknown;
    };
    expect(unparsed).toBeDefined();
    expect(unparsed?.name).toBe("mcp_list_tools");
    expect(unparsed?.native).toMatchObject({ item: { type: "mcp_list_tools_item", rawItem: { foo: "bar" } } });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The 2026-07-03 SDK-bump adaptation (@openai/agents 0.2.1 → 0.12.0):
// Shell / Apply-Patch / Hosted-tool built-in calls reuse the
// EXISTING `tool_called`/`tool_output` run-item names with NEW `rawItem`
// shapes the facet's authoritative `response.output_item.added`-only tool-start
// path never recognized — before this fix, `tool_output` WOULD still fire a
// generic `tool.done` (shape-compatible field names) with NO matching
// `tool.start` ever emitted: an orphaned done. Fixed by making the `tool_called`/
// `tool_output` run-item WRAPPER (not the raw stream) the sole tool-start/done
// source for these three discriminants — full start/args/done lifecycle, one
// test per discriminant + a combined fold test.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — built-in tool lifecycle: shell_call (playbook 2026-07-03)", () => {
  // In the order the SDK streams it: the raw items, response.completed listing
  // the call, then the run-items (agents-core run.mjs:1935).
  const SHELL_ROUND: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_shell_1" } }),
    // The raw output_item.added for this item: the (function_call-only) raw
    // path must no-op it, not double-start.
    rawModel({
      type: "response.output_item.added",
      item: { id: "item_shell_1", type: "shell_call", call_id: "call_shell_1" },
    }),
    rawModel({
      type: "response.completed",
      response: {
        id: "resp_shell_1",
        status: "completed",
        output: [{ type: "shell_call", id: "item_shell_1", call_id: "call_shell_1", status: "completed", action: { commands: ["ls", "-la"], timeout_ms: 5000 } }],
      },
    }),
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: {
        type: "shell_call",
        callId: "call_shell_1",
        status: "in_progress",
        action: { commands: ["ls", "-la"], timeoutMs: 5000 },
        id: "item_shell_1",
      },
    }),
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: {
        type: "shell_call_output",
        callId: "call_shell_1",
        output: [{ stdout: "file1\nfile2\n", stderr: "", outcome: { type: "exit", exitCode: 0 } }],
      },
    }),
  ];

  it("synthesizes tool.start with name builtin:shell from the tool_called wrapper", () => {
    const n = createOpenaiNormalizer();
    const evs = SHELL_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const starts = evs.filter((e) => e.type === "tool.start");
    expect(starts).toHaveLength(1); // exactly one — the raw output_item.added no-ops
    expect(starts[0]).toMatchObject({ toolCallId: "call_shell_1", name: "builtin:shell" });
  });

  it("emits tool.args.assembled with the shell action object", () => {
    const n = createOpenaiNormalizer();
    const evs = SHELL_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({
      toolCallId: "call_shell_1",
      input: { commands: ["ls", "-la"], timeoutMs: 5000 },
    });
  });

  it("emits tool.done with the joined stdout/stderr as content and outcome:ok for a clean exit", () => {
    const n = createOpenaiNormalizer();
    const evs = SHELL_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      toolCallId?: string;
      outcome?: string;
      content?: { type: string; text?: string }[];
    };
    expect(done?.toolCallId).toBe("call_shell_1");
    expect(done?.outcome).toBe("ok");
    expect(done?.content?.[0]).toMatchObject({ type: "text", text: "file1\nfile2\n" });
  });

  it("maps a non-zero exit code to outcome:error", () => {
    const n = createOpenaiNormalizer();
    const errorRound = SHELL_ROUND.map((e) =>
      e === SHELL_ROUND[3]
        ? runItem("tool_output", {
            type: "tool_call_output_item",
            rawItem: {
              type: "shell_call_output",
              callId: "call_shell_1",
              output: [{ stdout: "", stderr: "not found", outcome: { type: "exit", exitCode: 1 } }],
            },
          })
        : e,
    );
    const evs = errorRound.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as { outcome?: string; isError?: boolean };
    expect(done?.outcome).toBe("error");
    expect(done?.isError).toBe(true);
  });

  it("no orphaned tool.done — tool.start always precedes tool.done for the same toolCallId", () => {
    const n = createOpenaiNormalizer();
    const evs = SHELL_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const startIdx = evs.findIndex((e) => e.type === "tool.start");
    const doneIdx = evs.findIndex((e) => e.type === "tool.done");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(startIdx);
  });

  it("fold: no resync, exactly one tool-call + tool-result block pair, no park", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of SHELL_ROUND) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const allBlocks = res.messages.flatMap((m) => m.content);
    expect(allBlocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(allBlocks.filter((b) => b.type === "tool-result")).toHaveLength(1);
  });
});

describe("createOpenaiNormalizer — built-in tool lifecycle: apply_patch_call (playbook 2026-07-03)", () => {
  // In the order the SDK streams it (see SHELL_ROUND).
  const APPLY_PATCH_ROUND: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_patch_1" } }),
    rawModel({
      type: "response.completed",
      response: {
        id: "resp_patch_1",
        status: "completed",
        output: [
          {
            type: "apply_patch_call",
            id: "item_patch_1",
            call_id: "call_patch_1",
            status: "completed",
            operation: { type: "create_file", path: "hello.txt", diff: "+hello" },
          },
        ],
      },
    }),
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: {
        type: "apply_patch_call",
        callId: "call_patch_1",
        status: "in_progress",
        operation: { type: "create_file", path: "hello.txt", diff: "+hello" },
        id: "item_patch_1",
      },
    }),
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: {
        type: "apply_patch_call_output",
        callId: "call_patch_1",
        status: "completed",
        output: "applied",
      },
    }),
  ];

  it("synthesizes tool.start with name builtin:apply_patch and the operation as args", () => {
    const n = createOpenaiNormalizer();
    const evs = APPLY_PATCH_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start");
    expect(start).toMatchObject({ toolCallId: "call_patch_1", name: "builtin:apply_patch" });
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({
      toolCallId: "call_patch_1",
      input: { type: "create_file", path: "hello.txt", diff: "+hello" },
    });
  });

  it("emits tool.done with outcome:ok for status:completed", () => {
    const n = createOpenaiNormalizer();
    const evs = APPLY_PATCH_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      outcome?: string;
      content?: { type: string; text?: string }[];
    };
    expect(done?.outcome).toBe("ok");
    expect(done?.content?.[0]).toMatchObject({ type: "text", text: "applied" });
  });

  it("maps status:failed to outcome:error", () => {
    const n = createOpenaiNormalizer();
    const failedRound = APPLY_PATCH_ROUND.map((e) =>
      e === APPLY_PATCH_ROUND[2]
        ? runItem("tool_output", {
            type: "tool_call_output_item",
            rawItem: {
              type: "apply_patch_call_output",
              callId: "call_patch_1",
              status: "failed",
              output: "permission denied",
            },
          })
        : e,
    );
    const evs = failedRound.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as { outcome?: string; isError?: boolean };
    expect(done?.outcome).toBe("error");
    expect(done?.isError).toBe(true);
  });

  it("fold: no resync, no orphan tool.done", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of APPLY_PATCH_ROUND) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const allBlocks = res.messages.flatMap((m) => m.content);
    expect(allBlocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(allBlocks.filter((b) => b.type === "tool-result")).toHaveLength(1);
  });
});

describe("createOpenaiNormalizer — built-in tool lifecycle: hosted_tool_call (playbook 2026-07-03)", () => {
  // Unlike shell_call/apply_patch_call, a hosted tool call is ALREADY RESOLVED
  // (output present) by the time the ONE tool_called wrapper streams — there is
  // no separate tool_output for it (verified against @openai/agents-core
  // 0.12.0's runner/modelOutputs.mjs).
  const HOSTED_ROUND: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_hosted_1" } }),
    rawModel({ type: "response.completed", response: { id: "resp_hosted_1", status: "completed", output: [{ type: "web_search_call", id: "item_hosted_1", status: "completed", action: { type: "search", query: "weather today" } }] } }),
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: {
        type: "hosted_tool_call",
        id: "item_hosted_1",
        name: "web_search_call",
        arguments: '{"query":"weather today"}',
        status: "completed",
        output: "It is sunny.",
      },
    }),
  ];

  it("emits tool.start with the item's own real name (no builtin: synthesis)", () => {
    const n = createOpenaiNormalizer();
    const evs = HOSTED_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start");
    expect(start).toMatchObject({ toolCallId: "item_hosted_1", name: "web_search_call" });
  });

  it("emits tool.args.assembled by parsing the arguments JSON string", () => {
    const n = createOpenaiNormalizer();
    const evs = HOSTED_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ input: { query: "weather today" } });
  });

  it("emits tool.start THEN tool.done TOGETHER from the single tool_called event (no separate tool_output)", () => {
    const n = createOpenaiNormalizer();
    const evs = HOSTED_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const startIdx = evs.findIndex((e) => e.type === "tool.start");
    const doneIdx = evs.findIndex((e) => e.type === "tool.done");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(startIdx);
    const done = evs.find((e) => e.type === "tool.done") as {
      outcome?: string;
      content?: { type: string; text?: string }[];
    };
    expect(done?.outcome).toBe("ok");
    expect(done?.content?.[0]).toMatchObject({ type: "text", text: "It is sunny." });
  });

  it("malformed arguments JSON degrades gracefully — ext.openai.unparsed, not a crash", () => {
    const n = createOpenaiNormalizer();
    const malformedRound = HOSTED_ROUND.map((e) =>
      e === HOSTED_ROUND[1]
        ? runItem("tool_called", {
            type: "tool_call_item",
            rawItem: {
              type: "hosted_tool_call",
              id: "item_hosted_2",
              name: "web_search_call",
              arguments: "{not-json",
              status: "completed",
              output: "It is sunny.",
            },
          })
        : e,
    );
    expect(() => malformedRound.flatMap((e) => n.push(e))).not.toThrow();
    const evs = malformedRound.flatMap((e) => n.push(e)).concat(n.flush());
    expect(evs.some((e) => e.type === "ext.openai.unparsed")).toBe(true);
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ input: {} });
  });

  it("fold: no resync, one tool-call + tool-result block pair", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of HOSTED_ROUND) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const allBlocks = res.messages.flatMap((m) => m.content);
    expect(allBlocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(allBlocks.filter((b) => b.type === "tool-result")).toHaveLength(1);
  });
});

// ─── computer_call / computer_call_result (fixture-drift ratchet finding, ────
// 2026-07-03) — the SAME orphan-tool.done bug class the 2026-07-03 adaptation fixed for
// shell_call/apply_patch_call, confirmed still present for OpenAI's
// Computer-Use built-in tool (which rides the exact SAME `tool_called`/
// `tool_output` event names). `ComputerUseCallItem` carries NO `name` field
// (unlike hosted_tool_call, which has one) — pre-fix, `builtinToolName()`'s
// fallback (`rawItem.name`) would have synthesized `name: undefined` on
// `a.toolStart()`. `ComputerCallResultItem.output` is `{type:"computer_
// screenshot", data}` (a base64 PNG) — pre-fix, the generic
// `toolOutputToAgBlocks` path's `.type === "text"` check never matched it,
// producing an orphaned tool.done with silently-EMPTY content.
describe("createOpenaiNormalizer — computer results: screenshot bytes and the SDK's markers", () => {
  // Run-item shapes as @openai/agents 0.18.0–0.20.0 stream them (engine runs:
  // an executed click, a refused one, an acknowledged safety check, and a
  // declined approval resumed in a fresh invoke). The SDK sends the screenshot
  // as a `data:image/png;base64,…` URL; a refusal carries the SDK's 1×1
  // placeholder and `output.providerData {approvalStatus, message}`.
  const PNG8 = "iVBORw0KGgo="; // the 8-byte PNG signature, base64
  const PLACEHOLDER =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  const REFUSED = "Tool execution was not approved.";
  const CHECKS = [{ id: "sc_1", code: "malicious_instructions", message: "check" }];
  const call = (): JsonValue =>
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: {
        providerData: { pending_safety_checks: CHECKS },
        id: "cu_1",
        type: "computer_call",
        callId: "call_cu_1",
        status: "completed",
        action: { type: "click", x: 1, y: 2, button: "left" },
      },
    });
  const output = (rawItem: JsonValue, executionStatus?: string): JsonValue =>
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem,
      ...(executionStatus !== undefined ? { executionStatus } : {}),
    });
  const round = (result: JsonValue): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: "resp_cu_1", model: "gpt-6-sol" } }),
    rawModel({
      type: "response.completed",
      response: {
        id: "resp_cu_1",
        status: "completed",
        output: [{ type: "computer_call", id: "cu_1", call_id: "call_cu_1", status: "completed", action: { type: "click", x: 1, y: 2, button: "left" }, pending_safety_checks: CHECKS }],
      },
    }),
    call(),
    result,
  ];
  const executed = (extra: { [k: string]: JsonValue } = {}): JsonValue =>
    output({ type: "computer_call_result", callId: "call_cu_1", output: { type: "computer_screenshot", data: `data:image/png;base64,${PNG8}` }, ...extra }, "executed");
  const refused = (): JsonValue =>
    output({
      type: "computer_call_result",
      callId: "call_cu_1",
      output: { type: "computer_screenshot", data: `data:image/png;base64,${PLACEHOLDER}`, providerData: { approvalStatus: "rejected", message: REFUSED } },
    });
  const run = (s: JsonValue[], invokeId = "inv1"): AgEvent[] => {
    const n = createOpenaiNormalizer({ invokeId });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  };
  const doneOf = (evs: AgEvent[]) => evs.find((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "call_cu_1");
  const fold = (evs: AgEvent[]): Reducer => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  };

  it("a client-executed computer result lands its data: URL as base64 bytes with the header's media type and carries executionStatus", () => {
    const evs = run(round(executed()));
    const done = doneOf(evs);
    expect(done).toMatchObject({
      outcome: "ok",
      content: [{ type: "image", source: { type: "base64", mediaType: "image/png", data: PNG8 } }],
      providerMetadata: { executionStatus: "executed" },
    });
    const content: unknown = Reflect.get(done ?? {}, "content");
    const source: unknown = Array.isArray(content) ? Reflect.get(content[0] ?? {}, "source") : undefined;
    const raw: unknown = typeof source === "object" && source !== null ? Reflect.get(source, "data") : undefined;
    const data = typeof raw === "string" ? raw : "";
    expect(data.startsWith("data:")).toBe(false);
    expect([...Buffer.from(data, "base64").subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(evs.filter((e) => e.type === "tool.done" && Reflect.get(e, "outcome") === "denied")).toEqual([]);
    expect(fold(evs).needsResync).toBe(false);
  });

  it("a computer result's data: header names the block's media type", () => {
    const evs = run(round(output({ type: "computer_call_result", callId: "call_cu_1", output: { type: "computer_screenshot", data: "data:image/jpeg;base64,/9j/4A==" } }, "executed")));
    expect(doneOf(evs)).toMatchObject({ content: [{ type: "image", source: { type: "base64", mediaType: "image/jpeg", data: "/9j/4A==" } }] });
  });

  it("a refused computer result carries approvalStatus and message on tool.done providerMetadata, and no executionStatus", () => {
    const evs = run(round(refused()));
    const done = doneOf(evs);
    expect(done).toMatchObject({
      content: [{ type: "text", text: REFUSED }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PLACEHOLDER } }],
      providerMetadata: { approvalStatus: "rejected", message: REFUSED },
    });
    expect(Reflect.get(Reflect.get(done ?? {}, "providerMetadata") ?? {}, "executionStatus")).toBeUndefined();
    expect(fold(evs).needsResync).toBe(false);
  });

  it("a computer result carries the item's acknowledgedSafetyChecks verbatim on tool.done providerMetadata", () => {
    const evs = run(round(executed({ providerData: { acknowledgedSafetyChecks: CHECKS } })));
    expect(doneOf(evs)).toMatchObject({ providerMetadata: { executionStatus: "executed", acknowledgedSafetyChecks: CHECKS } });
  });

  it("a declined computer approval resumed in a fresh invoke carries the refusal markers on its leading tool.done", () => {
    const invoke1 = run(
      [
        ...round(runItem("tool_approval_requested", { type: "tool_approval_item", rawItem: { type: "computer_call", id: "cu_1", callId: "call_cu_1", status: "completed", action: { type: "click", x: 1, y: 2, button: "left" } } })),
      ],
      "inv1",
    );
    const invoke2 = run([refused()], "inv2");
    expect(doneOf(invoke2)).toMatchObject({
      turnId: "turn_inv2_cbfb92292",
      messageId: "turn_inv2_cbfb92292:call_cu_1:result",
      providerMetadata: { approvalStatus: "rejected", message: REFUSED },
    });
    const both = fold([...invoke1, ...invoke2]);
    expect(both.needsResync).toBe(false);
    expect(both.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result" && Reflect.get(b, "toolCallId") === "call_cu_1")).toHaveLength(1);
  });

  it("a computer result whose output.providerData.approvalStatus is rejected closes denied with the SDK's message as a text block and no isError", () => {
    const evs = run(round(refused()));
    const done = doneOf(evs);
    expect(done).toMatchObject({
      outcome: "denied",
      content: [{ type: "text", text: REFUSED }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PLACEHOLDER } }],
      providerMetadata: { approvalStatus: "rejected", message: REFUSED },
    });
    expect(done).not.toHaveProperty("isError");
    expect(done).not.toHaveProperty("errorText");
    expect(done).not.toHaveProperty("errorCode");
    expect(evs.filter((e) => e.type === "tool.done")).toHaveLength(1);
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    // The folded tool result holds exactly one text block with the message; the
    // live-only ext copy is not folded.
    const result = r.result().messages.flatMap((m) => m.content).find((b) => b.type === "tool-result" && Reflect.get(b, "toolCallId") === "call_cu_1");
    const texts: unknown = Reflect.get(result ?? {}, "content");
    expect(Array.isArray(texts) ? texts.filter((b) => Reflect.get(b, "type") === "text" && Reflect.get(b, "text") === REFUSED) : []).toHaveLength(1);
    expect(JSON.stringify(r.result())).not.toContain("late-message");
  });

  it("a rejected computer approval resumed in a fresh invoke lands a leading denied tool.done under INV-XINV ids", () => {
    const invoke1 = run(
      round(runItem("tool_approval_requested", { type: "tool_approval_item", rawItem: { type: "computer_call", id: "cu_1", callId: "call_cu_1", status: "completed", action: { type: "click", x: 1, y: 2, button: "left" } } })),
      "inv1",
    );
    const invoke2 = run([refused()], "inv2");
    const done = doneOf(invoke2);
    expect(done).toMatchObject({ outcome: "denied", turnId: "turn_inv2_cbfb92292", messageId: "turn_inv2_cbfb92292:call_cu_1:result", content: [{ type: "text", text: REFUSED }, { type: "image" }] });
    expect(done).not.toHaveProperty("isError");
    const turns1 = new Set(invoke1.map((e) => Reflect.get(e, "turnId")).filter((t) => t !== undefined));
    expect(turns1.has(Reflect.get(done ?? {}, "turnId"))).toBe(false);
    expect(invoke2.filter((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === "call_cu_1")).toEqual([]);
    expect(fold(invoke1).needsResync).toBe(false);
    expect(fold(invoke2).needsResync).toBe(false);
    const both = fold([...invoke1, ...invoke2]);
    expect(both.needsResync).toBe(false);
    expect(both.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result" && Reflect.get(b, "toolCallId") === "call_cu_1")).toHaveLength(1);
  });

  it("a computer cancellation result (providerData.status incomplete, no approvalStatus) does not close denied", () => {
    const evs = run(
      round(output({ type: "computer_call_result", callId: "call_cu_1", output: { type: "computer_screenshot", data: `data:image/png;base64,${PLACEHOLDER}` }, providerData: { status: "incomplete" } })),
    );
    expect(evs.filter((e) => e.type === "tool.done" && Reflect.get(e, "outcome") === "denied")).toEqual([]);
    expect(doneOf(evs)).toMatchObject({ outcome: "ok" });
    expect(Reflect.get(Reflect.get(doneOf(evs) ?? {}, "providerMetadata") ?? {}, "approvalStatus")).toBeUndefined();
    expect(fold(evs).needsResync).toBe(false);
  });

  it("an executed shell result carries executionStatus on tool.done providerMetadata", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_sh_x" } }),
      rawModel({ type: "response.completed", response: { id: "resp_sh_x", status: "completed", output: [{ type: "shell_call", id: "sh_x", call_id: "call_sh_x", status: "completed", action: { commands: ["echo hi"] } }] } }),
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "shell_call", id: "sh_x", callId: "call_sh_x", status: "completed", action: { commands: ["echo hi"] } } }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "shell_call_output", callId: "call_sh_x", output: [{ stdout: "hi\n", stderr: "", outcome: { type: "exit", exitCode: 0 } }] },
        executionStatus: "executed",
      }),
    ]);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok", providerMetadata: { executionStatus: "executed" } });
  });

  it("an executed apply_patch result carries executionStatus on tool.done providerMetadata", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_ap_x" } }),
      rawModel({ type: "response.completed", response: { id: "resp_ap_x", status: "completed", output: [{ type: "apply_patch_call", id: "ap_x", call_id: "call_ap_x", status: "completed", operation: { type: "create_file", path: "a.txt", diff: "+x" } }] } }),
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "apply_patch_call", id: "ap_x", callId: "call_ap_x", status: "completed", operation: { type: "create_file", path: "a.txt", diff: "+x" } } }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "apply_patch_call_output", callId: "call_ap_x", status: "completed", output: "done" },
        executionStatus: "executed",
      }),
    ]);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok", providerMetadata: { executionStatus: "executed" } });
  });

  it("an executed program result carries executionStatus on tool.done providerMetadata", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_pg_x" } }),
      rawModel({ type: "response.completed", response: { id: "resp_pg_x", status: "completed", output: [{ type: "program", id: "pg_x", call_id: "call_pg_x", code: "1", fingerprint: "fp_x" }] } }),
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "program", id: "pg_x", callId: "call_pg_x", code: "1", fingerprint: "fp_x" } }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "program_output", callId: "call_pg_x", output: "1", status: "completed" },
        executionStatus: "executed",
      }),
    ]);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok", providerMetadata: { executionStatus: "executed" } });
  });
});

describe("createOpenaiNormalizer — built-in tool lifecycle: computer_call (fixture-drift ratchet, 2026-07-03)", () => {
  const COMPUTER_ROUND: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_computer_1" } }),
    rawModel({ type: "response.completed", response: { id: "resp_computer_1", status: "completed", output: [{ type: "computer_call", id: "item_computer_1", call_id: "call_computer_1", status: "completed", action: { type: "screenshot" } }] } }),
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: {
        type: "computer_call",
        callId: "call_computer_1",
        status: "in_progress",
        action: { type: "screenshot" },
        id: "item_computer_1",
      },
    }),
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: {
        type: "computer_call_result",
        callId: "call_computer_1",
        output: { type: "computer_screenshot", data: "aGVsbG8=" },
      },
    }),
  ];

  it("synthesizes tool.start with name builtin:computer (regression: NOT name:undefined)", () => {
    const n = createOpenaiNormalizer();
    const evs = COMPUTER_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const starts = evs.filter((e) => e.type === "tool.start");
    expect(starts).toHaveLength(1); // exactly one — no double-start
    expect(starts[0]).toMatchObject({ toolCallId: "call_computer_1", name: "builtin:computer" });
    expect((starts[0] as { name?: unknown }).name).not.toBeUndefined();
  });

  it("emits tool.args.assembled with the computer action object carried through verbatim", () => {
    const n = createOpenaiNormalizer();
    const evs = COMPUTER_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ toolCallId: "call_computer_1", input: { type: "screenshot" } });
  });

  it("emits tool.done with the screenshot landed as an image block (base64 PNG) — regression: NOT orphaned-empty content", () => {
    const n = createOpenaiNormalizer();
    const evs = COMPUTER_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      toolCallId?: string;
      outcome?: string;
      content?: { type: string; source?: { type: string; mediaType?: string; data?: string } }[];
    };
    expect(done?.toolCallId).toBe("call_computer_1");
    expect(done?.outcome).toBe("ok");
    expect(done?.content).toHaveLength(1);
    expect(done?.content?.[0]).toMatchObject({
      type: "image",
      source: { type: "base64", mediaType: "image/png", data: "aGVsbG8=" },
    });
  });

  it("no orphaned tool.done — tool.start always precedes tool.done for the same toolCallId", () => {
    const n = createOpenaiNormalizer();
    const evs = COMPUTER_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const startIdx = evs.findIndex((e) => e.type === "tool.start");
    const doneIdx = evs.findIndex((e) => e.type === "tool.done");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(startIdx);
  });

  it("fold: no resync, exactly one tool-call + tool-result block pair, no park", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of COMPUTER_ROUND) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const allBlocks = res.messages.flatMap((m) => m.content);
    expect(allBlocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(allBlocks.filter((b) => b.type === "tool-result")).toHaveLength(1);
  });

  it("(ratchet finding) computer_call with actions[] batch (no action field) — the batch carries through to tool.args.assembled input (SDK precedence: actions ?? action)", () => {
    const n = createOpenaiNormalizer();
    // A computer_call with actions batch but NO action field — SDK reads actions first.
    // The fixture uses a plausible two-action batch (click + type).
    const batchRound: JsonValue[] = [
      rawModel({ type: "response.created", response: { id: "resp_computer_batch_1" } }),
      rawModel({ type: "response.completed", response: { id: "resp_computer_batch_1", status: "completed", output: [{ type: "computer_call", id: "item_computer_batch_1", call_id: "call_computer_batch_1", status: "completed", actions: [{ type: "click", x: 100, y: 200 }, { type: "type", text: "hello" }] }] } }),
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: {
          type: "computer_call",
          callId: "call_computer_batch_1",
          status: "in_progress",
          // actions populated, action absent — SDK reads actions FIRST
          actions: [
            { type: "click", x: 100, y: 200 },
            { type: "type", text: "hello" },
          ],
          id: "item_computer_batch_1",
        },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: {
          type: "computer_call_result",
          callId: "call_computer_batch_1",
          output: { type: "computer_screenshot", data: "aGVsbG8=" },
        },
      }),
    ];
    const evs = batchRound.flatMap((e) => n.push(e)).concat(n.flush());

    // Regression: the batch MUST be carried through to the input, not silently lost
    // to {}. Byte-preserves whatever went into actions.
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toBeDefined();
    expect((assembled as { input?: unknown }).input).toEqual([
      { type: "click", x: 100, y: 200 },
      { type: "type", text: "hello" },
    ]);
  });
});

describe("createOpenaiNormalizer — built-in tool lifecycle: tool_search (fixture-drift ratchet disposition, 2026-07-03)", () => {
  // tool_search_called/tool_search_output_created were the last weak
  // `carried` entries in the fixture-drift ratchet manifest. Wire-truth
  // re-investigation against the installed @openai/agents-core 0.12.0
  // (dist/types/protocol.d.ts, dist/events.d.ts, dist/runner/modelOutputs.mjs
  // + streaming.mjs + tooling.mjs) found: (1) these are DEDICATED
  // RunItemStreamEventName literals (not a tool_called/tool_output reuse —
  // §8 item 20's family), (2) they stream as a PAIRED call+output (mirrors
  // shell_call/apply_patch_call/computer_call, not hosted_tool_call's
  // single-shot collapse), (3) the output's `tools` array is a genuine
  // structured retrieval listing (never opaque), so an honest first-class
  // tool.start/tool.done lifecycle IS supportable — see
  // `driveToolSearchCalled`/`driveToolSearchOutput`'s docs in index.ts.
  const TOOL_SEARCH_ROUND: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_search_1" } }),
    rawModel({ type: "response.completed", response: { id: "resp_search_1", status: "completed", output: [{ type: "tool_search_call", id: "item_search_1", call_id: "call_search_1", status: "completed", execution: "server", arguments: { query: "weather tools" } }] } }),
    runItem("tool_search_called", {
      type: "tool_search_call_item",
      rawItem: {
        type: "tool_search_call",
        callId: "call_search_1",
        execution: "server",
        arguments: { query: "weather tools" },
        id: "item_search_1",
      },
    }),
    runItem("tool_search_output_created", {
      type: "tool_search_output_item",
      rawItem: {
        type: "tool_search_output",
        callId: "call_search_1",
        tools: [{ type: "tool_reference", functionName: "get_weather" }],
      },
    }),
  ];

  it("synthesizes tool.start with name builtin:tool_search from the tool_search_called wrapper", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = TOOL_SEARCH_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const starts = evs.filter((e) => e.type === "tool.start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ toolCallId: "call_search_1", name: "builtin:tool_search" });
  });

  it("emits tool.args.assembled with the call's arguments object, carried verbatim (not JSON-string-parsed)", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = TOOL_SEARCH_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ toolCallId: "call_search_1", input: { query: "weather tools" } });
  });

  it("emits tool.done with the tools listing as a `data` block and outcome:ok", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = TOOL_SEARCH_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      toolCallId?: string;
      outcome?: string;
      content?: { type: string; name?: string; data?: unknown }[];
    };
    expect(done?.toolCallId).toBe("call_search_1");
    expect(done?.outcome).toBe("ok");
    expect(done?.content).toEqual([
      { type: "data", name: "tool_search_results", data: [{ type: "tool_reference", functionName: "get_weather" }] },
    ]);
  });

  it("no orphaned tool.done — tool.start always precedes tool.done for the same toolCallId", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = TOOL_SEARCH_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const startIdx = evs.findIndex((e) => e.type === "tool.start");
    const doneIdx = evs.findIndex((e) => e.type === "tool.done");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(startIdx);
  });

  it("correlates via providerData.call_id — the SDK's own client-executed built-in-loader output shape (createClientToolSearchOutputFromTools)", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_search_2" } }),
      rawModel({ type: "response.completed", response: { id: "resp_search_2", status: "completed", output: [{ type: "tool_search_call", id: "item_search_2", status: "completed", execution: "client", arguments: { paths: ["weather"] } }] } }),
      runItem("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: {
          type: "tool_search_call",
          id: "item_search_2",
          execution: "client",
          arguments: { paths: ["weather"] },
        },
      }),
      // No top-level call_id/callId/id — only providerData.call_id, exactly
      // agents-core 0.12.0's toolSearch.mjs createClientToolSearchOutputFromTools shape.
      runItem("tool_search_output_created", {
        type: "tool_search_output_item",
        rawItem: {
          type: "tool_search_output",
          tools: [{ type: "function", name: "get_weather" }],
          providerData: { call_id: "item_search_2", execution: "client" },
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start") as { toolCallId?: string };
    const done = evs.find((e) => e.type === "tool.done") as { toolCallId?: string };
    expect(start?.toolCallId).toBe("item_search_2");
    expect(done?.toolCallId).toBe("item_search_2");
  });

  it("degrades to ext.openai.unparsed (no fabricated tool.start) when a call carries no identifiable id at all", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_search_3" } }),
      rawModel({ type: "response.completed", response: { id: "resp_search_3", status: "completed" } }),
      runItem("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: { type: "tool_search_call", arguments: { query: "x" } }, // no id, callId, or call_id
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.some((e) => e.type === "tool.start")).toBe(false);
    // The carry opens no turn of its own after the round closed.
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    const unparsed = evs.find((e) => e.type === "ext.openai.unparsed") as { name?: string };
    expect(unparsed?.name).toBe("tool_search_call");
  });

  it("degrades to ext.openai.unparsed (no fabricated tool.done) when an output carries no identifiable id at all", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_search_4" } }),
      rawModel({ type: "response.completed", response: { id: "resp_search_4", status: "completed" } }),
      runItem("tool_search_output_created", {
        type: "tool_search_output_item",
        rawItem: { type: "tool_search_output", tools: [] },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(evs.some((e) => e.type === "tool.done")).toBe(false);
    const unparsed = evs.find((e) => e.type === "ext.openai.unparsed") as { name?: string };
    expect(unparsed?.name).toBe("tool_search_output");
  });

  it("carries a zero-match search (empty tools[]) as an empty-array data block, not dropped", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_search_5" } }),
      rawModel({ type: "response.completed", response: { id: "resp_search_5", status: "completed", output: [{ type: "tool_search_call", id: "item_search_5", call_id: "call_search_5", status: "completed", arguments: { query: "nonexistent" } }] } }),
      runItem("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: { type: "tool_search_call", callId: "call_search_5", arguments: { query: "nonexistent" }, id: "item_search_5" },
      }),
      runItem("tool_search_output_created", {
        type: "tool_search_output_item",
        rawItem: { type: "tool_search_output", callId: "call_search_5", tools: [] },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as { content?: { type: string; data?: unknown }[] };
    expect(done?.content).toEqual([{ type: "data", name: "tool_search_results", data: [] }]);
  });

  it("fold: no resync, exactly one tool-call + tool-result block pair, no park", () => {
    const n = createOpenaiNormalizer({ carryToolList: true });
    const r = new Reducer();
    for (const e of TOOL_SEARCH_ROUND) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const allBlocks = res.messages.flatMap((m) => m.content);
    expect(allBlocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(allBlocks.filter((b) => b.type === "tool-result")).toHaveLength(1);
  });

  it("divergent-channel regression (review finding): call and output carry different ids on different channels, resolveToolSearchCallId precedence (providerData first) ensures pairing on the authoritative providerData.call_id", () => {
    // The call item carries top-level callId "A", but the output carries ONLY
    // providerData.call_id "B". If the resolver checks top-level callId FIRST
    // (the old wrong order), tool.start resolves to "A" and tool.done resolves
    // to "B" → silent mis-pair (unlinked tool-call/tool-result blocks, no
    // resync). The correct precedence (providerData FIRST) resolves both to "B"
    // and they link correctly.
    const n = createOpenaiNormalizer({ carryToolList: true });
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_div_1" } }),
      rawModel({ type: "response.completed", response: { id: "resp_div_1", status: "completed", output: [{ type: "tool_search_call", id: "item_div_1", call_id: "call_divergent_B", status: "completed", execution: "client", arguments: { query: "test" } }] } }),
      runItem("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: {
          type: "tool_search_call",
          callId: "call_divergent_A", // top-level callId is "A"
          execution: "client",
          arguments: { query: "test" },
          providerData: { call_id: "call_divergent_B" }, // but providerData.call_id is "B"
          id: "item_div_1",
        },
      }),
      runItem("tool_search_output_created", {
        type: "tool_search_output_item",
        rawItem: {
          type: "tool_search_output",
          tools: [{ type: "tool_reference", functionName: "test_tool" }],
          providerData: { call_id: "call_divergent_B" }, // output carries ONLY providerData.call_id "B"
        },
      }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    // Both tool.start and tool.done resolve to "B" (the authoritative providerData.call_id).
    const start = evs.find((e) => e.type === "tool.start") as { toolCallId?: string };
    const done = evs.find((e) => e.type === "tool.done") as { toolCallId?: string };
    expect(start?.toolCallId).toBe("call_divergent_B");
    expect(done?.toolCallId).toBe("call_divergent_B");

    // Full fold: they pair correctly (one tool-call + one tool-result, same id), no resync-park.
    const n2 = createOpenaiNormalizer({ carryToolList: true });
    const r = new Reducer();
    const corpus = [
      rawModel({ type: "response.created", response: { id: "resp_div_2" } }),
      rawModel({ type: "response.completed", response: { id: "resp_div_2", status: "completed", output: [{ type: "tool_search_call", id: "item_div_2", call_id: "call_divergent_B", status: "completed", execution: "client", arguments: { query: "test" } }] } }),
      runItem("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: {
          type: "tool_search_call",
          callId: "call_divergent_A",
          execution: "client",
          arguments: { query: "test" },
          providerData: { call_id: "call_divergent_B" },
          id: "item_div_2",
        },
      }),
      runItem("tool_search_output_created", {
        type: "tool_search_output_item",
        rawItem: {
          type: "tool_search_output",
          tools: [{ type: "tool_reference", functionName: "test_tool" }],
          providerData: { call_id: "call_divergent_B" },
        },
      }),
    ];
    for (const e of corpus) for (const ev of n2.push(e)) r.push(ev);
    for (const ev of n2.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const allBlocks = res.messages.flatMap((m) => m.content);
    const toolCall = allBlocks.find((b) => b.type === "tool-call") as { toolCallId?: string };
    const toolResult = allBlocks.find((b) => b.type === "tool-result") as { toolCallId?: string };
    expect(toolCall?.toolCallId).toBe("call_divergent_B");
    expect(toolResult?.toolCallId).toBe("call_divergent_B");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Finding #2 (CRITICAL, live-proven playbook 2026-07-03 gap): the array-form
// arm of `FunctionCallResultItem.output` uses an `input_text` discriminant —
// DIFFERENT from the bare-object arm's `text` discriminant
// ({@link OpenAIToolOutputText} vs the array's `input_text` elements,
// verified against @openai/agents-core 0.12.0's own zod schema,
// `protocol.d.ts`). The PRIOR 0.12.0 adaptation typed (and matched) the array
// arm as if it also used `type:"text"`, so `toolOutputToAgBlocks` silently
// produced `[]` for every array-shaped tool result — this is 0.12.0's actual
// wire shape for MCP-routed tool calls (VERIFIED LIVE against the real
// `echo-gpt55` capture: `tool.done.content` was `[]` before this fix, with
// the tool's entire result text ("conformance-probe-gpt55") discarded).
// This gap was never caught by any prior unit test — every existing
// `function_call_result` fixture used either a bare string or the bare-object
// `{type:"text"}` form, never the array form.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — function_call_result array-form output (Finding #2, playbook 2026-07-03)", () => {
  it("tool.done.content carries the text from an array-shaped output ([{type:'input_text', text}])", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_arrout_1" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_arrout_1", type: "function_call", call_id: "call_arrout_1", name: "echo" },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: {
          type: "function_call_result",
          name: "echo",
          callId: "call_arrout_1",
          status: "completed",
          // The REAL 0.12.0 MCP tool-result wire shape (array + input_text) —
          // NOT the bare-object {type:"text"} shape.
          output: [{ type: "input_text", text: "conformance-probe" }],
        },
        output: '{"type":"text","text":"conformance-probe"}',
      }),
      rawModel({ type: "response.completed", response: { id: "resp_arrout_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    const done = evs.find((e) => e.type === "tool.done") as {
      toolCallId?: string;
      outcome?: string;
      content?: { type: string; text?: string }[];
    };
    expect(done?.toolCallId).toBe("call_arrout_1");
    expect(done?.outcome).toBe("ok");
    // Before the fix: content was [] (the text was silently dropped).
    expect(done?.content).toEqual([{ type: "text", text: "conformance-probe" }]);
  });

  it("multiple input_text array elements are all carried, in order", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_arrout_2" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_arrout_2", type: "function_call", call_id: "call_arrout_2", name: "echo" },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: {
          type: "function_call_result",
          name: "echo",
          callId: "call_arrout_2",
          status: "completed",
          output: [
            { type: "input_text", text: "first" },
            { type: "input_text", text: "second" },
          ],
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_arrout_2", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    const done = evs.find((e) => e.type === "tool.done") as {
      content?: { type: string; text?: string }[];
    };
    expect(done?.content).toEqual([
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// structuredContent under 0.12.0's native MCP client (playbook 2026-07-03
// follow-up, tracked follow-up from the 2026-07-03 playbook's exploratory
// finding). Wire-truth investigation (see `extractStructuredContent`'s doc):
//
//  - `@openai/agents-core` 0.12.0's own `mcpToFunctionTool` unconditionally
//    drops `CallToolResult.structuredContent` at the MCP-call boundary
//    UNLESS the caller's `MCPServer` config sets `customDataExtractor`
//    (0.12+ only) — in which case the extractor's return value lands
//    verbatim on the wrapper's NEW sibling field, `item.customData`
//    (`RunToolCallOutputItem.customData`, `dist/items.mjs`).
//  - Without that opt-in, the wrapper's `item.output` field is a
//    JSON-stringified STRING of the bare content item (VERIFIED against the
//    real committed `echo-gpt55` capture,
//    `packages/e2e/corpus/echo-gpt55/openai.native.json`:
//    `item.output === '{"type":"text","text":"conformance-probe-gpt55"}'`)
//    — never an object with a `.structuredContent` key, and never contains
//    structuredContent at all (there is nothing to extract from it).
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — tool_output structuredContent under 0.12.0 (playbook 2026-07-03 follow-up)", () => {
  it("extracts structuredContent from item.customData (the customDataExtractor channel)", () => {
    const n = createOpenaiNormalizer();
    const payload = { title: "Hello", body: "World" };
    const cacheMarker = { hit: false, llmCallsAvoided: 0, kind: "cold" };
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_customdata_1" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_customdata_1", type: "function_call", call_id: "call_customdata_1", name: "render_card" },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: {
          type: "function_call_result",
          name: "render_card",
          callId: "call_customdata_1",
          status: "completed",
          // Real 0.12.0 MCP tool-result wire shape (array + input_text, Finding #2).
          output: [{ type: "input_text", text: JSON.stringify(payload) }],
        },
        // Real 0.12.0 wrapper shape: item.output is a JSON-stringified STRING
        // of the bare content item — NEVER an object with .structuredContent
        // (verified against the echo-gpt55 capture).
        output: JSON.stringify({ type: "text", text: JSON.stringify(payload) }),
        // The NEW 0.12.0 channel: populated only when the caller's MCPServer
        // config sets customDataExtractor (see run.ts). This is where the
        // a reference client's cache marker actually rides on real 0.12.0 wire.
        customData: { structuredContent: { ...payload, cache: cacheMarker } },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_customdata_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    const done = evs.find((e) => e.type === "tool.done") as {
      toolCallId?: string;
      content?: { type: string; text?: string }[];
      structuredContent?: { title?: string; body?: string; cache?: { hit?: boolean } };
    };
    expect(done?.toolCallId).toBe("call_customdata_1");
    // content still carries the plain-text form (Finding #2 regression guard).
    expect(done?.content).toEqual([{ type: "text", text: JSON.stringify(payload) }]);
    // structuredContent recovered from the customData channel.
    expect(done?.structuredContent).toEqual({ ...payload, cache: cacheMarker });
  });

  it("yields NO structuredContent when neither home is populated (the ordinary plain-text case — echo-gpt55 shape)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_nostruct_1" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_nostruct_1", type: "function_call", call_id: "call_nostruct_1", name: "echo" },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: {
          type: "function_call_result",
          name: "echo",
          callId: "call_nostruct_1",
          status: "completed",
          output: [{ type: "input_text", text: "conformance-probe-gpt55" }],
        },
        // Real echo-gpt55 wire byte-for-byte: a JSON string, no structuredContent key.
        output: '{"type":"text","text":"conformance-probe-gpt55"}',
      }),
      rawModel({ type: "response.completed", response: { id: "resp_nostruct_1", status: "completed" } }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());

    const done = evs.find((e) => e.type === "tool.done") as {
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
    };
    expect(done?.content).toEqual([{ type: "text", text: "conformance-probe-gpt55" }]);
    expect(done?.structuredContent).toBeUndefined();
  });

  it("never throws push() on a malformed (non-JSON) item.output string — degrades to no structuredContent", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_malformed_1" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_malformed_1", type: "function_call", call_id: "call_malformed_1", name: "echo" },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: {
          type: "function_call_result",
          name: "echo",
          callId: "call_malformed_1",
          status: "completed",
          output: "plain unstructured tool text, not JSON at all",
        },
        // A plain (non-MCP) local tool can legitimately return a bare string
        // that is NOT JSON — toSmartString passes strings through unchanged.
        output: "plain unstructured tool text, not JSON at all",
      }),
      rawModel({ type: "response.completed", response: { id: "resp_malformed_1", status: "completed" } }),
    ];

    let out: AgEvent[] = [];
    expect(() => {
      out = evs.flatMap((e) => n.push(e)).concat(n.flush());
    }).not.toThrow();

    const toolDone = out.find((e) => e.type === "tool.done") as {
      content?: { type: string; text?: string }[];
      structuredContent?: unknown;
    };
    expect(toolDone?.content).toEqual([{ type: "text", text: "plain unstructured tool text, not JSON at all" }]);
    expect(toolDone?.structuredContent).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// workspace#21 (a reference host's ask) — `customData._meta` → tool-result `_meta`, and
// the §2.1 MCP-Apps routing: `_meta.ui` present ⇒ ADD `uiData` = the
// structuredContent (SPEC.md:332), `structuredContent` itself unchanged (the
// :340 host-convention mapping; a reference client's cache marker keeps riding it).
// Ruled option A 2026-09-23: facet mapping under SPEC.md:332/:338/
// :340 — `customData._meta` is the host's MCP result `_meta` (agents-core 0.18.0
// `MCPToolCustomDataContext.resultMeta`), a protocol annotation → carried
// VERBATIM (§8.0 no-drop); §2.1's "exactly one consumer" is per channel.
// Mirrors claude-agent-sdk/src/index.ts:1926-1946. Absent `_meta` ⇒ byte-identical.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — tool_output customData._meta + §2.1 MCP-Apps uiData routing (workspace#21)", () => {
  const PAYLOAD = { title: "Hello", body: "World", cache: { hit: false, llmCallsAvoided: 0, kind: "cold" } };
  // The live mock's `_meta` (e2e/src/mcp-mocks/app-spec.ts) + a non-ui key.
  const META_UI = { ui: { resourceUri: "ui://mock/card", visibility: ["model"] }, "trace/id": "t-1" };

  function stream(customData: JsonValue | undefined): JsonValue[] {
    const item: { [k: string]: JsonValue } = {
      type: "tool_call_output_item",
      rawItem: {
        type: "function_call_result",
        name: "render_card",
        callId: "call_ws21",
        status: "completed",
        output: [{ type: "input_text", text: '{"title":"Hello","body":"World"}' }],
      },
      output: JSON.stringify({ type: "text", text: '{"title":"Hello","body":"World"}' }),
    };
    if (customData !== undefined) item.customData = customData;
    return [
      rawModel({ type: "response.created", response: { id: "resp_ws21" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_ws21", type: "function_call", call_id: "call_ws21", name: "render_card" },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_ws21", status: "completed" } }),
      runItem("tool_output", item),
    ];
  }
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer();
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function toolDone(evs: AgEvent[]): AgEvent | undefined {
    return evs.find((e) => e.type === "tool.done");
  }

  it("_meta.ui present ⇒ tool.done carries structuredContent (unchanged) + uiData (= structuredContent) + _meta (verbatim)", () => {
    const done = toolDone(run(stream({ structuredContent: PAYLOAD, _meta: META_UI })));
    expect(done).toMatchObject({ type: "tool.done", toolCallId: "call_ws21" });
    if (done === undefined || done.type !== "tool.done") throw new Error("no tool.done");
    expect(done.structuredContent).toEqual(PAYLOAD);
    expect(done.uiData).toEqual(PAYLOAD);
    // Equal, but a clone — the surface channel never aliases the model channel.
    expect(done.uiData).not.toBe(done.structuredContent);
    expect(done._meta).toEqual(META_UI);
  });

  it("fold: the tool-result block carries all three channels and the result parses", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of stream({ structuredContent: PAYLOAD, _meta: META_UI })) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const block = res.messages.flatMap((m) => m.content).find((b) => b.type === "tool-result");
    expect(block).toMatchObject({ structuredContent: PAYLOAD, uiData: PAYLOAD, _meta: META_UI });
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("_meta WITHOUT .ui ⇒ _meta only — no uiData; structuredContent unchanged", () => {
    const meta = { "trace/id": "t-2", timestamp: "2026-09-23T00:00:00Z" };
    const done = toolDone(run(stream({ structuredContent: PAYLOAD, _meta: meta })));
    if (done === undefined || done.type !== "tool.done") throw new Error("no tool.done");
    expect(done._meta).toEqual(meta);
    expect(done).not.toHaveProperty("uiData");
    expect(done.structuredContent).toEqual(PAYLOAD);
  });

  it("_meta.ui with NO structuredContent anywhere ⇒ _meta only — no uiData invented", () => {
    const done = toolDone(run(stream({ _meta: META_UI })));
    if (done === undefined || done.type !== "tool.done") throw new Error("no tool.done");
    expect(done._meta).toEqual(META_UI);
    expect(done).not.toHaveProperty("uiData");
    expect(done).not.toHaveProperty("structuredContent");
  });

  it("negative control: absent / non-object _meta ⇒ byte-identical to customData with no _meta key", () => {
    const bare = run(stream({ structuredContent: PAYLOAD }));
    const bareDone = toolDone(bare);
    expect(bareDone).not.toHaveProperty("_meta");
    expect(bareDone).not.toHaveProperty("uiData");
    expect(run(stream({ structuredContent: PAYLOAD, _meta: null }))).toEqual(bare);
    expect(run(stream({ structuredContent: PAYLOAD, _meta: "ui" }))).toEqual(bare);
    expect(run(stream({ structuredContent: PAYLOAD, _meta: [{ ui: {} }] }))).toEqual(bare);
    // No customData at all is likewise untouched by the new arm.
    expect(toolDone(run(stream(undefined)))).not.toHaveProperty("_meta");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// agents-core 0.13.5 → 0.14.0 carry (2026-07-29): programmatic tool calling
// (`program`/`program_output` protocol items + `caller` provenance),
// AssistantMessageItem.phase, ShellCallResultItem.status. Synthetic frames
// mirror the verified 0.14.0 `dist/types/protocol.d.ts` shapes; every block
// includes a 0.13.5-shaped negative control (output unchanged).
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — programmatic tool calling: program/program_output (agents-core 0.14.0)", () => {
  // In the order the SDK streams it: the raw items, response.completed listing
  // the call, then the run-items (agents-core run.mjs:1935).
  const PROGRAM_ROUND: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_prog_1" } }),
    // The raw output_item.added carrier for the program item: the
    // (function_call-only) raw path must no-op it, not double-start.
    rawModel({
      type: "response.output_item.added",
      item: { id: "item_prog_1", type: "program" },
    }),
    rawModel({
      type: "response.completed",
      response: {
        id: "resp_prog_1",
        status: "completed",
        output: [{ type: "program", id: "item_prog_1", call_id: "call_prog_1", code: "results = [search(q) for q in queries]", fingerprint: "fp_abc123" }],
      },
    }),
    runItem("tool_called", {
      type: "tool_call_item",
      rawItem: {
        type: "program",
        callId: "call_prog_1",
        code: "results = [search(q) for q in queries]",
        fingerprint: "fp_abc123",
        id: "item_prog_1",
      },
    }),
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: {
        type: "program_output",
        callId: "call_prog_1",
        output: '["r1","r2"]',
        status: "completed",
      },
    }),
  ];

  it("synthesizes tool.start with name builtin:program (rawItem-derived, NOT the wrapper's 'programmatic_tool_calling')", () => {
    const n = createOpenaiNormalizer();
    const evs = PROGRAM_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const starts = evs.filter((e) => e.type === "tool.start");
    expect(starts).toHaveLength(1); // exactly one — the raw output_item.added no-ops
    expect(starts[0]).toMatchObject({
      toolCallId: "call_prog_1",
      name: "builtin:program",
      itemId: "item_prog_1",
    });
  });

  it("carries {code, fingerprint} verbatim as tool.args.assembled input (the shell/apply-patch whole-payload precedent)", () => {
    const n = createOpenaiNormalizer();
    const evs = PROGRAM_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({
      toolCallId: "call_prog_1",
      input: { code: "results = [search(q) for q in queries]", fingerprint: "fp_abc123" },
    });
  });

  it("emits tool.done correlated by callId with the output string as text content and outcome:ok for status:completed", () => {
    const n = createOpenaiNormalizer();
    const evs = PROGRAM_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      toolCallId?: string;
      outcome?: string;
      isError?: boolean;
      content?: { type: string; text?: string }[];
    };
    expect(done?.toolCallId).toBe("call_prog_1");
    expect(done?.outcome).toBe("ok");
    expect(done?.isError).toBe(false);
    expect(done?.content).toEqual([{ type: "text", text: '["r1","r2"]' }]);
  });

  it("maps status:incomplete to outcome:error (a truncated program run never folds as success)", () => {
    const n = createOpenaiNormalizer();
    const incompleteRound = PROGRAM_ROUND.map((e) =>
      e === PROGRAM_ROUND[3]
        ? runItem("tool_output", {
            type: "tool_call_output_item",
            rawItem: {
              type: "program_output",
              callId: "call_prog_1",
              output: "partial",
              status: "incomplete",
            },
          })
        : e,
    );
    const evs = incompleteRound.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as { outcome?: string; isError?: boolean };
    expect(done?.outcome).toBe("error");
    expect(done?.isError).toBe(true);
  });

  it("no orphaned tool.done — tool.start always precedes tool.done for the same toolCallId", () => {
    const n = createOpenaiNormalizer();
    const evs = PROGRAM_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const startIdx = evs.findIndex((e) => e.type === "tool.start");
    const doneIdx = evs.findIndex((e) => e.type === "tool.done");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(doneIdx).toBeGreaterThan(startIdx);
  });

  it("fold: no resync, exactly one tool-call + tool-result block pair, no park", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of PROGRAM_ROUND) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    const allBlocks = res.messages.flatMap((m) => m.content);
    expect(allBlocks.filter((b) => b.type === "tool-call")).toHaveLength(1);
    expect(allBlocks.filter((b) => b.type === "tool-result")).toHaveLength(1);
  });
});

describe("createOpenaiNormalizer — ToolSearchOutputItem.toolSearchAgentName (agents-core 0.18.0)", () => {
  // The ONLY protocol-schema delta across the whole 0.17.0→0.18.0 span
  // (`dist/types/protocol.mjs`:426-432 — on the OUTPUT item only, never on
  // `ToolSearchCallItem`): "SDK-only discovery attribution" naming the logical
  // Agent that owns this search's results. An SDK-side field, so the name is
  // already camelCase on the wire we consume and is carried VERBATIM on the
  // tool.done providerMetadata (the `executionStatus` precedent). No corpus
  // scenario configures tool_search, so this carry is fixture-testable only.
  function searchRound(outputExtra: { [k: string]: JsonValue }): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_tsan_1" } }),
      rawModel({
        type: "response.completed",
        response: {
          id: "resp_tsan_1",
          status: "completed",
          output: [{ type: "tool_search_call", id: "item_tsan_1", call_id: "call_tsan_1", status: "completed", execution: "server", arguments: { query: "weather tools" } }],
        },
      }),
      runItem("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: {
          type: "tool_search_call",
          callId: "call_tsan_1",
          execution: "server",
          arguments: { query: "weather tools" },
          id: "item_tsan_1",
        },
      }),
      runItem("tool_search_output_created", {
        type: "tool_search_output_item",
        rawItem: {
          type: "tool_search_output",
          callId: "call_tsan_1",
          tools: [{ type: "tool_reference", functionName: "get_weather" }],
          ...outputExtra,
        },
      }),
    ];
  }
  function runRound(outputExtra: { [k: string]: JsonValue }): AgEvent[] {
    const n = createOpenaiNormalizer({ carryToolList: true });
    return searchRound(outputExtra)
      .flatMap((e) => n.push(e))
      .concat(n.flush());
  }
  function doneOf(evs: readonly AgEvent[]): { [k: string]: unknown } | undefined {
    return evs.find((e) => e.type === "tool.done") as { [k: string]: unknown } | undefined;
  }

  it("MIRROR: tool.done carries providerMetadata.toolSearchAgentName verbatim", () => {
    const evs = runRound({ toolSearchAgentName: "WeatherAgent" });
    expect(doneOf(evs)?.providerMetadata).toEqual({ toolSearchAgentName: "WeatherAgent" });
    // The results block is untouched by the carry.
    expect(doneOf(evs)?.content).toEqual([
      { type: "data", name: "tool_search_results", data: [{ type: "tool_reference", functionName: "get_weather" }] },
    ]);
  });

  it("NEGATIVE CONTROL: a 0.17.x-shaped output (no toolSearchAgentName) emits NO providerMetadata — byte-identical to the pre-0.18.0 stream", () => {
    const withField = runRound({ toolSearchAgentName: "WeatherAgent" });
    const without = runRound({});
    const doneWithout = doneOf(without);
    expect(doneWithout?.providerMetadata).toBeUndefined();
    // The absent case differs from the present case ONLY by that one key: the
    // rest of tool.done, and every other event in the stream, is unchanged.
    const { providerMetadata: _pm, ...restWith } = doneOf(withField) as { [k: string]: unknown };
    expect(doneWithout).toEqual(restWith);
    expect(JSON.stringify(without.filter((e) => e.type !== "tool.done"))).toBe(
      JSON.stringify(withField.filter((e) => e.type !== "tool.done")),
    );
  });

  it("MIRROR: tool.done carries providerMetadata.toolSearchMcpToolNames verbatim, beside toolSearchAgentName", () => {
    const names = ["mcp_deepwiki.ask_question", "mcp_deepwiki.read_wiki"];
    expect(doneOf(runRound({ toolSearchMcpToolNames: names }))?.providerMetadata).toEqual({ toolSearchMcpToolNames: names });
    expect(doneOf(runRound({ toolSearchAgentName: "WeatherAgent", toolSearchMcpToolNames: names }))?.providerMetadata).toEqual({
      toolSearchAgentName: "WeatherAgent",
      toolSearchMcpToolNames: names,
    });
  });

  it("toolSearchMcpToolNames that is not an array of strings (deserialization boundary) degrades to no carry", () => {
    for (const bad of ["mcp_deepwiki.ask_question", ["mcp_deepwiki.ask_question", 7], { a: "b" }, null] as JsonValue[]) {
      const evs = runRound({ toolSearchMcpToolNames: bad });
      expect(doneOf(evs)?.providerMetadata).toBeUndefined();
    }
  });

  it("a non-string toolSearchAgentName (deserialization boundary) degrades to no carry instead of reaching AgProviderMeta.parse", () => {
    const evs = runRound({ toolSearchAgentName: 42 });
    expect(doneOf(evs)?.providerMetadata).toBeUndefined();
    expect(evs.find((e) => e.type === "tool.done")).toBeDefined();
  });

  it("fold: the carry rides a well-formed tool-result pair (no resync)", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of searchRound({ toolSearchAgentName: "WeatherAgent" })) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const allBlocks = r.result().messages.flatMap((m) => m.content);
    expect(allBlocks.filter((b) => b.type === "tool-result")).toHaveLength(1);
  });
});

describe("createOpenaiNormalizer — RunToolCallOutputItem.executionStatus (agents-core 0.15.0)", () => {
  // Wrapper-level marker, live-observed on echo-gpt56 @ agents-core 0.17.0:
  // `executionStatus: "executed"` means the runner really invoked the tool;
  // a synthesized result (guardrail rejection, cancellation, refused
  // approval) carries nothing. Not a protocol-item field, so the fixture-
  // drift inventory cannot catch it — the census did.
  function outputRound(item: { [k: string]: JsonValue }): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_exec_1" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_exec_1", type: "function_call", call_id: "call_exec_1", name: "echo" },
      }),
      rawModel({ type: "response.function_call_arguments.done", item_id: "fc_exec_1", arguments: "{}" }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_exec_1", status: "completed", output: "ok" },
        ...item,
      }),
      rawModel({ type: "response.completed", response: { id: "resp_exec_1", status: "completed" } }),
    ];
  }
  function doneOf(evs: readonly { type: string }[]): { providerMetadata?: { [k: string]: unknown } } | undefined {
    return evs.find((e) => e.type === "tool.done") as { providerMetadata?: { [k: string]: unknown } } | undefined;
  }

  it("tool.done carries providerMetadata.executionStatus verbatim when the SDK marks the result executed", () => {
    const n = createOpenaiNormalizer();
    const evs = outputRound({ executionStatus: "executed" }).flatMap((e) => n.push(e)).concat(n.flush());
    expect(doneOf(evs)?.providerMetadata).toEqual({ executionStatus: "executed" });
  });

  it("an unmarked result (0.14.x-shaped wire, or a runner-synthesized output) carries no providerMetadata at all", () => {
    const n = createOpenaiNormalizer();
    const evs = outputRound({}).flatMap((e) => n.push(e)).concat(n.flush());
    expect(doneOf(evs)?.providerMetadata).toBeUndefined();
  });

  it("executionStatus and caller ride the same providerMetadata object (neither carry clobbers the other)", () => {
    const n = createOpenaiNormalizer();
    const evs = outputRound({
      executionStatus: "executed",
      rawItem: {
        type: "function_call_result",
        name: "echo",
        callId: "call_exec_1",
        status: "completed",
        output: "ok",
        caller: { type: "program", callerId: "call_prog_9" },
      },
    })
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    expect(doneOf(evs)?.providerMetadata).toEqual({
      caller: { type: "program", callerId: "call_prog_9" },
      executionStatus: "executed",
    });
  });
});

describe("createOpenaiNormalizer — ToolCaller provenance (agents-core 0.14.0)", () => {
  // A program-issued function call + its result: the caller rides the
  // AUTHORITATIVE raw output_item.added (verbatim openai-node snake_case
  // caller_id) on the start side, and the run-item result's own camelCase
  // field on the done side.
  const CALLER_ROUND: JsonValue[] = [
    rawModel({ type: "response.created", response: { id: "resp_caller_1" } }),
    rawModel({
      type: "response.output_item.added",
      item: {
        id: "fc_caller_1",
        type: "function_call",
        call_id: "call_fn_1",
        name: "get_weather",
        caller: { type: "program", caller_id: "call_prog_1" },
      },
    }),
    rawModel({
      type: "response.function_call_arguments.done",
      item_id: "fc_caller_1",
      arguments: '{"city":"Paris"}',
    }),
    runItem("tool_output", {
      type: "tool_call_output_item",
      rawItem: {
        type: "function_call_result",
        name: "get_weather",
        callId: "call_fn_1",
        status: "completed",
        output: "sunny",
        caller: { type: "program", callerId: "call_prog_1" },
      },
    }),
    rawModel({ type: "response.completed", response: { id: "resp_caller_1", status: "completed" } }),
  ];

  it("tool.start carries providerMetadata.caller normalized to camelCase ({type:'program', callerId}) from the raw snake_case caller_id", () => {
    const n = createOpenaiNormalizer();
    const evs = CALLER_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start") as {
      providerMetadata?: { caller?: { type?: string; callerId?: string } };
    };
    expect(start?.providerMetadata).toEqual({
      caller: { type: "program", callerId: "call_prog_1" },
    });
  });

  it("tool.done carries the result item's own providerMetadata.caller (both fields preserved)", () => {
    const n = createOpenaiNormalizer();
    const evs = CALLER_ROUND.flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      providerMetadata?: { caller?: { type?: string; callerId?: string } };
      content?: { type: string; text?: string }[];
    };
    expect(done?.providerMetadata).toEqual({
      caller: { type: "program", callerId: "call_prog_1" },
    });
    expect(done?.content).toEqual([{ type: "text", text: "sunny" }]);
  });

  it("caller {type:'direct'} carries verbatim (no fabricated callerId)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_caller_2" } }),
      rawModel({
        type: "response.output_item.added",
        item: {
          id: "fc_caller_2",
          type: "function_call",
          call_id: "call_fn_2",
          name: "echo",
          caller: { type: "direct" },
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_caller_2", status: "completed" } }),
    ].flatMap((e) => n.push(e)).concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start") as {
      providerMetadata?: { caller?: { type?: string; callerId?: string } };
    };
    expect(start?.providerMetadata).toEqual({ caller: { type: "direct" } });
  });

  it("shell_call caller rides tool.start providerMetadata (call-side carry on a built-in)", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_caller_3" } }),
      rawModel({ type: "response.completed", response: { id: "resp_caller_3", status: "completed", output: [{ type: "shell_call", id: "item_shell_c1", call_id: "call_shell_c1", status: "completed", action: { commands: ["ls"] }, caller: { type: "program", caller_id: "call_prog_9" } }] } }),
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: {
          type: "shell_call",
          callId: "call_shell_c1",
          status: "in_progress",
          action: { commands: ["ls"] },
          id: "item_shell_c1",
          caller: { type: "program", callerId: "call_prog_9" },
        },
      }),
    ].flatMap((e) => n.push(e)).concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start") as {
      name?: string;
      providerMetadata?: { caller?: { type?: string; callerId?: string } };
    };
    expect(start?.name).toBe("builtin:shell");
    expect(start?.providerMetadata).toEqual({
      caller: { type: "program", callerId: "call_prog_9" },
    });
  });

  it("negative control (0.13.5-shaped frames, no caller anywhere) ⇒ NO providerMetadata key on tool.start or tool.done", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_caller_4" } }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_caller_4", type: "function_call", call_id: "call_fn_4", name: "echo" },
      }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: {
          type: "function_call_result",
          name: "echo",
          callId: "call_fn_4",
          status: "completed",
          output: "ok",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_caller_4", status: "completed" } }),
    ].flatMap((e) => n.push(e)).concat(n.flush());
    const start = evs.find((e) => e.type === "tool.start") as { providerMetadata?: unknown };
    const done = evs.find((e) => e.type === "tool.done") as { providerMetadata?: unknown };
    expect(start).toBeDefined();
    expect(done).toBeDefined();
    expect("providerMetadata" in (start as object)).toBe(false);
    expect("providerMetadata" in (done as object)).toBe(false);
  });
});

describe("createOpenaiNormalizer — ShellCallResultItem.status (agents-core 0.14.0)", () => {
  function shellRound(resultRawItem: JsonValue): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_shst_1" } }),
      rawModel({ type: "response.completed", response: { id: "resp_shst_1", status: "completed", output: [{ type: "shell_call", id: "item_shst_1", call_id: "call_shst_1", status: "completed", action: { commands: ["ls"] } }] } }),
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: {
          type: "shell_call",
          callId: "call_shst_1",
          status: "in_progress",
          action: { commands: ["ls"] },
          id: "item_shst_1",
        },
      }),
      runItem("tool_output", { type: "tool_call_output_item", rawItem: resultRawItem }),
    ];
  }

  it("status:incomplete forces outcome:error even when every command exited 0 (never success)", () => {
    const n = createOpenaiNormalizer();
    const evs = shellRound({
      type: "shell_call_output",
      callId: "call_shst_1",
      status: "incomplete",
      output: [{ stdout: "partial listing", stderr: "", outcome: { type: "exit", exitCode: 0 } }],
    }).flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      outcome?: string;
      isError?: boolean;
      providerMetadata?: { status?: string };
    };
    expect(done?.outcome).toBe("error");
    expect(done?.isError).toBe(true);
    // The raw status is carried verbatim — the outcome mapping alone cannot recover it.
    expect(done?.providerMetadata).toEqual({ status: "incomplete" });
  });

  it("status:completed keeps the per-command outcome mapping (ok on clean exits) + verbatim status carry", () => {
    const n = createOpenaiNormalizer();
    const evs = shellRound({
      type: "shell_call_output",
      callId: "call_shst_1",
      status: "completed",
      output: [{ stdout: "file1", stderr: "", outcome: { type: "exit", exitCode: 0 } }],
    }).flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as {
      outcome?: string;
      providerMetadata?: { status?: string };
    };
    expect(done?.outcome).toBe("ok");
    expect(done?.providerMetadata).toEqual({ status: "completed" });
  });

  it("negative control (0.13.5-shaped result, no status field) ⇒ exit-code-only mapping, NO providerMetadata key", () => {
    const n = createOpenaiNormalizer();
    const evs = shellRound({
      type: "shell_call_output",
      callId: "call_shst_1",
      output: [{ stdout: "file1", stderr: "", outcome: { type: "exit", exitCode: 0 } }],
    }).flatMap((e) => n.push(e)).concat(n.flush());
    const done = evs.find((e) => e.type === "tool.done") as { outcome?: string };
    expect(done?.outcome).toBe("ok");
    expect("providerMetadata" in (done as object)).toBe(false);
  });
});

describe("createOpenaiNormalizer — AssistantMessageItem.phase (agents-core 0.14.0)", () => {
  function phaseRound(messageRawItem: JsonValue): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_phase_1" } }),
      rawModel({
        type: "response.output_text.delta",
        item_id: "msg_phase_1",
        delta: "The answer is 42.",
      }),
      runItem("message_output_created", { type: "message_output_item", rawItem: messageRawItem }),
      rawModel({ type: "response.completed", response: { id: "resp_phase_1", status: "completed" } }),
    ];
  }

  it("carries phase on the matching text.end's providerMetadata (per-part, not message-level)", () => {
    const n = createOpenaiNormalizer();
    const evs = phaseRound({
      type: "message",
      role: "assistant",
      status: "completed",
      phase: "final_answer",
      id: "msg_phase_1",
      content: [{ type: "output_text", text: "The answer is 42." }],
    }).flatMap((e) => n.push(e)).concat(n.flush());
    const end = evs.find((e) => e.type === "text.end") as {
      providerMetadata?: { phase?: string };
    };
    expect(end?.providerMetadata).toEqual({ phase: "final_answer" });
  });

  it("phase coexists with citations on the same text.end (both carriers intact)", () => {
    const n = createOpenaiNormalizer();
    const evs = phaseRound({
      type: "message",
      role: "assistant",
      status: "completed",
      phase: "commentary",
      id: "msg_phase_1",
      content: [
        {
          type: "output_text",
          text: "The answer is 42.",
          annotations: [
            { type: "url_citation", url: "https://example.com", title: "t", start_index: 0, end_index: 3 },
          ],
        },
      ],
    }).flatMap((e) => n.push(e)).concat(n.flush());
    const end = evs.find((e) => e.type === "text.end") as {
      providerMetadata?: { phase?: string };
      citations?: { kind?: string; url?: string }[];
    };
    expect(end?.providerMetadata).toEqual({ phase: "commentary" });
    expect(end?.citations?.[0]).toMatchObject({ kind: "url", url: "https://example.com" });
  });

  it("a handler's message carries its phase on its block", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      rawModel({ type: "response.created", response: { id: "resp_phase_2" } }),
      rawModel({ type: "response.completed", response: { id: "resp_phase_2", status: "completed" } }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          phase: "final_answer",
          content: [{ type: "output_text", text: "synthesized final answer" }],
        },
      }),
    ].flatMap((e) => n.push(e)).concat(n.flush());
    expect(evs.find((e) => e.type === "text.start")).toMatchObject({ providerMetadata: { type: "synthesized", phase: "final_answer" } });
    expect(evs.find((e) => e.type === "text.delta")).toMatchObject({ delta: "synthesized final answer" });
  });

  it("negative control (0.13.5-shaped message, no phase) ⇒ NO providerMetadata on text.end", () => {
    const n = createOpenaiNormalizer();
    const evs = phaseRound({
      type: "message",
      role: "assistant",
      status: "completed",
      id: "msg_phase_1",
      content: [{ type: "output_text", text: "The answer is 42." }],
    }).flatMap((e) => n.push(e)).concat(n.flush());
    const end = evs.find((e) => e.type === "text.end") as { providerMetadata?: unknown };
    expect(end).toBeDefined();
    expect("providerMetadata" in (end as object)).toBe(false);
  });

  it("fold-identity: a phase-tagged text turn reduces cleanly (needsResync=false) with the metadata on the text block", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const frames = phaseRound({
      type: "message",
      role: "assistant",
      status: "completed",
      phase: "final_answer",
      id: "msg_phase_1",
      content: [{ type: "output_text", text: "The answer is 42." }],
    });
    for (const e of frames) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const res: AgReduceResult = r.result();
    const textBlock = res.messages.flatMap((m) => m.content).find((b) => b.type === "text") as {
      providerMetadata?: { phase?: string };
      text?: string;
    };
    expect(textBlock?.text).toBe("The answer is 42.");
    expect(textBlock?.providerMetadata).toEqual({ phase: "final_answer" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The phase read at the raw add — R&D items 13+17, stage 1 (ruled 2026-09-23):
// `phase` is read at raw `response.output_item.added{type:"message"}` and carried
// on the matching `text.start.providerMetadata` (the vercel half: c4f5981). Live
// evidence: 6/8 openai seeds carry `phase` on that added event — incl. echo-gpt55,
// whose 0.12.0 run-item never did. `ext.openai.late-phase` is RETIRED for an id
// whose phase already rode text.start; it stays (lossless) when only the run-item
// knows the phase. text.end's existing carry is untouched (start + end, the
// vercel parity). A providerMetadata carry — no new wire literal.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — phase on text.start from output_item.added", () => {
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer();
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  /** The live final round (echo-gpt6sol natives [26]..[51]), minimised. */
  function finalRound(added: { [k: string]: JsonValue } | undefined, runItemPhase?: string): JsonValue[] {
    const rawItem: { [k: string]: JsonValue } = {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Done" }],
      id: "msg_oa14",
    };
    if (runItemPhase !== undefined) rawItem.phase = runItemPhase;
    return [
      rawModel({ type: "response.created", response: { id: "resp_oa14" } }),
      ...(added !== undefined
        ? [rawModel({ type: "response.output_item.added", item: { id: "msg_oa14", type: "message", ...added } })]
        : []),
      rawModel({ type: "response.output_text.delta", item_id: "msg_oa14", delta: "Done" }),
      rawModel({ type: "response.output_text.done", item_id: "msg_oa14", text: "Done" }),
      rawModel({ type: "response.completed", response: { id: "resp_oa14", status: "completed" } }),
      runItem("message_output_created", { type: "message_output_item", rawItem }),
    ];
  }

  it("live order: phase from output_item.added rides text.start.providerMetadata; the late-phase ext is retired for that id", () => {
    const evs = run(finalRound({ phase: "final_answer" }, "final_answer"));
    expect(evs.find((e) => e.type === "text.start")).toMatchObject({
      id: "msg_oa14",
      providerMetadata: { phase: "final_answer" },
    });
    expect(evs.map((e) => e.type)).not.toContain("ext.openai.late-phase");
  });

  it("fold: the text block carries providerMetadata.phase", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of finalRound({ phase: "final_answer" }, "final_answer")) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const block = r
      .result()
      .messages.flatMap((m) => m.content)
      .find((b) => b.type === "text");
    expect(block).toMatchObject({ text: "Done", providerMetadata: { phase: "final_answer" } });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("a 0.12.0-era run-item WITHOUT phase (echo-gpt55 shape) still gets it from the raw added event", () => {
    const evs = run(finalRound({ phase: "final_answer" }));
    expect(evs.find((e) => e.type === "text.start")).toMatchObject({ providerMetadata: { phase: "final_answer" } });
    expect(evs.map((e) => e.type)).not.toContain("ext.openai.late-phase");
  });

  it("per part: commentary and final_answer message items in ONE response each carry their own phase on text.start", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_oa14_two" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_c", type: "message", phase: "commentary" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_c", delta: "Checking the tool first." }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_f", type: "message", phase: "final_answer" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_f", delta: "Done." }),
      rawModel({ type: "response.completed", response: { id: "resp_oa14_two", status: "completed" } }),
    ]);
    const starts = evs.filter((e) => e.type === "text.start");
    expect(starts).toHaveLength(2);
    expect(starts[0]).toMatchObject({ id: "msg_c", providerMetadata: { phase: "commentary" } });
    expect(starts[1]).toMatchObject({ id: "msg_f", providerMetadata: { phase: "final_answer" } });
  });

  it("lossless: raw added WITHOUT phase but the late run-item has it ⇒ late-phase ext still fires, text.start carries none", () => {
    const evs = run(finalRound({}, "final_answer"));
    expect(evs.find((e) => e.type === "text.start")).not.toHaveProperty("providerMetadata");
    expect(evs.find((e) => e.type === "ext.openai.late-phase")).toMatchObject({ itemId: "msg_oa14", phase: "final_answer" });
  });

  it("lossless: a run-item phase that DIFFERS from the one carried on text.start still rides late-phase", () => {
    const evs = run(finalRound({ phase: "commentary" }, "final_answer"));
    expect(evs.find((e) => e.type === "text.start")).toMatchObject({ providerMetadata: { phase: "commentary" } });
    expect(evs.find((e) => e.type === "ext.openai.late-phase")).toMatchObject({ phase: "final_answer" });
  });

  it("tool round (message still open when the run-item lands): phase rides BOTH text.start and text.end (vercel parity)", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_oa14_open" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_open", type: "message", phase: "commentary" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_open", delta: "Let me check." }),
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Let me check." }],
          id: "msg_open",
          phase: "commentary",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_oa14_open", status: "completed" } }),
    ]);
    expect(evs.find((e) => e.type === "text.start")).toMatchObject({ providerMetadata: { phase: "commentary" } });
    expect(evs.find((e) => e.type === "text.end")).toMatchObject({ providerMetadata: { phase: "commentary" } });
  });

  // Completion correlation (the narration-phase rule, stage 1): match
  // message_output_created to its open text stream by id FIRST — on the direct
  // OpenAI wire the raw `item_id` and the run-item `rawItem.id` are the SAME
  // (all 8 openai seeds) — and fall back to FIFO only when the id is unknown
  // (the OpenRouter `msg_tmp_` surface, index.ts's correlation doc).
  function twoOpenStreams(completedId: string): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_oa14_corr" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_A", type: "message", phase: "commentary" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_A", delta: "Checking." }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_B", type: "message", phase: "final_answer" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_B", delta: "See [1]." }),
      // msg_B's completion arrives FIRST, while both streams are still open.
      runItem("message_output_created", {
        type: "message_output_item",
        rawItem: {
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: "See [1].",
              annotations: [{ type: "url_citation", url: "https://example.com", title: "Ex", start_index: 4, end_index: 7 }],
            },
          ],
          id: completedId,
          phase: "final_answer",
        },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_oa14_corr", status: "completed" } }),
    ];
  }

  it("correlation id-first: a completion for msg_B closes msg_B's stream (citations + phase), even with msg_A opened earlier", () => {
    const evs = run(twoOpenStreams("msg_B"));
    const endB = evs.find((e) => e.type === "text.end" && e.id === "msg_B");
    expect(endB).toMatchObject({ providerMetadata: { phase: "final_answer" } });
    expect(endB).toHaveProperty("citations");
    // msg_A is closed later by the native-close fallback, with neither.
    const endA = evs.find((e) => e.type === "text.end" && e.id === "msg_A");
    expect(endA).toBeDefined();
    expect(endA).not.toHaveProperty("citations");
    expect(endA).not.toHaveProperty("providerMetadata");
  });

  it("correlation FIFO fallback: an unknown run-item id (OpenRouter msg_tmp_ shape) still closes the FIRST open stream", () => {
    const evs = run(twoOpenStreams("msg_tmp_unknown"));
    const endA = evs.find((e) => e.type === "text.end" && e.id === "msg_A");
    expect(endA).toHaveProperty("citations");
    expect(endA).toMatchObject({ providerMetadata: { phase: "final_answer" } });
  });

  it("negative control: added{message} with absent / null / non-string / empty phase ⇒ byte-identical to a stream with no added event", () => {
    const bare = run(finalRound(undefined));
    expect(bare.find((e) => e.type === "text.start")).not.toHaveProperty("providerMetadata");
    expect(run(finalRound({}))).toEqual(bare);
    expect(run(finalRound({ phase: null }))).toEqual(bare);
    expect(run(finalRound({ phase: 7 }))).toEqual(bare);
    expect(run(finalRound({ phase: "" }))).toEqual(bare);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The first-class phase — R&D items 13+17, STAGE 2 (draft.4, spec fb2126a on the core P-phase):
// the first-class optional `phase` on text.start/text.end. SPEC §8.0 item 27:
// OpenAI `phase:"commentary"` → `phase:"interim"` on that message's text block;
// "final_answer", null, "", absent and any other value → `phase` absent; the
// vendor marker stays VERBATIM in providerMetadata (the stage-1 carry). §5
// "`phase` timing": on the `*.start` when known before the first delta, else on
// the block's `*.end` — never after an emitted `*.end` (then first-class phase
// stays absent and the lossless ext.openai.late-phase carry stays). The spec
// rules a STASHED (deferred tool-round) text.end "not yet emitted" (2026-09-23).
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — first-class phase:\"interim\" (draft.4, §8.0 item 27, §10 item 26)", () => {
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer();
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function fold(s: JsonValue[]): ReturnType<Reducer["result"]> {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    for (const e of s) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    return r.result();
  }
  function msgItem(id: string, phase?: JsonValue): JsonValue {
    const rawItem: { [k: string]: JsonValue } = {
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: `text of ${id}` }],
      id,
    };
    if (phase !== undefined) rawItem.phase = phase;
    return runItem("message_output_created", { type: "message_output_item", rawItem });
  }
  function textEvent(evs: AgEvent[], type: "text.start" | "text.end", id: string): AgEvent | undefined {
    return evs.find((e) => e.type === type && e.id === id);
  }

  // §10 item 26's OpenAI vector: two message items, commentary then
  // final_answer (each on output_item.added), completions after the close.
  function twoItemVector(phaseA: JsonValue, phaseB: JsonValue): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: "resp_ph2" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_A", type: "message", phase: phaseA } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_A", delta: "text of msg_A" }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_B", type: "message", phase: phaseB } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_B", delta: "text of msg_B" }),
      rawModel({ type: "response.completed", response: { id: "resp_ph2", status: "completed" } }),
      msgItem("msg_A", phaseA),
      msgItem("msg_B", phaseB),
    ];
  }

  it("§10 item 26 vector: commentary → phase:\"interim\" on msg_A's text.start ONLY; msg_B (final_answer) carries no phase; both keep providerMetadata.phase verbatim; no late-phase; every event passes AgEvent.safeParse", () => {
    const evs = run(twoItemVector("commentary", "final_answer"));
    expect(textEvent(evs, "text.start", "msg_A")).toMatchObject({ phase: "interim", providerMetadata: { phase: "commentary" } });
    expect(textEvent(evs, "text.start", "msg_B")).not.toHaveProperty("phase");
    expect(textEvent(evs, "text.end", "msg_B")).not.toHaveProperty("phase");
    expect(textEvent(evs, "text.start", "msg_B")).toMatchObject({ providerMetadata: { phase: "final_answer" } });
    expect(evs.map((e) => e.type)).not.toContain("ext.openai.late-phase");
    for (const e of evs) expect(AgEvent.safeParse(e).success).toBe(true);

    const blocks = fold(twoItemVector("commentary", "final_answer"))
      .messages.flatMap((m) => m.content)
      .filter((b) => b.type === "text");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ text: "text of msg_A", phase: "interim", providerMetadata: { phase: "commentary" } });
    expect(blocks[1]).toMatchObject({ text: "text of msg_B", providerMetadata: { phase: "final_answer" } });
    expect(blocks[1]).not.toHaveProperty("phase");
  });

  it.each([
    ["null", null],
    ["empty string", ""],
  ])("negative control: phase %s ⇒ neither `phase` nor `providerMetadata.phase` (spec ruling (a))", (_label, bad) => {
    const evs = run(twoItemVector(bad, "final_answer"));
    const startA = textEvent(evs, "text.start", "msg_A");
    expect(startA).not.toHaveProperty("phase");
    expect(startA).not.toHaveProperty("providerMetadata");
    // No marker ⇒ no lossless ext either (before the first-class phase, the post-close run-item
    // emitted ext.openai.late-phase {phase: null} for a null phase).
    expect(evs.map((e) => e.type)).not.toContain("ext.openai.late-phase");
    const block = fold(twoItemVector(bad, "final_answer"))
      .messages.flatMap((m) => m.content)
      .find((b) => b.type === "text");
    // Value checks, not key checks: core's text fold assigns
    // `providerMetadata = mergeProviderMeta(...)`, which leaves an explicit
    // `undefined` key on the block (pre-existing, JSON-invisible).
    expect(block?.type === "text" ? block.phase : "not-a-text-block").toBeUndefined();
    expect(block?.type === "text" ? block.providerMetadata : "not-a-text-block").toBeUndefined();
  });

  it("negative control: an unknown vendor value (\"foo\") ⇒ `phase` absent, providerMetadata.phase \"foo\" verbatim (never copied into `phase`)", () => {
    const evs = run(twoItemVector("foo", "final_answer"));
    const startA = textEvent(evs, "text.start", "msg_A");
    expect(startA).not.toHaveProperty("phase");
    expect(startA).toMatchObject({ providerMetadata: { phase: "foo" } });
  });

  // ── §5 timing boundary: known only at the run-item (raw added lacks phase) ──
  it("(i) message OPEN, stream still open when the commentary completion lands ⇒ phase:\"interim\" on that text.end", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_ph2_i" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_i", type: "message" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_i", delta: "Let me check." }),
      msgItem("msg_i", "commentary"),
      rawModel({ type: "response.completed", response: { id: "resp_ph2_i", status: "completed" } }),
    ]);
    expect(textEvent(evs, "text.start", "msg_i")).not.toHaveProperty("phase");
    expect(textEvent(evs, "text.end", "msg_i")).toMatchObject({ phase: "interim", providerMetadata: { phase: "commentary" } });
  });

  it("(ii) DEFERRED tool-round close: the text.end is still stashed when the post-close commentary completion lands ⇒ phase:\"interim\" rides the stashed text.end; late-phase retired", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_ph2_ii" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_ii", type: "message" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_ii", delta: "Calling echo." }),
      rawModel({
        type: "response.output_item.added",
        item: { id: "fc_ii", type: "function_call", call_id: "call_ii", name: "echo" },
      }),
      rawModel({ type: "response.completed", response: { id: "resp_ph2_ii", status: "completed" } }),
      msgItem("msg_ii", "commentary"),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_ii", status: "completed", output: "ok" },
        output: "ok",
      }),
    ]);
    const types = evs.map((e) => e.type);
    const end = textEvent(evs, "text.end", "msg_ii");
    expect(end).toMatchObject({ phase: "interim", providerMetadata: { phase: "commentary" } });
    // It really was the deferred close: text.end lands AFTER the tool.done.
    expect(types.indexOf("tool.done")).toBeLessThan(evs.findIndex((e) => e.type === "text.end" && e.id === "msg_ii"));
    expect(types).not.toContain("ext.openai.late-phase");
  });

  it("(iii) text.end ALREADY emitted (non-deferred close) before the commentary completion lands ⇒ first-class phase absent; ext.openai.late-phase carries it", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_ph2_iii" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_iii", type: "message" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_iii", delta: "Done." }),
      rawModel({ type: "response.completed", response: { id: "resp_ph2_iii", status: "completed" } }),
      msgItem("msg_iii", "commentary"),
    ]);
    const end = textEvent(evs, "text.end", "msg_iii");
    expect(end).not.toHaveProperty("phase");
    expect(evs.findIndex((e) => e.type === "text.end" && e.id === "msg_iii")).toBeLessThan(
      evs.findIndex((e) => e.type === "ext.openai.late-phase"),
    );
    expect(evs.find((e) => e.type === "ext.openai.late-phase")).toMatchObject({ itemId: "msg_iii", phase: "commentary" });
    expect(evs.filter((e) => e.type === "text.end" && e.id === "msg_iii")).toHaveLength(1); // never a second end
  });

  it("a late final_answer (open message) sets NO first-class phase on text.end — only providerMetadata.phase", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_ph2_fa" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_fa", delta: "Answer." }),
      msgItem("msg_fa", "final_answer"),
      rawModel({ type: "response.completed", response: { id: "resp_ph2_fa", status: "completed" } }),
    ]);
    const end = textEvent(evs, "text.end", "msg_fa");
    expect(end).not.toHaveProperty("phase");
    expect(end).toMatchObject({ providerMetadata: { phase: "final_answer" } });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// LV — LIVE natives never throw out of push() (SPEC.md:933, §8.0 graceful
// degradation). The corpus is `toJsonValue(event)` — JSON round-tripped — so it
// never showed that a host pushing the SDK's LIVE stream objects (class
// instances with toJSON, `undefined` members, Dates, cycles) hit
// `JsonValue.parse` at carried-member sites and THREW a ZodError (a
// no-throw check, 2026-09-24: 6 of 9 live shapes threw at d8d04ca). Fix:
// normalize ONCE at push() entry with core `toJsonValueSafe` (total, JSON
// semantics per node), so live input is exactly the corpus shape.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — LV live (non-JSON-round-tripped) natives never throw", () => {
  // The cast IS the scenario: a host pushes a live SDK object through
  // `push(native: JsonValue)`. Test-only; the facet itself stays cast-free.
  function liveNative(v: unknown): JsonValue {
    return v as JsonValue;
  }
  const rm = (event: unknown): JsonValue => liveNative({ type: "raw_model_stream_event", data: { type: "model", event } });
  const ri = (name: string, item: unknown): JsonValue => liveNative({ type: "run_item_stream_event", name, item });
  const created = rm({ type: "response.created", response: { id: "resp_lv" } });
  // The built-in legs feed the run-item in the order the SDK streams it:
  // after response.completed, which lists the call.
  const completedListing = (output: unknown[]): JsonValue => rm({ type: "response.completed", response: { id: "resp_lv", status: "completed", output } });
  const WHEN = new Date("2026-09-24T01:02:03.000Z");
  function cyclicAgent(): unknown {
    const a: { name: string; self?: unknown } = { name: "spike" };
    a.self = a;
    return a;
  }
  function run(stream: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer({ carryOriginal: true });
    let evs: AgEvent[] = [];
    expect(() => {
      evs = stream.flatMap((e) => n.push(e)).concat(n.flush());
    }).not.toThrow();
    for (const e of evs) expect(AgEvent.safeParse(e).success).toBe(true);
    return evs;
  }

  it("A: an unknown future run-item name with a live item (undefined member + cyclic agent) ⇒ ext.openai.unparsed, no throw", () => {
    const evs = run([created, ri("future_item_created", { type: "future_item", rawItem: { id: undefined, x: 1 }, agent: cyclicAgent() })]);
    const unparsed = evs.find((e) => e.type === "ext.openai.unparsed");
    expect(unparsed).toBeDefined();
    // JSON semantics: the undefined member is dropped, the value kept.
    expect(JSON.stringify(unparsed)).toContain('"x":1');
    expect(JSON.stringify(unparsed)).not.toContain('"id":');
  });

  it("B: tool_search_called with no resolvable id and a live Date ⇒ ext.openai.unparsed carrying the ISO string, no throw", () => {
    const evs = run([
      created,
      completedListing([]),
      ri("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: { type: "tool_search_call", id: undefined, callId: undefined, when: WHEN, arguments: {} },
      }),
    ]);
    expect(JSON.stringify(evs.find((e) => e.type === "ext.openai.unparsed"))).toContain("2026-09-24T01:02:03.000Z");
  });

  it("D: a local tool's live wrapper output {structuredContent:{a:undefined, d:Date}} ⇒ tool.done.structuredContent {d: ISO}, no throw", () => {
    const evs = run([
      created,
      rm({ type: "response.output_item.added", item: { id: "fc_lv", type: "function_call", call_id: "call_lv", name: "t" } }),
      ri("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "t", callId: "call_lv", status: "completed", output: "x" },
        output: { structuredContent: { a: undefined, d: WHEN } },
      }),
    ]);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ structuredContent: { d: "2026-09-24T01:02:03.000Z" } });
  });

  it("I: tool_search arguments with an undefined member and a Date ⇒ assembled input {at: ISO}, no throw", () => {
    const evs = run([
      created,
      completedListing([{ type: "tool_search_call", id: "ts_lv", call_id: "call_ts_lv", status: "completed", arguments: { at: WHEN } }]),
      ri("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: { type: "tool_search_call", callId: "call_ts_lv", arguments: { q: undefined, at: WHEN }, id: "ts_lv" },
      }),
    ]);
    expect(evs.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: { at: "2026-09-24T01:02:03.000Z" } });
  });

  it("J: a computer_call live action with an undefined member ⇒ assembled input without it, no throw", () => {
    const evs = run([
      created,
      completedListing([{ type: "computer_call", id: "cu_lv", call_id: "call_cu_lv", status: "completed", action: { type: "click", x: 1 } }]),
      ri("tool_called", {
        type: "tool_call_item",
        rawItem: { type: "computer_call", callId: "call_cu_lv", status: "completed", action: { type: "click", x: 1, y: undefined }, id: "cu_lv" },
      }),
    ]);
    const assembled = evs.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ input: { type: "click", x: 1 } });
    expect(JSON.stringify(assembled)).not.toContain('"y"');
  });

  it("a live SDK object with toJSON (agents-core RunItem/Agent shape) is read through its toJSON, as the capture agent's toJsonValue does", () => {
    // The name is reachable ONLY through toJSON (no plain `name` member), so a
    // correct toAgentName proves the entry normalization honoured toJSON.
    class LiveAgent {
      readonly #label: string;
      constructor(label: string) {
        this.#label = label;
      }
      toJSON(): { name: string } {
        return { name: this.#label };
      }
    }
    const evs = run([
      created,
      rm({ type: "response.output_text.delta", item_id: "msg_lv", delta: "hi" }),
      rm({ type: "response.completed", response: { id: "resp_lv", status: "completed" } }),
      ri("handoff_occurred", {
        type: "handoff_output_item",
        rawItem: { type: "function_call_result", name: "transfer", callId: "call_h", status: "completed", output: "{}" },
        sourceAgent: new LiveAgent("spike"),
        targetAgent: new LiveAgent("helper"),
      }),
    ]);
    expect(evs.find((e) => e.type === "handoff")).toMatchObject({ kind: "transfer", toAgentName: "helper" });
  });

  // The last-resort guard: an envelope-VALID but malformed event used to throw
  // a TypeError out of push() from an unguarded read deep in drive() (each of
  // these threw before the guard; 2026-09-24 probe). Now: no throw, and the
  // degradation is visible as ext.openai.unparsed{reason:"normalizer-error"}
  // (no payload), never silent.
  it.each([
    ["tool_called with item {}", { type: "run_item_stream_event", name: "tool_called", item: {} }],
    ["tool_output with rawItem {}", { type: "run_item_stream_event", name: "tool_output", item: { rawItem: {} } }],
    ["message_output_created with no content", { type: "run_item_stream_event", name: "message_output_created", item: { rawItem: { type: "message" } } }],
    ["response.completed with no response", { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.completed" } } }],
    ["output_item.added with no item", { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.output_item.added" } } }],
  ])("last-resort guard: %s ⇒ no throw, the core non-terminal `error` event {message:\"normalizer error\", code:<error name>}", (_label, malformed) => {
    const evs = run([liveNative(malformed)]);
    const guard = evs.find((e) => e.type === "error");
    expect(guard).toMatchObject({ type: "error", message: "normalizer error", code: "TypeError" });
    expect(guard).not.toHaveProperty("native");
    expect(evs.some((e) => e.type === "ext.openai.unparsed")).toBe(false);
  });

  // Review checks for aliasing / `__proto__` on the toJsonValueSafe swap
  // (2026-09-24): the helper returns plain input BY REFERENCE and keeps an own
  // `__proto__` as data. The unrecognised-envelope branch was the one emit path
  // with no copying parse, so its `ext.openai.unparsed.native` WAS the host's
  // object (aliased; a later host mutation would rewrite an emitted event) and
  // carried an own `__proto__` key to consumers. It now copies through
  // JsonValue.parse like every other carry path (which drops an own
  // `__proto__`, never pollutes).
  it("unrecognised envelope: ext.openai.unparsed.native is a COPY (never the host's object) with no own __proto__", () => {
    const hostObject: JsonValue = JSON.parse('{"weird":true,"nested":{"k":1},"__proto__":{"p":1}}');
    const n = createOpenaiNormalizer({ carryOriginal: true });
    const unparsed = n.push(hostObject).find((e) => e.type === "ext.openai.unparsed");
    if (unparsed === undefined || unparsed.type !== "ext.openai.unparsed") throw new Error("no ext.openai.unparsed");
    const carried: unknown = Reflect.get(unparsed, "native");
    expect(carried).not.toBe(hostObject);
    expect(carried).toEqual({ weird: true, nested: { k: 1 } });
    expect(Object.keys(carried ?? {})).toEqual(["weird", "nested"]);
    // A later host mutation must not reach the emitted event.
    if (typeof hostObject === "object" && hostObject !== null && !Array.isArray(hostObject)) {
      Reflect.set(hostObject, "weird", "mutated");
    }
    expect(carried).toEqual({ weird: true, nested: { k: 1 } });
  });

  // A review nit (2026-09-24): the guard's payload must be content-free BY
  // CONSTRUCTION, not because today's throws happen to be TypeErrors. A V8
  // SyntaxError quotes its input (`Unexpected token 'o', "{"secret":"…" is not
  // valid JSON`), so an error MESSAGE can carry a slice of tool arguments or a
  // wrapper output. Force one out of drive(): the phase carry reaches
  // AgProviderMeta.parse unguarded, so a spy that throws there reaches the guard.
  it("last-resort guard carries the error NAME only: a SyntaxError quoting SECRET_ content never reaches the wire", () => {
    const spy = vi.spyOn(AgProviderMeta, "parse").mockImplementation(() => {
      throw new SyntaxError('Unexpected token \'o\', "{"secret":"SECRET_TOOL_ARGS_42"}" is not valid JSON');
    });
    try {
      const evs = run([
        created,
        rm({ type: "response.output_item.added", item: { id: "msg_sec", type: "message", phase: "commentary" } }),
        rm({ type: "response.output_text.delta", item_id: "msg_sec", delta: "hi" }),
      ]);
      const guard = evs.find((e) => e.type === "error");
      expect(guard).toMatchObject({ message: "normalizer error", code: "SyntaxError" });
      expect(JSON.stringify(evs)).not.toContain("SECRET_");
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  // A review finding (2026-09-24): the guard catches a throw DEEP in drive(), possibly
  // AFTER this same native already opened a turn, a message and a block. Those
  // events stay on the wire (the assembler's seq/open-state advanced past them);
  // what must hold is: reduce() never parks, INV-MSG (every message.start gets
  // exactly one message.end), INV-BLOCK (no block id is created twice) and
  // INV-TURN at flush, and the stream keeps working after the guard.
  function assertInvariantsHold(evs: AgEvent[]): void {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    const starts = evs.filter((e) => e.type === "message.start").map((e) => (e.type === "message.start" ? e.id : ""));
    for (const id of starts) {
      expect(evs.filter((e) => e.type === "message.end" && e.id === id)).toHaveLength(1);
    }
    const blockIds = evs
      .filter((e) => e.type === "text.start" || e.type === "reasoning.start")
      .map((e) => (e.type === "text.start" || e.type === "reasoning.start" ? e.id : ""));
    expect(new Set(blockIds).size).toBe(blockIds.length);
    const opened = evs.filter((e) => e.type === "turn.start").length;
    const closed = evs.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort").length;
    expect(closed).toBe(opened);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  }

  const stripSeq = (evs: AgEvent[]): unknown[] => evs.map((e) => ({ ...e, seq: 0 }));
  function assertSeqGapFree(evs: AgEvent[]): void {
    evs.forEach((e, i) => expect(e.seq).toBe(i));
  }

  it("ATOMIC: a throw AFTER open (turn + message + text block opened by the SAME native) discards that whole batch — the wire gets ONLY the error event, and flush closes nothing that never went out", () => {
    const spy = vi.spyOn(StreamAssembler.prototype, "textDelta").mockImplementationOnce(() => {
      throw new RangeError("boom after open");
    });
    try {
      // No response.created: this delta alone would open the turn, the message
      // and the text block before textDelta throws.
      const evs = run([rm({ type: "response.output_text.delta", item_id: "msg_open", delta: "lost" })]);
      expect(evs.map((e) => e.type)).toEqual(["error"]);
      expect(evs[0]).toMatchObject({ message: "normalizer error", code: "RangeError" });
      assertInvariantsHold(evs);
      assertSeqGapFree(evs);
    } finally {
      spy.mockRestore();
    }
  });

  it("ATOMIC + no state divergence: a throw after open, then NORMAL natives ⇒ exactly the stream WITHOUT that native plus one error event (seq gap-free); reduce() never parks", () => {
    const spy = vi.spyOn(StreamAssembler.prototype, "textDelta").mockImplementationOnce(() => {
      throw new RangeError("boom after open");
    });
    const created = rm({ type: "response.created", response: { id: "resp_cont" } });
    const bad = rm({ type: "response.output_text.delta", item_id: "msg_cont", delta: "lost " });
    const rest = [
      rm({ type: "response.output_text.delta", item_id: "msg_cont", delta: "kept" }),
      rm({ type: "response.completed", response: { id: "resp_cont", status: "completed" } }),
    ];
    let evs: AgEvent[] = [];
    try {
      evs = run([created, bad, ...rest]);
    } finally {
      spy.mockRestore();
    }
    const baseline = run([created, ...rest]);
    const errors = evs.filter((e) => e.type === "error");
    expect(errors).toHaveLength(1);
    expect(stripSeq(evs.filter((e) => e.type !== "error"))).toEqual(stripSeq(baseline));
    assertSeqGapFree(evs);
    assertInvariantsHold(evs);
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.result().messages.flatMap((m) => m.content).find((b) => b.type === "text")).toMatchObject({ text: "kept" });
  });

  it("a SECRET_ marker in the THROWING NATIVE never reaches the wire (its batch is discarded)", () => {
    const spy = vi.spyOn(StreamAssembler.prototype, "textDelta").mockImplementationOnce(() => {
      throw new RangeError("boom");
    });
    try {
      const evs = run([
        rm({ type: "response.created", response: { id: "resp_secret_native" } }),
        rm({ type: "response.output_text.delta", item_id: "msg_sn", delta: "SECRET_NATIVE_7" }),
      ]);
      expect(JSON.stringify(evs)).not.toContain("SECRET_");
      expect(evs.some((e) => e.type === "error")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("an Error-based __host_error__ sentinel (Object.assign(new Error(msg), {type, code})) ends the turn with its code and the fixed text ⇒ turn.error", () => {
    const sentinel = Object.assign(new Error("Max turns (8) exceeded"), { type: "__host_error__", code: "max_turns" });
    const evs = run([created, liveNative(sentinel)]);
    expect(evs.find((e) => e.type === "turn.error")).toMatchObject({ code: "max_turns", message: REQUEST_FAILED });
    expect(evs.some((e) => e.type === "ext.openai.unparsed")).toBe(false);
  });

  it("identity: an already-JSON native produces byte-identical output to before (the corpus shape)", () => {
    const plain: JsonValue[] = [
      rawModel({ type: "response.created", response: { id: "resp_id" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_id", delta: "hello" }),
      rawModel({ type: "response.completed", response: { id: "resp_id", status: "completed" } }),
    ];
    const cloned: JsonValue[] = JSON.parse(JSON.stringify(plain));
    const n1 = createOpenaiNormalizer();
    const n2 = createOpenaiNormalizer();
    expect(plain.flatMap((e) => n1.push(e)).concat(n1.flush())).toEqual(cloned.flatMap((e) => n2.push(e)).concat(n2.flush()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// RS — a RESUMED invoke opens its own turn (INV-TURN, SPEC:743). The live
// approval-resume capture (gpt-6-sol, @openai/agents 0.18.0, 2026-09-24): after
// `RunState.fromString` + approve/reject, the resumed stream's FIRST event is the
// approved (or rejected) call's `tool_output`, before any `response.created`. The
// facet emitted tool.done with no turn open, so reduce() parked on the stream
// alone. Per the c20 ruling (A.6, openai): when the call's round is
// unknown, the leading result opens `turn_<stem>_c<mark of callId>` (deterministic, never
// a leg-1 `turn_resp_*` id: INV-XINV) and lands as its OWN role:"tool" message
// (`messageId: "<turnId>:<callId>:result"`); the resumed model response then opens its
// assistant message in that turn and its response.completed closes it (the
// claude facet's 37185be shape). Outcome stays ok/error from rawItem.status — never
// "denied".
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — RS a resumed invoke's leading tool_output opens its own turn", () => {
  const CALL = "call_xqZZcXHOAmS73QrOGrXeJfON"; // the captured call id
  function resumedStream(output: JsonValue, executionStatus: string | undefined): JsonValue[] {
    const item: { [k: string]: JsonValue } = {
      type: "tool_call_output_item",
      rawItem: { type: "function_call_result", name: "echo", callId: CALL, status: "completed", output },
      agent: { name: "spike" },
      output: typeof output === "string" ? output : JSON.stringify(output),
    };
    if (executionStatus !== undefined) item.executionStatus = executionStatus;
    return [
      runItem("tool_output", item),
      rawModel({ type: "response.created", response: { id: "resp_resumed", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_item.added", item: { id: "msg_resumed", type: "message", phase: "final_answer" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_resumed", delta: "Echoed." }),
      rawModel({ type: "response.completed", response: { id: "resp_resumed", status: "completed" } }),
    ];
  }
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer({ invokeId: "inv" });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }

  const legs: Array<[string, JsonValue, string | undefined]> = [
    ["approve", [{ type: "input_text", text: "conformance-probe-approval" }], "executed"],
    ["reject", { type: "text", text: "Tool execution was not approved." }, undefined],
  ];
  it.each(legs)("%s leg: turn.start → tool.done{messageId:<turnId>:<callId>:result} → the resumed response's message.start in the SAME turn; reduce() never parks", (_leg, output, status) => {
    const evs = run(resumedStream(output, status));
    const types = evs.map((e) => e.type);
    expect(types.slice(0, 3)).toEqual(["turn.start", "tool.done", "message.start"]);
    expect(evs[0]).toMatchObject({ type: "turn.start", turnId: `turn_inv_c59e00aa7` });
    expect(evs[1]).toMatchObject({ type: "tool.done", toolCallId: CALL, messageId: `turn_inv_c59e00aa7:${CALL}:result`, outcome: status === undefined ? "denied" : "ok" });
    expect(evs[2]).toMatchObject({ type: "message.start", turnId: `turn_inv_c59e00aa7`, model: "gpt-6-sol" });
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ turnId: `turn_inv_c59e00aa7`, outcome: { type: "success" } });
    for (const e of evs) expect(AgEvent.safeParse(e).success).toBe(true);
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns).toHaveLength(1);
    // Chronological: the tool-result message, then the assistant's reply.
    expect(res.messages.map((m) => m.id)).toEqual([`turn_inv_c59e00aa7:${CALL}:result`, `msg_turn_inv_c59e00aa7`]);
    const blocks = res.messages.flatMap((m) => m.content);
    expect(blocks.find((b) => b.type === "tool-result")).toMatchObject({ toolCallId: CALL });
    expect(blocks.find((b) => b.type === "text")).toMatchObject({ text: "Echoed." });
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("deterministic and never a leg-1 id: the same input yields the same turn id, and it is not a turn_resp_* id", () => {
    const a = run(resumedStream("ok", "executed")).find((e) => e.type === "turn.start");
    const b = run(resumedStream("ok", "executed")).find((e) => e.type === "turn.start");
    expect(a).toEqual(b);
    expect(a).toMatchObject({ turnId: `turn_inv_c59e00aa7` });
  });

  it("a leading result with NOTHING after it (stream ends) ⇒ flush aborts the turn (INV-FLUSH); no park", () => {
    const evs = run(resumedStream("ok", "executed").slice(0, 1));
    expect(evs.map((e) => e.type)).toEqual(["turn.start", "tool.done", "turn.abort"]);
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
  });

  // The pin for the fresh-turn rule (c20):
  // ONE resuming invoke that carries TWO approved results (approve-all), in the
  // order the SDK replays them from RunState. One resume turn, named for the
  // FIRST call; both results are their own role:"tool" messages in it; no
  // second turn; no park. And replaying the same RunState twice (two
  // normalizers, two folds) mints the same turn id.
  function twoResultResume(): JsonValue[] {
    const result = (callId: string, text: string): JsonValue =>
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId, status: "completed", output: [{ type: "input_text", text }] },
        agent: { name: "spike" },
        output: JSON.stringify({ type: "text", text }),
        executionStatus: "executed",
      });
    return [
      result("call_first", "one"),
      result("call_second", "two"),
      rawModel({ type: "response.created", response: { id: "resp_two", model: "gpt-6-sol" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_two", delta: "Both echoed." }),
      rawModel({ type: "response.completed", response: { id: "resp_two", status: "completed" } }),
    ];
  }

  it("the turn of a resumed run has the run's own part and a short mark of the call, not the call's id: two runs with one `invokeId` still have turns of their own", () => {
    const turnOf = (callId: string, invokeId?: string): string => {
      const n = createOpenaiNormalizer(invokeId === undefined ? {} : { invokeId });
      const [start] = n.push(runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", callId, name: "echo", status: "completed", output: "ok" }, output: "ok" }));
      return start?.type === "turn.start" ? (start.turnId ?? "") : "";
    };
    expect(turnOf("call_a", "inv")).toMatch(/^turn_inv_c[0-9a-f]{8}$/);
    expect(turnOf("call_a", "inv")).toBe(turnOf("call_a", "inv"));
    expect(turnOf("call_b", "inv")).not.toBe(turnOf("call_a", "inv"));
    expect(turnOf("call_a")).toMatch(/^turn_openai_[0-9a-f]{16}_c[0-9a-f]{8}$/);
    expect(turnOf("call_a")).not.toBe(turnOf("call_a"));
  });

  it("approve-all: TWO leading results ⇒ ONE resume turn (turn_<stem>_c<mark of firstCallId>), both results own messages <turnId>:<callId>:result in it, no second turn, no park", () => {
    const evs = run(twoResultResume());
    const starts = evs.filter((e) => e.type === "turn.start");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ turnId: "turn_inv_c2ca25b48" });
    const dones = evs.filter((e) => e.type === "tool.done");
    expect(dones).toHaveLength(2);
    expect(dones[0]).toMatchObject({ toolCallId: "call_first", messageId: "turn_inv_c2ca25b48:call_first:result", turnId: "turn_inv_c2ca25b48" });
    expect(dones[1]).toMatchObject({ toolCallId: "call_second", messageId: "turn_inv_c2ca25b48:call_second:result", turnId: "turn_inv_c2ca25b48" });
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.turns).toHaveLength(1);
    expect(res.messages.map((m) => m.id)).toEqual(["turn_inv_c2ca25b48:call_first:result", "turn_inv_c2ca25b48:call_second:result", "msg_turn_inv_c2ca25b48"]);
    expect(() => AgReduceResult.parse(res)).not.toThrow();
  });

  it("approve-all determinism: the same RunState replayed through two normalizers and two folds mints the same turn id and the same fold", () => {
    const fold = (): { turnIds: unknown[]; result: unknown } => {
      const evs = run(twoResultResume());
      const r = new Reducer();
      for (const e of evs) r.push(e);
      return { turnIds: evs.filter((e) => e.type === "turn.start").map((e) => Reflect.get(e, "turnId")), result: r.result() };
    };
    const first = fold();
    const second = fold();
    expect(first.turnIds).toEqual(["turn_inv_c2ca25b48"]);
    expect(second).toEqual(first);
  });

  it("negative control: a NORMAL deferred tool result (its round is known) opens no resume turn", () => {
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_norm" } }),
      rawModel({ type: "response.output_item.added", item: { id: "fc_norm", type: "function_call", call_id: "call_norm", name: "echo" } }),
      rawModel({ type: "response.completed", response: { id: "resp_norm", status: "completed" } }),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_norm", status: "completed", output: "ok" },
        output: "ok",
      }),
    ]);
    expect(evs.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(evs.find((e) => e.type === "turn.start")).toMatchObject({ turnId: "turn_resp_norm" });
  });
});

describe("createOpenaiNormalizer — a result for a call with no tool.start in the invoke, while a turn is open, lands in its own role:\"tool\" message (SPEC §5.0 INV-XINV)", () => {
  // Not a shape agents-core 0.21.0 streams: a resumed invoke's results lead
  // (before any response.created), and run-items follow their response's
  // terminal. A host can still push one; it never lands in the open
  // assistant message.
  const out = (callId: string): JsonValue =>
    runItem("tool_output", { type: "tool_call_output_item", rawItem: { type: "function_call_result", name: "echo", callId, status: "completed", output: "ok" }, output: "ok" });
  const MSG = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "before after", annotations: [] }] };
  function fold(natives: JsonValue[]): { evs: AgEvent[]; r: Reducer } {
    const n = createOpenaiNormalizer({ invokeId: "inv2", threadId: "T" });
    const evs = natives.flatMap((e) => n.push(e)).concat(n.flush());
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return { evs, r };
  }
  const holderOf = (r: Reducer, callId: string) =>
    r.result().messages.find((m) => m.content.some((b) => b.type === "tool-result" && Reflect.get(b, "toolCallId") === callId));

  it("mid-response: the open turn, messageId \"<turnId>:<callId>:result\", and the assistant message keeps only its text", () => {
    const { evs, r } = fold([
      rawModel({ type: "response.created", response: { id: "resp_1", model: "m" } }),
      rawModel({ type: "response.output_item.added", item: MSG, output_index: 0 }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_1", delta: "before ", output_index: 0, content_index: 0 }),
      out("call_X"),
      rawModel({ type: "response.output_text.delta", item_id: "msg_1", delta: "after", output_index: 0, content_index: 0 }),
      rawModel({ type: "response.output_item.done", item: MSG, output_index: 0 }),
      rawModel({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [MSG], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "call_X", turnId: "turn_resp_1", messageId: "turn_resp_1:call_X:result" });
    expect(evs.some((e) => e.type === "tool.start")).toBe(false);
    expect(holderOf(r, "call_X")).toMatchObject({ id: "turn_resp_1:call_X:result", role: "tool", turnId: "turn_resp_1" });
    expect(r.result().messages.find((m) => m.id === "msg_turn_resp_1")?.content.map((b) => b.type)).toEqual(["text"]);
  });

  it("after a turn a run-item opened (a shell call with no response open): the same", () => {
    const { evs, r } = fold([
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "shell_call", id: "sh_1", callId: "call_sh_1", status: "completed", action: { commands: ["echo hi"] } } }),
      out("call_X"),
    ]);
    expect(evs.find((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "call_X")).toMatchObject({ turnId: "turn_inv2_1", messageId: "turn_inv2_1:call_X:result" });
    expect(evs.some((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === "call_X")).toBe(false);
    expect(holderOf(r, "call_X")).toMatchObject({ id: "turn_inv2_1:call_X:result", role: "tool" });
    expect(r.result().messages.find((m) => m.id === "msg_turn_inv2_1")?.content.map((b) => b.type)).toEqual(["tool-call"]);
  });

  // The same shape at the other result sites: a built-in output, a tool_search
  // output and a handoff output, each with no call in this invoke.
  const midResponse = (result: JsonValue): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: "resp_1", model: "m" } }),
    rawModel({ type: "response.output_item.added", item: MSG, output_index: 0 }),
    rawModel({ type: "response.output_text.delta", item_id: "msg_1", delta: "before ", output_index: 0, content_index: 0 }),
    result,
    rawModel({ type: "response.output_text.delta", item_id: "msg_1", delta: "after", output_index: 0, content_index: 0 }),
    rawModel({ type: "response.output_item.done", item: MSG, output_index: 0 }),
    rawModel({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [MSG], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
  ];
  function expectOwnToolMessage(evs: AgEvent[], r: Reducer, callId: string): void {
    expect(r.needsResync).toBe(false);
    expect(evs.find((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === callId)).toMatchObject({ turnId: "turn_resp_1", messageId: `turn_resp_1:${callId}:result` });
    expect(evs.some((e) => e.type === "tool.start" && Reflect.get(e, "toolCallId") === callId)).toBe(false);
    expect(holderOf(r, callId)).toMatchObject({ id: `turn_resp_1:${callId}:result`, role: "tool", turnId: "turn_resp_1" });
    expect(r.result().messages.find((m) => m.id === "msg_turn_resp_1")?.content.map((b) => b.type)).toEqual(["text"]);
  }

  it("a built-in output (shell_call_output) mid-response: the same", () => {
    const { evs, r } = fold(
      midResponse(
        runItem("tool_output", {
          type: "tool_call_output_item",
          rawItem: { type: "shell_call_output", callId: "call_sh_X", output: [{ stdout: "hi\n", stderr: "", outcome: { type: "exit", exitCode: 0 } }] },
          output: "hi\n",
        }),
      ),
    );
    expectOwnToolMessage(evs, r, "call_sh_X");
  });

  it("a tool_search output mid-response: the same", () => {
    const { evs, r } = fold(
      midResponse(
        runItem("tool_search_output_created", {
          type: "tool_search_output_item",
          rawItem: { type: "tool_search_output", callId: "call_search_X", tools: [{ type: "tool_reference", functionName: "get_weather" }] },
        }),
      ),
    );
    expectOwnToolMessage(evs, r, "call_search_X");
  });

  it("a handoff output mid-response for a call with no tool.start: the same, and the handoff event lands in the open turn", () => {
    const { evs, r } = fold(
      midResponse(
        runItem("handoff_occurred", {
          type: "handoff_output_item",
          rawItem: { type: "function_call_result", name: "transfer_to_billing_agent", callId: "call_ho_X", status: "completed", output: "Transferring to billing_agent" },
          sourceAgent: { name: "triage_agent" },
          targetAgent: { name: "billing_agent" },
        }),
      ),
    );
    expectOwnToolMessage(evs, r, "call_ho_X");
    expect(evs.find((e) => e.type === "handoff")).toMatchObject({ kind: "transfer", toAgentName: "billing_agent", turnId: "turn_resp_1" });
  });

  it("a handoff output mid-response whose bracket an earlier response opened: the result takes the open turn, and the handoff event keeps the bracket's parent turn", () => {
    const resp = (id: string, text: string): JsonValue[] => {
      const m = { ...MSG, id: `msg_${id}`, content: [{ type: "output_text", text, annotations: [] }] };
      return [
        rawModel({ type: "response.created", response: { id, model: "m" } }),
        rawModel({ type: "response.output_item.added", item: m, output_index: 0 }),
        rawModel({ type: "response.output_text.delta", item_id: m.id, delta: text, output_index: 0, content_index: 0 }),
        rawModel({ type: "response.output_item.done", item: m, output_index: 0 }),
        rawModel({ type: "response.completed", response: { id, status: "completed", output: [m], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
      ];
    };
    const second = resp("resp_2", "two");
    const { evs, r } = fold([
      ...resp("resp_1", "one"),
      runItem("handoff_requested", {
        type: "handoff_call_item",
        rawItem: { type: "function_call", name: "transfer_to_billing_agent", callId: "call_ho_Y", status: "completed", arguments: "{}" },
        agent: { name: "triage_agent" },
      }),
      ...second.slice(0, 3),
      runItem("handoff_occurred", {
        type: "handoff_output_item",
        rawItem: { type: "function_call_result", name: "transfer_to_billing_agent", callId: "call_ho_Y", status: "completed", output: "Transferring to billing_agent" },
        sourceAgent: { name: "triage_agent" },
        targetAgent: { name: "billing_agent" },
      }),
      ...second.slice(3),
    ]);
    expect(evs.find((e) => e.type === "tool.done" && Reflect.get(e, "toolCallId") === "call_ho_Y")).toMatchObject({ turnId: "turn_resp_2", messageId: "turn_resp_2:call_ho_Y:result" });
    expect(holderOf(r, "call_ho_Y")).toMatchObject({ id: "turn_resp_2:call_ho_Y:result", role: "tool", turnId: "turn_resp_2" });
    expect(evs.find((e) => e.type === "handoff")).toMatchObject({ toAgentName: "billing_agent", turnId: "turn_resp_1" });
  });

  it("negative control: a result whose call this invoke started keeps landing on its call's message, with no messageId", () => {
    const FC = { type: "function_call", id: "fc_1", call_id: "call_1", name: "echo", arguments: "{}", status: "completed" };
    const { evs, r } = fold([
      rawModel({ type: "response.created", response: { id: "resp_2", model: "m" } }),
      rawModel({ type: "response.output_item.added", item: FC, output_index: 0 }),
      rawModel({ type: "response.output_item.done", item: FC, output_index: 0 }),
      rawModel({ type: "response.completed", response: { id: "resp_2", status: "completed", output: [FC], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }),
      out("call_1"),
    ]);
    const done = evs.find((e) => e.type === "tool.done");
    expect(done).toMatchObject({ toolCallId: "call_1", turnId: "turn_resp_2" });
    expect(done !== undefined && "messageId" in done).toBe(false);
    expect(holderOf(r, "call_1")).toMatchObject({ id: "msg_turn_resp_2", role: "assistant" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `tool.start.providerExecuted` (SPEC:632; tool-call block
// `providerExecuted`, SPEC:210; SPEC:496 "server already ran it; client MUST
// NOT execute"). An existing optional slot (R&D item 10 re-verify,
// 2026-09-23); claude and vercel already set it. Which item kinds OpenAI
// executes, per the installed runtime (agents-core 0.18.0
// dist/runner/modelOutputs.mjs):
//  - hosted_tool_call — always (:443-: resolved server-side, its own output).
//  - program — always: programmatic tool calling is a hosted tool
//    (`providerData.type:"programmatic_tool_calling"`, :23-28) and its
//    program_output arrives in the MODEL output (:435-441), never run locally.
//  - shell_call — only a hosted-container shell: "Hosted container shell is
//    executed by the API provider" (:511-517, keyed on the tool's environment
//    type); on the item that is `providerData.environment.type` (openai-node
//    7.22.0 `environment: ResponseLocalEnvironment | ResponseContainerReference
//    | null`, carried into providerData by agents-openai's converter :1318).
//  - tool_search_call — only `execution:"server"` (the item's own field).
//  - computer_call / apply_patch_call / function_call — client-executed: unset.
// Absent ⇒ key omitted (SPEC treats absent as not provider-executed).
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — tool.start.providerExecuted", () => {
  // In the order the SDK streams it: response.completed lists the call under
  // its raw type (a hosted call's raw type is its `name`), then the run-item.
  function called(rawItem: { [k: string]: JsonValue }): JsonValue[] {
    const rawType = rawItem.type === "hosted_tool_call" ? rawItem.name : rawItem.type;
    const listed: JsonValue = {
      type: rawType ?? null,
      id: rawItem.id ?? null,
      ...(rawItem.callId !== undefined ? { call_id: rawItem.callId } : {}),
      status: "completed",
    };
    return [
      rawModel({ type: "response.created", response: { id: "resp_oa13" } }),
      rawModel({ type: "response.completed", response: { id: "resp_oa13", status: "completed", output: [listed] } }),
      runItem("tool_called", { type: "tool_call_item", rawItem }),
    ];
  }
  function startOf(stream: JsonValue[]): AgEvent | undefined {
    const n = createOpenaiNormalizer();
    return stream
      .flatMap((e) => n.push(e))
      .concat(n.flush())
      .find((e) => e.type === "tool.start");
  }
  const SHELL = {
    type: "shell_call",
    callId: "call_sh",
    status: "completed",
    action: { commands: ["ls"] },
    id: "sh_1",
  };

  it("hosted_tool_call ⇒ providerExecuted:true", () => {
    const start = startOf(
      called({ type: "hosted_tool_call", id: "ws_1", name: "web_search_call", arguments: "{}", status: "completed", output: "ok" }),
    );
    expect(start).toMatchObject({ type: "tool.start", providerExecuted: true });
  });

  it("program (hosted programmatic tool calling) ⇒ providerExecuted:true", () => {
    const start = startOf(called({ type: "program", callId: "call_prog", code: "print(1)", fingerprint: "fp", id: "prog_1" }));
    expect(start).toMatchObject({ type: "tool.start", providerExecuted: true });
  });

  it("shell_call in a hosted container (environment.type container_reference) ⇒ providerExecuted:true", () => {
    const start = startOf(
      called({ ...SHELL, providerData: { environment: { type: "container_reference", container_id: "cntr_1" } } }),
    );
    expect(start).toMatchObject({ type: "tool.start", providerExecuted: true });
  });

  it("shell_call local / environment null / no providerData ⇒ no providerExecuted key (byte-identical)", () => {
    const bare = startOf(called(SHELL));
    expect(bare).not.toHaveProperty("providerExecuted");
    expect(startOf(called({ ...SHELL, providerData: { environment: { type: "local" } } }))).toEqual(bare);
    expect(startOf(called({ ...SHELL, providerData: { environment: null } }))).toEqual(bare);
    expect(startOf(called({ ...SHELL, providerData: { environment: "container" } }))).toEqual(bare);
  });

  it("tool_search execution:server ⇒ true; execution:client / absent ⇒ no key", () => {
    const search = (execution: string | undefined): JsonValue[] => [
      rawModel({ type: "response.created", response: { id: "resp_oa13_ts" } }),
      rawModel({
        type: "response.completed",
        response: { id: "resp_oa13_ts", status: "completed", output: [{ type: "tool_search_call", id: "ts_1", call_id: "call_ts", status: "completed" }] },
      }),
      runItem("tool_search_called", {
        type: "tool_search_call_item",
        rawItem: {
          type: "tool_search_call",
          callId: "call_ts",
          ...(execution !== undefined ? { execution } : {}),
          arguments: { query: "q" },
          id: "ts_1",
        },
      }),
    ];
    expect(startOf(search("server"))).toMatchObject({ providerExecuted: true });
    expect(startOf(search("client"))).not.toHaveProperty("providerExecuted");
    expect(startOf(search(undefined))).not.toHaveProperty("providerExecuted");
  });

  it("client-executed kinds (computer_call, apply_patch_call, raw function_call) ⇒ no providerExecuted key", () => {
    expect(
      startOf(called({ type: "computer_call", callId: "call_cu", status: "completed", action: { type: "screenshot" }, id: "cu_1" })),
    ).not.toHaveProperty("providerExecuted");
    expect(
      startOf(
        called({
          type: "apply_patch_call",
          callId: "call_ap",
          status: "completed",
          operation: { type: "update_file", path: "a.txt", diff: "-a\n+b" },
          id: "ap_1",
        }),
      ),
    ).not.toHaveProperty("providerExecuted");
    expect(
      startOf([
        rawModel({ type: "response.created", response: { id: "resp_oa13_fc" } }),
        rawModel({ type: "response.output_item.added", item: { id: "fc_1", type: "function_call", call_id: "call_fc", name: "echo" } }),
      ]),
    ).not.toHaveProperty("providerExecuted");
  });

  it("fold: the tool-call block carries providerExecuted:true for a hosted call", () => {
    const n = createOpenaiNormalizer();
    const r = new Reducer();
    const stream = [
      ...called({ type: "hosted_tool_call", id: "ws_2", name: "web_search_call", arguments: "{}", status: "completed", output: "ok" }),
    ];
    for (const e of stream) for (const ev of n.push(e)) r.push(ev);
    for (const ev of n.flush()) r.push(ev);
    expect(r.needsResync).toBe(false);
    const block = r
      .result()
      .messages.flatMap((m) => m.content)
      .find((b) => b.type === "tool-call");
    expect(block).toMatchObject({ providerExecuted: true });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// IS — ids the facet MINTS are unique across invokes (the fresh-turn rule;
// delivery integrity; INV-BLOCK collision-free derived ids). A reference host
// folds every invoke of a conversation into ONE Reducer; the
// old per-normalizer counters (`turn_openai_<n>`, `turn_handoff_<n>`) repeated
// across invokes. Now each normalizer draws a random `openai_<16 hex>` stem once
// (outside withAtomicPush's inner factory), or takes the host's `invokeId`.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — IS minted ids are unique across invokes folded into one Reducer", () => {
  // No response.created: the facet mints the fallback turn id.
  const FALLBACK_INVOKE: JsonValue[] = [rawModel({ type: "response.output_text.delta", item_id: "msg_fb", delta: "hi" })];
  // Each invoke has its own (wire-unique) response id; only the MINTED
  // subagent turn id is under test. The transfer is the function_call the
  // model emitted (as on the live wire, handoff-gpt6sol): its result rides
  // handoff_occurred (HO), so the round's close waits for it.
  const handoffInvoke = (respId: string): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: respId } }),
    rawModel({ type: "response.output_item.added", item: { id: "fc_h", type: "function_call", call_id: "call_h", name: "transfer_to_helper" } }),
    rawModel({ type: "response.completed", response: { id: respId, status: "completed" } }),
    runItem("handoff_requested", {
      type: "handoff_call_item",
      rawItem: { type: "function_call", name: "transfer_to_helper", callId: "call_h", status: "completed", arguments: "{}" },
      agent: { name: "spike" },
    }),
    runItem("handoff_occurred", {
      type: "handoff_output_item",
      rawItem: { type: "function_call_result", name: "transfer_to_helper", callId: "call_h", status: "completed", output: "{}" },
      sourceAgent: { name: "spike" },
      targetAgent: { name: "helper" },
    }),
  ];
  function invoke(stream: JsonValue[], options?: { invokeId?: string }): AgEvent[] {
    const n = createOpenaiNormalizer(options);
    return stream.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function turnIds(evs: AgEvent[]): unknown[] {
    return evs.filter((e) => e.type === "turn.start" || e.type === "subagent.start").map((e) => Reflect.get(e, "turnId"));
  }
  function foldTogether(...invokes: AgEvent[][]): Reducer {
    const r = new Reducer();
    // Each invoke restarts seq at 0 (a backward jump folds normally, INV-SEQ).
    for (const evs of invokes) for (const e of evs) r.push(e);
    return r;
  }

  it("two FALLBACK-path invokes (no response.created) ⇒ distinct turn ids; one Reducer folds both without parking", () => {
    const a = invoke(FALLBACK_INVOKE);
    const b = invoke(FALLBACK_INVOKE);
    const [ta] = turnIds(a);
    const [tb] = turnIds(b);
    expect(typeof ta).toBe("string");
    expect(ta).not.toBe(tb);
    expect(String(ta)).toMatch(/^turn_openai_[0-9a-f]{16}_1$/);
    const r = foldTogether(a, b);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.map((t) => t.turnId)).toEqual([ta, tb]);
  });

  it("two HANDOFF invokes ⇒ distinct subagent turn ids; one Reducer folds both without parking", () => {
    const a = invoke(handoffInvoke("resp_h1"));
    const b = invoke(handoffInvoke("resp_h2"));
    const subA = a.find((e) => e.type === "subagent.start");
    const subB = b.find((e) => e.type === "subagent.start");
    expect(Reflect.get(subA ?? {}, "turnId")).not.toBe(Reflect.get(subB ?? {}, "turnId"));
    expect(String(Reflect.get(subA ?? {}, "turnId"))).toMatch(/^turn_openai_[0-9a-f]{16}_handoff_1$/);
    expect(foldTogether(a, b).needsResync).toBe(false);
  });

  it("two host-error sentinels with no turn open ⇒ distinct terminal turns", () => {
    const sentinel = [
      { type: "__host_error__", code: "max_turns", message: "Max turns (8) exceeded" } satisfies JsonValue,
    ];
    const a = invoke(sentinel);
    const b = invoke(sentinel);
    expect(turnIds(a)[0]).not.toBe(turnIds(b)[0]);
    expect(foldTogether(a, b).needsResync).toBe(false);
  });

  it("a host-supplied invokeId makes the minted ids deterministic (replay, tests)", () => {
    expect(turnIds(invoke(FALLBACK_INVOKE, { invokeId: "inv_A" }))).toEqual(["turn_inv_A_1"]);
    expect(turnIds(invoke(handoffInvoke("resp_h"), { invokeId: "inv_A" }))).toEqual(["turn_resp_h", "turn_inv_A_handoff_1"]);
  });

  it("withAtomicPush rebuild keeps the SAME random stem: a throw after a fallback open ⇒ one turn, its id unchanged through the rebuild", () => {
    const n = createOpenaiNormalizer();
    const evs = [
      ...FALLBACK_INVOKE,
      runItem("tool_called", { type: "tool_call_item" }), // malformed: drive() throws → rebuild
      rawModel({ type: "response.output_text.delta", item_id: "msg_fb", delta: " there" }),
    ]
      .flatMap((e) => n.push(e))
      .concat(n.flush());
    const starts = evs.filter((e) => e.type === "turn.start");
    expect(starts).toHaveLength(1);
    expect(evs.filter((e) => e.type === "error")).toHaveLength(1);
    const tid = Reflect.get(starts[0] ?? {}, "turnId");
    expect(evs.find((e) => e.type === "turn.abort")).toMatchObject({ turnId: tid });
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.flatMap((m) => m.content).find((b) => b.type === "text")).toMatchObject({ text: "hi there" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// O1 — the honest flush (the fold/flush ruling, A.5 + A.6 openai;
// §10 item 26's OpenAI leg). The real-order approval interruption is
// function_call → response.completed (usage U) → tool_called →
// tool_approval_requested → end of stream (the live leg-1 capture). It
// used to flush as turn.done{success}: now `paused`, asks naming
// approval_<callId>, the stashed finishReason and usage U.
// ─────────────────────────────────────────────────────────────────────────────

describe("createOpenaiNormalizer — O1 honest flush (fold/flush option 1)", () => {
  const U = { input_tokens: 110, output_tokens: 56, total_tokens: 166 };
  function approvalRound(respId: string, callId: string, opts: { ask: boolean; completed?: { [k: string]: JsonValue } }): JsonValue[] {
    return [
      rawModel({ type: "response.created", response: { id: respId } }),
      rawModel({ type: "response.output_item.added", item: { id: `fc_${callId}`, type: "function_call", call_id: callId, name: "echo" } }),
      rawModel({ type: "response.function_call_arguments.done", item_id: `fc_${callId}`, arguments: '{"message":"x"}' }),
      rawModel({ type: "response.completed", response: { id: respId, status: "completed", usage: U, ...(opts.completed ?? {}) } }),
      runItem("tool_called", {
        type: "tool_call_item",
        rawItem: { type: "function_call", name: "echo", callId, status: "completed", arguments: '{"message":"x"}' },
      }),
      ...(opts.ask
        ? [
            runItem("tool_approval_requested", {
              type: "tool_approval_item",
              rawItem: { type: "function_call", name: "echo", callId, status: "completed", arguments: '{"message":"x"}' },
            }),
          ]
        : []),
    ];
  }
  function run(s: JsonValue[]): AgEvent[] {
    const n = createOpenaiNormalizer();
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  }
  function fold(evs: AgEvent[]): Reducer {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  }

  it("§10.26 leg: the approval interruption flushes EXACTLY one terminal — turn.done{paused, asks:[approval_<callId>]}, the finish reason paused and usage U; never success, never abort", () => {
    const evs = run(approvalRound("resp_ap", "call_ap", { ask: true }));
    const terminals = evs.filter((e) => e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error");
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({
      type: "turn.done",
      turnId: "turn_resp_ap",
      outcome: { type: "paused", asks: [{ askId: expect.stringMatching(/^approval_call_ap@[0-9a-f]{32}$/), kind: "approval", toolCallId: "call_ap" }] },
      finishReason: "paused",
      usage: { inputTokens: 110, outputTokens: 56 },
    });
    // The hitl.ask the pause names was emitted before it.
    const types = evs.map((e) => e.type);
    expect(types.indexOf("hitl.ask")).toBeLessThan(types.indexOf("turn.done"));
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns[0]).toMatchObject({ outcome: { type: "paused" } });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("§10.26 leg: the same stream WITHOUT tool_approval_requested ⇒ turn.abort{stream-truncated} and a message.end carrying usage U", () => {
    const evs = run(approvalRound("resp_na", "call_na", { ask: false }));
    expect(evs.filter((e) => e.type === "turn.done")).toHaveLength(0);
    expect(evs.find((e) => e.type === "turn.abort")).toMatchObject({ turnId: "turn_resp_na", reason: "stream-truncated" });
    expect(evs.find((e) => e.type === "message.end")).toMatchObject({ usage: { inputTokens: 110, outputTokens: 56 } });
    expect(fold(evs).needsResync).toBe(false);
  });

  it("a NON-success deferred close (content_filter, tool still pending) is released VERBATIM at flush", () => {
    const evs = run(approvalRound("resp_cf", "call_cf", { ask: false, completed: { incomplete_details: { reason: "content_filter" } } }));
    const done = evs.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({ turnId: "turn_resp_cf", outcome: { type: "error" }, finishReason: "safety_blocked" });
    expect(evs.some((e) => e.type === "turn.abort")).toBe(false);
  });

  it("message.end in insertion order: an OLDER stashed round's message ends before the live response's", () => {
    const evs = run([
      ...approvalRound("resp_old", "call_old", { ask: false }),
      rawModel({ type: "response.created", response: { id: "resp_live" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_live", delta: "partial" }),
    ]);
    const ends = evs.filter((e) => e.type === "message.end").map((e) => Reflect.get(e, "id"));
    expect(ends).toEqual(["msg_turn_resp_old", "msg_turn_resp_live"]);
    expect(evs.some((e) => e.type === "turn.done")).toBe(false);
    const r = fold(evs);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.every((t) => t.outcome?.type === "aborted")).toBe(true);
  });

  it("a host-terminal event while an approval round's close is deferred releases that round's turn.done paused with its asks, then exactly one other top-level turn closes turn.error with the host's code; two invokes in one fold give distinct error-turn ids", () => {
    const invoke = (invokeId: string, respId: string, callId: string): AgEvent[] => {
      const n = createOpenaiNormalizer({ invokeId });
      return [
        ...approvalRound(respId, callId, { ask: true }),
        { type: "__host_error__", code: "max_turns", message: "Max turns (8) exceeded" } satisfies JsonValue,
      ]
        .flatMap((e) => n.push(e))
        .concat(n.flush());
    };
    const errorTurnIds: string[] = [];
    const both = new Reducer();
    for (const [invokeId, respId, callId] of [
      ["inv1", "resp_hp1", "call_hp1"],
      ["inv2", "resp_hp2", "call_hp2"],
    ] as const) {
      const evs = invoke(invokeId, respId, callId);
      const round = `turn_${respId}`;
      // The released close: paused, naming the round's ask, with the finish reason of a pause and the round's usage.
      const done = evs.filter((e) => e.type === "turn.done");
      expect(done).toHaveLength(1);
      expect(done[0]).toMatchObject({
        turnId: round,
        outcome: { type: "paused", asks: [{ askId: expect.stringMatching(new RegExp(`^approval_${callId}@[0-9a-f]{32}$`)), kind: "approval", toolCallId: callId }] },
        finishReason: "paused",
        usage: { inputTokens: 110, outputTokens: 56 },
      });
      // Exactly one other top-level turn opens, after the release, and closes turn.error with the host's code.
      const starts = evs.filter((e) => e.type === "turn.start");
      expect(starts.map((e) => Reflect.get(e, "turnId"))[0]).toBe(round);
      const others = starts.filter((e) => Reflect.get(e, "turnId") !== round);
      expect(others).toHaveLength(1);
      expect(Reflect.get(others[0] as AgEvent, "parentTurnId")).toBeUndefined();
      const errorTurn = String(Reflect.get(others[0] as AgEvent, "turnId"));
      expect(evs.indexOf(others[0] as AgEvent)).toBeGreaterThan(evs.indexOf(done[0] as AgEvent));
      expect(evs.filter((e) => e.type === "turn.error")).toMatchObject([{ turnId: errorTurn, code: "max_turns", message: "Max turns (8) exceeded" }]);
      expect(evs.filter((e) => e.type === "turn.abort")).toEqual([]);
      expect(fold(evs).needsResync).toBe(false);
      errorTurnIds.push(errorTurn);
      for (const e of evs) both.push(e);
    }
    expect(new Set(errorTurnIds).size).toBe(2);
    expect(both.needsResync).toBe(false);
    expect(both.result().turns.map((t) => t.outcome?.type)).toEqual(["paused", "error", "paused", "error"]);
  });

  it("host error while an approval waits ⇒ the turn closes as paused, and the error gets a turn of its own", () => {
    const evs = run([...approvalRound("resp_he", "call_he", { ask: true }), { type: "__host_error__", code: "max_turns", message: "Max turns (8) exceeded" }]);
    const [paused, error, ...more] = evs.filter((e) => e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error");
    expect(paused).toMatchObject({ type: "turn.done", turnId: "turn_resp_he", outcome: { type: "paused" } });
    expect(error).toMatchObject({ type: "turn.error", code: "max_turns" });
    expect(error).not.toMatchObject({ turnId: "turn_resp_he" });
    expect(more).toEqual([]);
    expect(fold(evs).needsResync).toBe(false);
  });

  it("host error while a call waits for its result, with no question ⇒ the run's turn closes as that error", () => {
    const evs = run([...approvalRound("resp_he", "call_he", { ask: false }), { type: "__host_error__", code: "max_turns", message: "Max turns (8) exceeded" }]);
    expect(evs.filter((e) => e.type.startsWith("turn."))).toMatchObject([{ type: "turn.start" }, { type: "turn.error", turnId: "turn_resp_he", code: "max_turns" }]);
    expect(fold(evs).needsResync).toBe(false);
  });
});

describe("createOpenaiNormalizer — a vendor JSON string's nesting depth", () => {
  // A JSON array nested `n` deep: the root array is at depth 0, the innermost
  // at depth n - 1. Core's JSON_SAFE_MAX_DEPTH (1000) admits n = 1000 whole.
  const nested = (n: number): string => "[".repeat(n) + "]".repeat(n);
  const depthOf = (v: unknown): number => {
    let max = 0;
    const stack: Array<[unknown, number]> = [[v, 0]];
    while (stack.length > 0) {
      const [x, d] = stack.pop() as [unknown, number];
      if (x === null || typeof x !== "object") continue;
      max = Math.max(max, d);
      for (const c of Object.values(x)) stack.push([c, d + 1]);
    }
    return max;
  };
  const innermost = (v: unknown): unknown => {
    let x = v;
    while (Array.isArray(x) && x.length > 0) x = x[0];
    return x;
  };
  function check(evs: AgEvent[]): Reducer {
    const r = new Reducer();
    for (const e of evs) {
      expect(depthOf(e)).toBeLessThanOrEqual(AG_EVENT_MAX_DEPTH);
      // The reference consumer takes every event as itself, never as an ignored stub.
      expect(ingestAgEvent(JsonValue.parse(e))?.type).toBe(e.type);
      r.push(e);
    }
    expect(r.needsResync).toBe(false);
    return r;
  }
  const U = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
  const functionRound = (args: string): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: "resp_jd" } }),
    rawModel({ type: "response.output_item.added", item: { id: "fc_jd", type: "function_call", call_id: "call_jd", name: "echo", arguments: "" } }),
    rawModel({ type: "response.function_call_arguments.done", item_id: "fc_jd", arguments: args }),
    rawModel({ type: "response.completed", response: { id: "resp_jd", status: "completed", usage: U } }),
  ];
  const run = (s: JsonValue[]): AgEvent[] => {
    const n = createOpenaiNormalizer({ invokeId: "inv1", carryOriginal: true });
    return s.flatMap((e) => n.push(e)).concat(n.flush());
  };
  const unparsed = (evs: AgEvent[]) => evs.filter((e) => e.type === "ext.openai.unparsed");

  it.each([
    ["at the bound", JSON_SAFE_MAX_DEPTH, false],
    ["one past the bound", JSON_SAFE_MAX_DEPTH + 1, true],
    ["past the bound", JSON_SAFE_MAX_DEPTH + 100, true],
  ] as const)("function-call arguments nested %s reach tool.args.assembled inside the event depth bound", (_label, n, capped) => {
    const raw = nested(n);
    const evs = run(functionRound(raw));
    check(evs);
    const input = Reflect.get(evs.find((e) => e.type === "tool.args.assembled") ?? {}, "input");
    // depthOf counts containers; the mark that replaces a cut node is a string at JSON_SAFE_MAX_DEPTH.
    expect(depthOf(input)).toBe(capped ? JSON_SAFE_MAX_DEPTH - 1 : n - 1);
    expect(innermost(input)).toEqual(capped ? JSON_SAFE_MAX_DEPTH_MARK : []);
    // A cut value keeps the arguments verbatim on the ext carry; a whole one adds nothing.
    expect(unparsed(evs)).toMatchObject(capped ? [{ unit: "member", name: "arguments", native: raw }] : []);
  });

  it.each([
    ["at the bound", JSON_SAFE_MAX_DEPTH, false],
    ["one past the bound", JSON_SAFE_MAX_DEPTH + 1, true],
    ["past the bound", JSON_SAFE_MAX_DEPTH + 100, true],
  ] as const)("a hosted MCP call's arguments nested %s reach tool.args.assembled inside the event depth bound", (_label, n, capped) => {
    const raw = nested(n);
    const MCP = { type: "mcp_call", id: "mcp_jd", server_label: "deepwiki", name: "ask_question", arguments: raw, output: "ok", error: null };
    const { output, ...providerData } = MCP;
    const evs = run([
      rawModel({ type: "response.created", response: { id: "resp_jh" } }),
      rawModel({ type: "response.completed", response: { id: "resp_jh", status: "completed", output: [MCP], usage: U } }),
      runItem("tool_called", { type: "tool_call_item", rawItem: { type: "hosted_tool_call", id: "mcp_jd", name: "mcp_call", status: "completed", output, providerData } }),
    ]);
    check(evs);
    const input = Reflect.get(evs.find((e) => e.type === "tool.args.assembled") ?? {}, "input");
    // depthOf counts containers; the mark that replaces a cut node is a string at JSON_SAFE_MAX_DEPTH.
    expect(depthOf(input)).toBe(capped ? JSON_SAFE_MAX_DEPTH - 1 : n - 1);
    expect(innermost(input)).toEqual(capped ? JSON_SAFE_MAX_DEPTH_MARK : []);
    expect(unparsed(evs)).toMatchObject(capped ? [{ unit: "member", name: "arguments", native: raw }] : []);
  });

  it.each([
    ["at the bound", JSON_SAFE_MAX_DEPTH, false],
    ["one past the bound", JSON_SAFE_MAX_DEPTH + 1, true],
    ["past the bound", JSON_SAFE_MAX_DEPTH + 100, true],
  ] as const)("a tool's string output whose structuredContent is nested %s reaches tool.done inside the event depth bound", (_label, n, capped) => {
    // The output object is one level above structuredContent, so its array
    // starts at depth 1 of the parsed value.
    const out = `{"structuredContent":{"v":${nested(n - 2)}}}`;
    const evs = run([
      ...functionRound("{}"),
      runItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_jd", status: "completed", output: out },
        output: out,
      }),
    ]);
    check(evs);
    const done = evs.find((e) => e.type === "tool.done");
    const sc = Reflect.get(done ?? {}, "structuredContent");
    expect(depthOf(sc)).toBe(capped ? JSON_SAFE_MAX_DEPTH - 2 : n - 2);
    expect(innermost(Reflect.get(sc ?? {}, "v"))).toEqual(capped ? JSON_SAFE_MAX_DEPTH_MARK : []);
    // The output string rides the tool result whole either way.
    expect(JSON.stringify(Reflect.get(done ?? {}, "content"))).toContain(JSON.stringify(out).slice(1, 40));
  });
});

describe("the ask id that the README tells hosts to use for an approval the stream does not show", () => {
  it("is the converter's own, for a function, a shell and a hosted MCP call", () => {
    // Hosts copy this. No code of the README makes an id by hand: that one would be another question for the same call.
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain("for (const { ask } of createOpenaiInput().openAsks(stream.state)) agEvents.push(...n.push({ type: OPENAI_HOST_ASK, ask }));");
    expect(readme).not.toContain("`approval_${");
    const items: { [k: string]: JsonValue }[] = [
      { type: "function_call", callId: "call_1", id: "fc_1", name: "t", arguments: "{}", status: "completed" },
      { type: "shell_call", callId: "call_2", id: "sh_1", action: { commands: ["ls"] }, status: "completed" },
      { type: "hosted_tool_call", id: "mcpr_1", name: "mcp_approval_request", status: "completed", providerData: { type: "mcp_approval_request", id: "mcpr_1" } },
    ];
    for (const rawItem of items) {
      const callId = "callId" in rawItem ? rawItem.callId : rawItem.id;
      const n = createOpenaiNormalizer({ invokeId: "inv_r", threadId: "t_r" });
      const asks = n.push({ type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem } }).filter((ev) => ev.type === "hitl.ask");
      const [open] = createOpenaiInput().openAsks({ getInterruptions: () => [{ rawItem }], approve: () => undefined, reject: () => undefined, addInput: () => undefined });
      expect(asks).toMatchObject([{ ...open?.ask, kind: "approval", toolCallId: callId }]);
    }
  });
});

describe("createOpenaiNormalizer — an output item this version does not map is named", () => {
  // The SDK makes no run-item from these, so the raw events are the only trace of them.
  const secret = "PRIVATE";
  const custom = { type: "custom_tool_call", id: "ct_1", call_id: "c1", name: secret, input: secret };
  const answer = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answer", annotations: [] }] };
  const reply = (id: string, items: JsonValue[], live = true): JsonValue[] => [
    rawModel({ type: "response.created", response: { id } }),
    ...(live ? items.flatMap((item, output_index) => [rawModel({ type: "response.output_item.added", output_index, item }), rawModel({ type: "response.output_item.done", output_index, item })]) : []),
    rawModel({ type: "response.output_text.delta", item_id: "msg_1", delta: "Answer" }),
    rawModel({ type: "response.completed", response: { id, status: "completed", output: [...items, answer] } }),
    runItem("message_output_created", { type: "message_output_item", rawItem: answer }),
  ];
  const fold = (natives: JsonValue[]): { named: unknown[]; evs: AgEvent[]; texts: string[]; resync: boolean; turns: unknown[] } => {
    const n = createOpenaiNormalizer({ invokeId: "inv_u", threadId: "t_u" });
    const evs = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
    const r = new Reducer();
    evs.forEach((e) => r.push(AgEvent.parse(e)));
    const named = evs.flatMap((e) => (e.type === "ext.openai.unparsed" ? [Reflect.get(e, "unit") === "part" && Reflect.get(e, "reason") === "unknown" ? Reflect.get(e, "name") : e] : []));
    return { named, evs, texts: r.result().messages.flatMap((m) => m.content).flatMap((b) => (b.type === "text" ? [b.text] : [])), resync: r.needsResync, turns: r.result().turns.map((t) => t.outcome?.type) };
  };

  it.each([["live", true], ["only in the terminal output", false]])("%s: once, by its type, never with its content; the reply is unchanged", (_how, live) => {
    const { named, evs, texts, resync, turns } = fold(reply("r1", [custom], live));
    expect(named).toEqual(["custom_tool_call"]);
    expect(JSON.stringify(evs)).not.toContain(secret);
    // Nobody can say what follows such an item: the turn stays open without the app's word.
    expect([texts, resync, turns]).toEqual([["Answer"], false, ["aborted"]]);
    expect(fold([...reply("r1", [custom], live), { type: "__host_complete__" }]).turns).toEqual(["success"]);
  });

  it("each one: two of a type, with and without ids, in one reply and in two", () => {
    const bare = { type: "zz_new", value: secret };
    expect(fold(reply("r1", [custom, { ...custom, id: "ct_2" }, bare, bare])).named).toEqual(["custom_tool_call", "custom_tool_call", "zz_new", "zz_new"]);
    expect(fold([...reply("r1", [bare]), ...reply("r2", [bare])]).named).toHaveLength(2);
  });

  it("as it arrives, so a stream cut before the reply ends names it too; an event with no index is matched by the id", () => {
    const done = rawModel({ type: "response.output_item.done", item: custom });
    expect(fold([rawModel({ type: "response.created", response: { id: "r1" } }), done]).named).toEqual(["custom_tool_call"]);
    const [created, , , ...rest] = reply("r1", [custom]);
    expect(fold([created!, done, ...rest]).named).toHaveLength(1);
  });

  it("with no response.created: still once", () => {
    const [, ...rest] = reply("r1", [{ type: "zz_new" }]);
    expect(fold(rest)).toMatchObject({ named: ["zz_new"], resync: false, turns: ["aborted"] });
  });

  it("a type that is no plain name is not repeated", () => {
    for (const type of [`${secret} text`, "x".repeat(65), "", 7, null]) {
      const { named, evs } = fold(reply("r1", [{ type, id: "z1" }]));
      expect(named).toEqual([undefined]);
      expect(JSON.stringify(evs)).not.toContain(secret);
    }
    expect(fold(reply("r1", ["text", null, 3, ["x"]])).named).toHaveLength(4);
  });

  it("from a model that is not on the Responses API: an unknown item is named, a hosted tool of any name is not", () => {
    const wrapped = (data: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data });
    const hosted = { type: "hosted_tool_call", id: "h1", name: "some_search", status: "completed", output: "R" };
    const text = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answer" }] };
    const { named, texts, resync } = fold([
      wrapped({ type: "response_started" }),
      wrapped({ type: "response_done", response: { id: "r1", output: [hosted, { type: "unknown", id: "u1", providerData: { value: secret } }, text] } }),
      runItem("tool_called", { type: "tool_call_item", rawItem: hosted }),
      runItem("message_output_created", { type: "message_output_item", rawItem: text }),
    ]);
    expect(named).toEqual(["unknown"]);
    expect([texts, resync]).toEqual([["Answer"], false]);
  });

  it("an item that is mapped is not named", () => {
    const known: JsonValue[] = [
      { type: "reasoning", id: "rs_1", summary: [] },
      { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q" } },
      { type: "shell_call_output", id: "so_1", call_id: "c", output: [], status: "completed" },
      { type: "compaction", id: "cmp_1", encrypted_content: "b" },
    ];
    expect(fold(reply("r1", known)).named).toEqual([]);
  });

  it("a content part of a message that is neither text nor a refusal is named by its type", () => {
    const odd = { ...answer, content: [...answer.content, { type: "zz_part", value: secret }] };
    const natives = [
      rawModel({ type: "response.created", response: { id: "r1" } }),
      rawModel({ type: "response.output_text.delta", item_id: "msg_1", delta: "Answer" }),
      rawModel({ type: "response.output_item.done", output_index: 0, item: odd }),
      rawModel({ type: "response.completed", response: { id: "r1", status: "completed", output: [odd] } }),
    ];
    const { evs, texts } = fold(natives);
    expect(evs.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ unit: "part", reason: "unknown", name: "zz_part" }]);
    expect(evs.filter((e) => e.type === "ext.openai.unparsed")).toHaveLength(1);
    expect(JSON.stringify(evs)).not.toContain(secret);
    expect(texts).toEqual(["Answer"]);
  });
});

describe("the README on events that clients must not see", () => {
  /** A sentence that tells a reader to take an event out of the stream. */
  const removes = (prose: string): string[] =>
    prose
      .replace(/```[\s\S]*?```/g, "")
      .split("\n")
      .filter((line) => !line.startsWith("|"))
      .join(" ")
      .split(/(?<=[.:;!?])\s+/)
      // The verb, then the event as its object, with no "don't" or "never" just before.
      .filter((x) => /(?<!\b(?:don't|not|never) )\b(?:remove|drop|delete|discard|skip|omit|filter out|leave out|leave|take out|strip) (?:(?!before|from|when)\S+ ){0,3}?(?:events?\b|`ext\.)/i.test(x));

  it("never says to remove one; control: the check finds such a sentence", () => {
    expect(removes(readFileSync(new URL("../README.md", import.meta.url), "utf8"))).toEqual([]);
    for (const bad of ["If your clients must not see that,\nremove `ext.openai.unparsed` events on your server.", "Filter out these events first.", "Then drop the event.", "Never mind: skip such an event."]) expect(removes(bad)).toHaveLength(1);
    for (const good of ["Don't drop the event: `seq` must stay without gaps.", "Do not leave an event out.", "Remove tool inputs before events go to clients."]) expect(removes(good)).toEqual([]);
  });

  it("an emptied event keeps the client going; control: a removed one stops it", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const parts: JsonValue[] = [{ type: "output_text", text: "hi" }, { type: "audio", audio: "B", transcript: "private" }, { type: "output_text", text: " there" }];
    const done: JsonValue = { type: "raw_model_stream_event", data: { type: "response_done", response: { id: "r1", usage: {}, output: [{ type: "message", role: "assistant", id: "m1", status: "completed", content: parts }] } } };
    const evs = [...n.push(done), ...n.flush()];
    const hidden = (ev: AgEvent): boolean => ev.type === "ext.openai.unparsed";
    const folded = (list: AgEvent[]): Reducer => {
      const r = new Reducer();
      for (const ev of list) r.push(ev);
      return r;
    };
    expect(evs.filter(hidden)).toHaveLength(1);
    const emptied = evs.map((ev): AgEvent => (hidden(ev) ? { type: "ext.openai.unparsed", seq: ev.seq } : ev));
    expect(JSON.stringify(emptied)).not.toContain("private");
    expect(folded(emptied).needsResync).toBe(false);
    expect(folded(emptied).result()).toEqual(folded(evs).result());
    expect(folded(evs.filter((ev) => !hidden(ev))).needsResync).toBe(true);
  });
});
