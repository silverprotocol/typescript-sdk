import { describe, it, expect, vi } from "vitest";
import { AgEvent, AgReduceResult, JsonValue, Reducer, StreamAssembler, toJsonValue, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";
import {
  ADK_HOST_ERROR_TYPE,
  ADK_PROMPT_BLOCK_REASONS,
  createAdkNormalizer,
  isLossyFinishReason,
  mapFinishReason,
  type AdkEvent,
  type AdkNormalizerOptions,
  type AdkPart,
} from "./index.js";

/** Build one ADK Event (a Gemini Content + event metadata). */
function event(parts: AdkPart[], extra: Partial<AdkEvent> = {}): AdkEvent {
  return { content: { role: "model", parts }, invocationId: "inv_fixture_1", ...extra };
}

/** Serialize an AdkEvent to JsonValue — the cassette/wire boundary the normalizer
 *  consumes. Wire projection: toJsonValue materializes the native
 *  event as plain JsonValue. */
function toJson(e: AdkEvent): JsonValue {
  return toJsonValue(e);
}

/** Drive a list of events through one normalizer instance, then flush. */
function run(events: AdkEvent[], options: { carryOriginal?: boolean } = {}): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "adk", ...options });
  const out: AgEvent[] = [];
  for (const e of events) out.push(...n.push(toJson(e)));
  out.push(...n.flush());
  return out;
}

/** Push a native whose mapping fails at one call of the assembler's method. No
 *  input is known to make a mapping fail, so the failure is made here. */
function pushFailing(n: ReturnType<typeof createAdkNormalizer>, native: JsonValue, at: "openTurn" | "contentBlock" = "openTurn"): AgEvent[] {
  const failing = vi.spyOn(StreamAssembler.prototype, at).mockImplementationOnce(() => {
    throw new TypeError("SECRET_in_error_message");
  });
  try {
    return n.push(native);
  } finally {
    failing.mockRestore();
  }
}

describe("createAdkNormalizer — text turn lifecycle", () => {
  it("opens a turn, streams an incremental delta, and closes on the final aggregate", () => {
    const out = run([
      event([{ text: "Hello " }], { partial: true, finishReason: "STOP" }),
      event([{ text: "Hello world" }], { partial: false, finishReason: "STOP" }),
    ]);
    const types = out.map((e) => e.type);
    // turn.start + message.start (synthesized), the streamed delta block, then close.
    expect(types).toContain("turn.start");
    // The partial streams "Hello " (1 delta); the aggregate grows past the stream so
    // the residual tail "world" is emitted as a second delta — 2 text.delta total.
    expect(types.filter((t) => t === "text.delta")).toHaveLength(2);
    expect(types).toContain("turn.done");
    const delta = out.find((e) => e.type === "text.delta");
    expect(delta).toMatchObject({ delta: "Hello " });
    const residual = out
      .filter((e) => e.type === "text.delta")
      .map((e) => (e as { delta: string }).delta);
    // The aggregate's residual tail "world" is streamed if not a prefix; here "Hello world"
    // is NOT a prefix of "Hello " so the residual "world" rides as a second delta block.
    expect(residual).toEqual(["Hello ", "world"]);
  });

  it("does NOT close the turn on a function-call aggregate (not is_final_response)", () => {
    const out = run([
      event([{ functionCall: { name: "echo", args: { text: "hi" }, id: "adk-1" } }], {
        partial: false,
        finishReason: "STOP",
      }),
    ]);
    // A partial:false event carrying a functionCall is NOT final → turn stays open until flush.
    const beforeFlush = out.filter((e) => e.type === "turn.done");
    const abortOnFlush = out.filter((e) => e.type === "turn.abort");
    // The pending tool call never resolved before the stream ended, so flush()
    // truthfully aborts the still-open turn as stream-truncated — NEVER a
    // fabricated success close (audit M21). Assert neither is emitted by the
    // function-call event itself: drive it without flush.
    const n = createAdkNormalizer({ invokeId: "adk" });
    const driven = n.push(
      JSON.parse(
        JSON.stringify(
          event([{ functionCall: { name: "echo", args: { text: "hi" }, id: "adk-1" } }], {
            partial: false,
            finishReason: "STOP",
          })
        )
      )
    );
    expect(driven.map((e) => e.type)).not.toContain("turn.done");
    expect(driven.map((e) => e.type)).not.toContain("turn.abort");
    expect(beforeFlush).toHaveLength(0);
    expect(abortOnFlush).toHaveLength(1); // flush aborts the still-open turn (stream-truncated)
  });

  it("maps STOP to the neutral 'stop' finishReason", () => {
    expect(mapFinishReason("STOP")).toBe("stop");
  });

  it("maps the genai ≥2.16 tool-call finish reasons", () => {
    expect(mapFinishReason("UNEXPECTED_TOOL_CALL")).toBe("unexpected_tool_call");
    // No first-class home yet — interim "other"; the wire string rides
    // provider-raw via the isLossyFinishReason carry (asserted below).
    expect(mapFinishReason("TOO_MANY_TOOL_CALLS")).toBe("other");
    expect(isLossyFinishReason("TOO_MANY_TOOL_CALLS")).toBe(true);
    expect(isLossyFinishReason("UNEXPECTED_TOOL_CALL")).toBe(false);
    expect(isLossyFinishReason("STOP")).toBe(false);
  });

  it("carries a lossy finishReason as message.metadata before the close (TOO_MANY_TOOL_CALLS)", () => {
    const out = run([
      event([{ text: "done" }], {
        partial: false,
        turnComplete: true,
        finishReason: "TOO_MANY_TOOL_CALLS",
      }),
    ]);
    const carries = out.filter((e) => e.type === "message.metadata");
    expect(carries).toHaveLength(1);
    // Same channel + key as the vercel-ai facet's raw-finish carry.
    expect(carries[0]).toMatchObject({
      metadata: { rawFinishReason: "TOO_MANY_TOOL_CALLS" },
    });
    // The carry lands BEFORE the message seals.
    expect(out.findIndex((e) => e.type === "message.metadata")).toBeLessThan(
      out.findIndex((e) => e.type === "message.end")
    );
    expect(out.find((e) => e.type === "turn.done")).toMatchObject({ finishReason: "other" });
    // draft.4 (SPEC.md:941, §10 item 23): the verbatim native value rides the
    // turn.done companion as well.
    expect(out.find((e) => e.type === "turn.done")).toMatchObject({ finishReasonRaw: "TOO_MANY_TOOL_CALLS" });
  });

  it("carries an UNRECOGNIZED finishReason as message.metadata and maps it to 'unknown'", () => {
    const out = run([
      event([{ text: "done" }], {
        partial: false,
        turnComplete: true,
        finishReason: "SOME_FUTURE_REASON",
      }),
    ]);
    expect(out.find((e) => e.type === "message.metadata")).toMatchObject({
      metadata: { rawFinishReason: "SOME_FUTURE_REASON" },
    });
    expect(out.find((e) => e.type === "turn.done")).toMatchObject({
      finishReason: "unknown",
      finishReasonRaw: "SOME_FUTURE_REASON",
    });
  });

  it("keys an errorCode-only soft close by its TRUE wire field (rawErrorCode, never finishReason)", () => {
    // Gemini block reason with no errorMessage: a done-path close whose
    // mapping input is the errorCode — the carry must not fabricate a
    // Candidate.finishReason Google never sent.
    const out = run([
      event([{ text: "blocked" }], {
        partial: false,
        turnComplete: true,
        errorCode: "RESOURCE_EXHAUSTED",
      }),
    ]);
    const carry = out.find((e) => e.type === "message.metadata");
    expect(carry).toMatchObject({ metadata: { rawErrorCode: "RESOURCE_EXHAUSTED" } });
    expect((carry as { metadata: object }).metadata).not.toHaveProperty("rawFinishReason");
    // finishReasonRaw is the value finishReason was mapped from: here the errorCode.
    expect(out.find((e) => e.type === "turn.done")).toMatchObject({
      finishReason: "unknown",
      finishReasonRaw: "RESOURCE_EXHAUSTED",
    });
    // No errorMessage ⇒ still a turn.done close, not turn.error.
    expect(out.some((e) => e.type === "turn.error")).toBe(false);
  });

  it("does NOT carry exactly-mapped finish reasons (STOP close stays noise-free)", () => {
    const out = run([
      event([{ text: "done" }], { partial: false, turnComplete: true, finishReason: "STOP" }),
    ]);
    expect(out.filter((e) => e.type === "message.metadata")).toHaveLength(0);
    expect(out.find((e) => e.type === "turn.done")).toMatchObject({ finishReason: "stop" });
    expect(out.find((e) => e.type === "turn.done")).not.toHaveProperty("finishReasonRaw");
  });

  it("a paused close built from a final response says \"paused\" for an ordinary end, and keeps a reason that says more (item 26)", () => {
    const closeWith = (finishReason: string | undefined) => run([
      event([{ functionCall: { name: "adk_request_input", args: { message: "City?" }, id: "adk-in" } }], {
        turnComplete: true,
        longRunningToolIds: ["adk-in"],
      }),
      event([{ text: "waiting" }], { partial: false, turnComplete: true, finishReason }),
    ]).find((e) => e.type === "turn.done");
    for (const plain of ["STOP", undefined]) {
      expect(closeWith(plain)).toMatchObject({ finishReason: "paused", outcome: { type: "paused" } });
      expect(closeWith(plain)).not.toHaveProperty("finishReasonRaw");
    }
    expect(closeWith("MAX_TOKENS")).toMatchObject({ finishReason: "token_limit", outcome: { type: "paused" } });
    expect(closeWith("SAFETY")).toMatchObject({ finishReason: "safety_blocked", outcome: { type: "paused" }, safety: [{ category: "SAFETY", blocked: true }] });
    expect(closeWith("SOME_FUTURE_REASON")).toMatchObject({ finishReason: "unknown", finishReasonRaw: "SOME_FUTURE_REASON", outcome: { type: "paused" } });
  });

  it("an exact mapping never carries finishReasonRaw (Gemini OTHER → \"other\" is exact, not lossy)", () => {
    const out = run([
      event([{ text: "done" }], { partial: false, turnComplete: true, finishReason: "OTHER" }),
    ]);
    const done = out.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({ finishReason: "other" });
    expect(done).not.toHaveProperty("finishReasonRaw");
  });
});

describe("createAdkNormalizer — reasoning + content blocks", () => {
  it("maps a thought part to reasoning.start/delta/end + reasoning.opaque signature", () => {
    const out = run([
      event([{ text: "thinking…", thought: true, thoughtSignature: "SIG" }], { partial: true }),
    ]);
    const types = out.map((e) => e.type);
    expect(types).toEqual(
      expect.arrayContaining([
        "reasoning.start",
        "reasoning.delta",
        "reasoning.end",
        "reasoning.opaque",
      ])
    );
    expect(out.find((e) => e.type === "reasoning.opaque")).toMatchObject({
      kind: "signature",
      value: "SIG",
      provider: "google",
    });
  });

  it("maps executableCode to a content.block code block", () => {
    const out = run([
      event([{ executableCode: { language: "PYTHON", code: "print(1)" } }], { partial: true }),
    ]);
    const block = out.find((e) => e.type === "content.block");
    expect(block).toMatchObject({ block: { type: "code", code: "print(1)" } });
  });

  it("signed non-thought text (§8.8 sugar path) emits text.start with messageId AND turnId populated (audit B10/#118)", () => {
    const out = run([
      event([{ text: "grounded answer", thoughtSignature: "SIG2" }], { partial: true }),
    ]);
    const textStart = out.find((e) => e.type === "text.start");
    expect(textStart).toBeDefined();
    expect((textStart as { messageId?: string } | undefined)?.messageId).toBeDefined();
    expect(textStart?.turnId).toBeDefined();
    expect((textStart as { providerMetadata?: unknown } | undefined)?.providerMetadata).toMatchObject({
      google: { thoughtSignature: "SIG2" },
    });
  });
});

describe("createAdkNormalizer — block ids are a per-invoke ordinal per kind, never the part index (SPEC.md INV-BLOCK)", () => {
  const starts = (out: AgEvent[]) =>
    out
      .filter((e) => e.type === "text.start" || e.type === "reasoning.start")
      .map((e) => (e as { id: string }).id);
  const expectUniqueAndFolds = (out: AgEvent[]) => {
    const ids = starts(out);
    expect(new Set(ids).size).toBe(ids.length);
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
  };

  it("two thought events in one turn open reasoning:0 then reasoning:1 (was reasoning:0 twice — thinking-gemini37/38)", () => {
    const out = run([
      event([{ thought: true, text: "plan", thoughtSignature: "S1" }, { functionCall: { name: "echo", args: {}, id: "c1" } }], {
        partial: false,
        turnComplete: true,
      }),
      { invocationId: "inv_fixture_1", content: { role: "user", parts: [{ functionResponse: { name: "echo", response: { ok: true }, id: "c1" } }] } },
      event([{ thought: true, text: "check", thoughtSignature: "S2" }, { text: "Done." }], {
        partial: false,
        turnComplete: true,
        finishReason: "STOP",
      }),
    ]);
    expect(starts(out)).toEqual(["reasoning:0", "reasoning:1", "text:0"]);
    expectUniqueAndFolds(out);
  });

  it("text after a thought in the same event is text:0 (a per-KIND ordinal, not the part index 1)", () => {
    const out = run([
      event([{ thought: true, text: "t" }, { text: "answer" }], { partial: false, turnComplete: true, finishReason: "STOP" }),
    ]);
    expect(starts(out)).toEqual(["reasoning:0", "text:0"]);
  });

  it("streamed partial chunks each open a distinct id (no repeated text:0 within the fold)", () => {
    const out = run([
      event([{ text: "Hel" }], { partial: true }),
      event([{ text: "lo" }], { partial: true }),
      event([{ text: "Hello" }], { partial: false, turnComplete: true, finishReason: "STOP" }),
    ]);
    expectUniqueAndFolds(out);
  });

  it("ordinals are per INVOKE: a second turn in the same normalizer continues at text:1, never re-opens text:0 (a reducer parks on a repeated block id, INV-BLOCK)", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const a = n.push(
      toJsonValue(event([{ thought: true, text: "t1" }, { text: "one" }], { partial: false, turnComplete: true, finishReason: "STOP" })),
    );
    const b = n.push(
      toJsonValue(
        event([{ thought: true, text: "t2" }, { text: "two" }], {
          invocationId: "inv_fixture_2",
          partial: false,
          turnComplete: true,
          finishReason: "STOP",
        }),
      ),
    );
    const out = [...a, ...b, ...n.flush()];
    const turns = new Set(out.filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId));
    expect(turns.size).toBe(2);
    expect(starts(a)).toEqual(["reasoning:0", "text:0"]);
    expect(starts(b)).toEqual(["reasoning:1", "text:1"]);
    expectUniqueAndFolds(out);
  });

  it("a fresh normalizer (the next invoke, seq restarts at 0) starts again at text:0", () => {
    const first = run([event([{ text: "one" }], { partial: false, turnComplete: true, finishReason: "STOP" })]);
    const next = run([event([{ text: "two" }], { invocationId: "inv_fixture_2", partial: false, turnComplete: true, finishReason: "STOP" })]);
    expect(starts(first)).toEqual(["text:0"]);
    expect(starts(next)).toEqual(["text:0"]);
  });

  it("negative control: a single text part keeps text:0, byte-identical to the positional scheme", () => {
    const out = run([event([{ text: "hi" }], { partial: false, turnComplete: true, finishReason: "STOP" })]);
    expect(starts(out)).toEqual(["text:0"]);
  });
});

describe("createAdkNormalizer — standalone arms via emit()", () => {
  it("maps interrupted to turn.abort", () => {
    const out = run([event([], { interrupted: true })]);
    expect(out.find((e) => e.type === "turn.abort")).toMatchObject({ reason: "interrupted" });
  });

  it("an interrupted:true event yields exactly ONE turn.abort(interrupted) and NO turn.done (audit M21)", () => {
    // The self-contradiction repro: before the fix, the interrupted turn.abort
    // was never registered in the facet's own `closedTurns`, so flush() would
    // ALSO fabricate a success turn.done for the same turn.
    const out = run([event([], { interrupted: true })]);
    expect(out.filter((e) => e.type === "turn.abort")).toHaveLength(1);
    expect(out.find((e) => e.type === "turn.abort")).toMatchObject({ reason: "interrupted" });
    expect(out.some((e) => e.type === "turn.done")).toBe(false);
  });

  it("a stream ending without a final aggregate flushes message.end + turn.abort(stream-truncated), NO turn.done (audit M21)", () => {
    // No `interrupted` flag, no `turnComplete`/`finishReason`/`errorCode` ever
    // arrives — the ADK stream just stops mid-turn. flush() must close the
    // dangling message then truthfully abort the still-open turn, never
    // fabricate a success close.
    const n = createAdkNormalizer({ invokeId: "adk" });
    const pushed = n.push(toJson(event([{ text: "partial…" }], { partial: true })));
    const flushed = n.flush();
    const out = [...pushed, ...flushed];
    const msgEnd = out.findIndex((e) => e.type === "message.end");
    const abort = out.findIndex((e) => e.type === "turn.abort");
    expect(msgEnd).toBeGreaterThan(-1);
    expect(abort).toBeGreaterThan(msgEnd);
    expect(out[abort]).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
    expect(out.some((e) => e.type === "turn.done")).toBe(false);
  });

  it("maps actions.transferToAgent to a handoff event", () => {
    const out = run([event([], { actions: { transferToAgent: "billing" } })]);
    expect(out.find((e) => e.type === "handoff")).toMatchObject({
      kind: "transfer",
      toAgentName: "billing",
    });
  });

  it("maps actions.stateDelta to a state.delta event", () => {
    const out = run([event([], { actions: { stateDelta: { cart: 3 } } })]);
    expect(out.find((e) => e.type === "state.delta")).toMatchObject({ patch: { cart: 3 } });
  });

  it("maps a grounding chunk to a source event", () => {
    const out = run([
      event([], {
        groundingMetadata: { groundingChunks: [{ web: { uri: "https://x", title: "X" } }] },
      }),
    ]);
    expect(out.find((e) => e.type === "source")).toMatchObject({
      source: { url: "https://x", title: "X" },
    });
  });
});

describe("createAdkNormalizer — groundingMetadata.groundingSupports → text.end citations (audit M22)", () => {
  it("collects ALL segment citations into ONE array on the streamed text block's text.end (no per-segment supplements)", () => {
    const out = run([
      event([{ text: "Paris is the capital of France. It has a population of 2 million." }], {
        partial: false,
        finishReason: "STOP",
        groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://x.test/france", title: "France" } }],
          groundingSupports: [
            {
              segment: { startIndex: 0, endIndex: 32, text: "Paris is the capital of France." },
              groundingChunkIndices: [0],
              confidenceScores: [0.9],
            },
            {
              segment: { startIndex: 33, endIndex: 68, text: "It has a population of 2 million." },
              groundingChunkIndices: [0],
              confidenceScores: [0.8],
            },
          ],
        },
      }),
    ]);
    // No id-less per-segment supplement blocks.
    expect(out.filter((e) => e.type === "content.block")).toHaveLength(0);
    const textEnd = out.find((e) => e.type === "text.end") as { citations?: Array<{ startIndex?: number }> };
    expect(textEnd).toBeDefined();
    expect(textEnd?.citations).toHaveLength(2);
    expect(textEnd?.citations?.[0]).toMatchObject({ startIndex: 0, endIndex: 32 });
    expect(textEnd?.citations?.[1]).toMatchObject({ startIndex: 33, endIndex: 68 });
    // The source event for the grounding chunk is still emitted (unrelated to the
    // per-segment supplement removal).
    expect(out.find((e) => e.type === "source")).toMatchObject({
      sourceId: "grounding_0",
      source: { url: "https://x.test/france" },
    });
  });

  it("folds to exactly ONE text block, with both segment citations attached", () => {
    const evs = run([
      event([{ text: "Paris is the capital of France." }], {
        partial: false,
        finishReason: "STOP",
        groundingMetadata: {
          groundingChunks: [{ web: { uri: "https://x.test/france", title: "France" } }],
          groundingSupports: [
            {
              segment: { startIndex: 0, endIndex: 32, text: "Paris is the capital of France." },
              groundingChunkIndices: [0],
            },
          ],
        },
      }),
    ]);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    const blocks = r.result().messages[0]?.content ?? [];
    const textBlocks = blocks.filter((b) => b.type === "text");
    expect(textBlocks).toHaveLength(1);
    expect(textBlocks[0]).toMatchObject({
      type: "text",
      text: "Paris is the capital of France.",
      citations: [{ kind: "offset", startIndex: 0, endIndex: 32 }],
    });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });
});

describe("createAdkNormalizer — tool arms", () => {
  it("emits one tool.start+args.assembled and dedupes the partial:false aggregate", () => {
    const fc = { functionCall: { name: "echo", args: { text: "hi" }, id: "adk-1" } };
    const out = run([
      event([fc], { partial: true, finishReason: "STOP" }),
      event([fc], { partial: false, finishReason: "STOP" }), // aggregate re-send
    ]);
    expect(out.filter((e) => e.type === "tool.start")).toHaveLength(1);
    const start = out.find((e) => e.type === "tool.start");
    expect(start).toMatchObject({ type: "tool.start", toolCallId: "adk-1", name: "echo" });
    const assembled = out.find((e) => e.type === "tool.args.assembled");
    expect(assembled).toMatchObject({ toolCallId: "adk-1", input: { text: "hi" } });
  });

  it("correlates a functionResponse to its call by the shared adk-<uuid> id", () => {
    const out = run([
      event(
        [
          {
            functionResponse: {
              name: "echo",
              id: "adk-1",
              response: { content: [{ type: "text", text: "echo: hi" }] },
            },
          },
        ],
        {}
      ),
    ]);
    const done = out.find((e) => e.type === "tool.done");
    expect(done).toMatchObject({
      toolCallId: "adk-1",
      outcome: "ok",
      content: [{ type: "text", text: "echo: hi" }],
    });
  });

  it("carries MCP-Apps siblings (structuredContent + _meta) alongside the content array onto tool.done's §2.1 channels (workspace#2, app-spec-gemini36 census finding)", () => {
    const out = run([
      event(
        [
          {
            functionResponse: {
              name: "render_card",
              id: "adk-1",
              response: {
                content: [{ type: "text", text: '{"title":"Hello","body":"World"}' }],
                structuredContent: {
                  title: "Hello",
                  body: "World",
                  cache: { hit: false, llmCallsAvoided: 0, kind: "cold" },
                },
                _meta: { ui: { resourceUri: "ui://mock/card", visibility: ["model"] } },
              },
            },
          },
        ],
        {}
      ),
    ]);
    const done = out.find((e) => e.type === "tool.done");
    expect(done).toMatchObject({
      toolCallId: "adk-1",
      outcome: "ok",
      content: [{ type: "text", text: '{"title":"Hello","body":"World"}' }],
      structuredContent: {
        title: "Hello",
        body: "World",
        cache: { hit: false, llmCallsAvoided: 0, kind: "cold" },
      },
      uiData: { title: "Hello", body: "World", cache: { hit: false, llmCallsAvoided: 0, kind: "cold" } },
      _meta: { ui: { resourceUri: "ui://mock/card", visibility: ["model"] } },
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("structuredContent is view data only beside _meta.ui, and the two places hold no shared object", () => {
    const doneOf = (response: { [k: string]: JsonValue }) => run([event([{ functionResponse: { name: "t", id: "adk-1", response: { content: [], ...response } } }], {})]).flatMap((e) => (e.type === "tool.done" ? [e] : []))[0];
    const others: Array<{ [k: string]: JsonValue }> = [{ structuredContent: { a: 1 } }, { structuredContent: { a: 1 }, _meta: { trace: "x" } }, { _meta: { ui: { resourceUri: "ui://a/b" } } }];
    for (const response of others) expect(doneOf(response), JSON.stringify(response)).not.toHaveProperty("uiData");
    // An empty or odd marker names no view, but it says that the server meant one: every package fills the place then.
    for (const ui of [{}, { resourceUri: "" }, null, "ui://a/b"] as JsonValue[]) expect(doneOf({ structuredContent: { a: 1 }, _meta: { ui } }), JSON.stringify(ui)).toMatchObject({ uiData: { a: 1 }, structuredContent: { a: 1 } });
    const done = doneOf({ structuredContent: { a: { b: 1 } }, _meta: { ui: { resourceUri: "ui://a/b" } } });
    expect(done?.uiData).toEqual({ a: { b: 1 } });
    expect(done?.uiData).not.toBe(done?.structuredContent);
  });

  it("a text that a tool returned is a text block; anything else ADK wraps, and an object of the tool's own, is data", () => {
    const contentOf = (response: { [k: string]: JsonValue }) => run([event([{ functionResponse: { name: "t", id: "adk-1", response } }], {})]).flatMap((e) => (e.type === "tool.done" ? [e.content] : []))[0];
    expect(contentOf({ result: "Sunny." })).toEqual([{ type: "text", text: "Sunny." }]);
    expect(contentOf({ result: "" })).toEqual([{ type: "text", text: "" }]);
    const others: Array<{ [k: string]: JsonValue }> = [{ result: 7 }, { result: null }, { result: { a: 1 } }, { results: ["a"] }, { result: "Sunny.", degrees: 21 }, { text: "Sunny." }];
    for (const response of others) expect(contentOf(response), JSON.stringify(response)).toEqual([{ type: "data", name: "t", data: response }]);
  });

  it("does NOT set structuredContent/_meta when the MCP-shape response lacks them (echo shape unchanged)", () => {
    const out = run([
      event(
        [
          {
            functionResponse: {
              name: "echo",
              id: "adk-1",
              response: { content: [{ type: "text", text: "echo: hi" }] },
            },
          },
        ],
        {}
      ),
    ]);
    const done = out.find((e) => e.type === "tool.done") as Record<string, unknown>;
    expect("structuredContent" in done).toBe(false);
    expect("_meta" in done).toBe(false);
  });

  // ─── audit M47: null-id fallback must mint per-INVOKE-ordinal ids, never
  // per-event-positional ids — and the aggregate re-send dedup must key on
  // content/window identity, not minted-id equality. ──────────────────────────

  it("mints distinct per-invoke-ordinal ids for two SEQUENTIAL null-id calls at the same parts[0] index, and correlates each functionResponse to the right call (audit M47 repro)", () => {
    const out = run([
      event([{ functionCall: { name: "toolA", args: { a: 1 } } }], {
        partial: false,
        finishReason: "STOP",
      }),
      event([{ functionCall: { name: "toolB", args: { b: 2 } } }], {
        partial: false,
        finishReason: "STOP",
      }),
      event(
        [
          {
            functionResponse: {
              name: "toolA",
              response: { content: [{ type: "text", text: "A done" }] },
            },
          },
        ],
        {}
      ),
      event(
        [
          {
            functionResponse: {
              name: "toolB",
              response: { content: [{ type: "text", text: "B done" }] },
            },
          },
        ],
        {}
      ),
    ]);
    const starts = out.filter((e) => e.type === "tool.start") as Array<{
      toolCallId: string;
      name: string;
    }>;
    // Before the fix: toolB silently vanished (index collision) — assert BOTH emit.
    expect(starts).toHaveLength(2);
    const startA = starts.find((s) => s.name === "toolA");
    const startB = starts.find((s) => s.name === "toolB");
    expect(startA).toBeDefined();
    expect(startB).toBeDefined();
    // Distinct minted ids — never a per-event-positional collision (`adk_call_0` twice).
    expect(startA?.toolCallId).not.toBe(startB?.toolCallId);
    // Identity never derives from the per-event positional index alone: the
    // second call's id must not equal the ordinal-0 form the FIRST call gets.
    expect(startB?.toolCallId).not.toBe(startA?.toolCallId);

    const dones = out.filter((e) => e.type === "tool.done") as Array<{
      toolCallId: string;
      content: Array<{ text?: string }>;
    }>;
    expect(dones).toHaveLength(2);
    // Before the fix: BOTH results were mis-keyed to the same collided id.
    // Each response must correlate to ITS OWN call's minted id.
    const doneA = dones.find((d) => d.toolCallId === startA?.toolCallId);
    const doneB = dones.find((d) => d.toolCallId === startB?.toolCallId);
    expect(doneA?.content[0]?.text).toBe("A done");
    expect(doneB?.content[0]?.text).toBe("B done");
  });

  it("a parallel pair of calls with null ids records each call's position in its event as providerCallIndex (0, then 1) on its tool.start, and a call with its own id records none", () => {
    const out = run([
      event([
        { functionCall: { name: "lookup", args: { city: "Paris" } } },
        { functionCall: { name: "lookup", args: { city: "Rome" } } },
        { functionCall: { name: "weather", args: {}, id: "real-1" } },
      ]),
    ]);
    const starts = out.filter((e) => e.type === "tool.start");
    expect(starts).toHaveLength(3);
    expect(starts.map((e) => (e.type === "tool.start" ? e.providerMetadata : undefined))).toEqual([
      { google: { providerCallIndex: 0 } },
      { google: { providerCallIndex: 1 } },
      undefined,
    ]);
    expect(new Set(starts.map((e) => (e.type === "tool.start" ? e.toolCallId : undefined))).size).toBe(3);
  });

  it("dedupes the partial:false aggregate re-send of a NULL-id call by content identity (not minted-id equality), and the response still correlates to the ONE minted id", () => {
    const fc = { functionCall: { name: "echo", args: { text: "hi" } } }; // no id
    const out = run([
      event([fc], { partial: true, finishReason: "STOP" }),
      event([fc], { partial: false, finishReason: "STOP" }), // aggregate re-send, identical content
      event(
        [
          {
            functionResponse: {
              name: "echo",
              response: { content: [{ type: "text", text: "echo: hi" }] },
            },
          },
        ],
        {}
      ),
    ]);
    const starts = out.filter((e) => e.type === "tool.start");
    expect(starts).toHaveLength(1); // the content-identical aggregate resend must NOT re-emit
    const start = starts[0] as { toolCallId: string };
    const done = out.find((e) => e.type === "tool.done") as { toolCallId: string } | undefined;
    expect(done?.toolCallId).toBe(start.toolCallId);
  });

  // ─── review findings (b)/(c) on M47: window-scoped resend dedup +
  // positional/orphan functionResponse correlation ──────────────────────────

  it("does NOT collapse a genuinely repeated invocation across two SEPARATE aggregate-resend windows — each mints+emits its own start, correctly paired to its own response (review finding b)", () => {
    const fc = { functionCall: { name: "echo", args: { text: "hi" } } }; // no id, identical content both times
    const out = run([
      event([fc], { partial: true, finishReason: "STOP" }), // window 1 opens
      event([fc], { partial: false, finishReason: "STOP" }), // window 1 aggregate closes (suppresses its resend)
      event([fc], { partial: true, finishReason: "STOP" }), // window 2 opens — SAME content, window 1 already closed
      event([fc], { partial: false, finishReason: "STOP" }), // window 2 aggregate closes (suppresses ITS OWN resend)
      event(
        [{ functionResponse: { name: "echo", response: { content: [{ type: "text", text: "first" }] } } }],
        {}
      ),
      event(
        [{ functionResponse: { name: "echo", response: { content: [{ type: "text", text: "second" }] } } }],
        {}
      ),
    ]);
    const starts = out.filter((e) => e.type === "tool.start") as Array<{ toolCallId: string }>;
    // Before the fix: window 2's partial was ALSO collapsed into window 1's
    // still-"unresolved" id (no response had landed yet) — only ONE start.
    expect(starts).toHaveLength(2);
    expect(starts[0]?.toolCallId).not.toBe(starts[1]?.toolCallId);
    const dones = out.filter((e) => e.type === "tool.done") as Array<{
      toolCallId: string;
      content: Array<{ text?: string }>;
    }>;
    expect(dones).toHaveLength(2);
    const startIds = new Set(starts.map((s) => s.toolCallId));
    // No dangling done: every response correlates to a REAL prior start.
    for (const d of dones) expect(startIds.has(d.toolCallId)).toBe(true);
    const first = dones.find((d) => d.content[0]?.text === "first");
    const second = dones.find((d) => d.content[0]?.text === "second");
    expect(first?.toolCallId).toBe(starts[0]?.toolCallId);
    expect(second?.toolCallId).toBe(starts[1]?.toolCallId);
  });

  it("a genuinely repeated invocation with NO partial precursor at all (flat standalone repeats) still yields two paired start/done, never a dangling done (review finding b2)", () => {
    const fc = { functionCall: { name: "echo", args: { text: "hi" } } };
    const out = run([
      event([fc], { partial: false, finishReason: "STOP" }), // call 1 (standalone, no window)
      event([fc], { partial: false, finishReason: "STOP" }), // call 2 (standalone, SAME content, BEFORE any response)
      event(
        [{ functionResponse: { name: "echo", response: { content: [{ type: "text", text: "first" }] } } }],
        {}
      ),
      event(
        [{ functionResponse: { name: "echo", response: { content: [{ type: "text", text: "second" }] } } }],
        {}
      ),
    ]);
    const starts = out.filter((e) => e.type === "tool.start") as Array<{ toolCallId: string }>;
    // Before the fix: call 2 was swallowed by the "unresolved" content-key
    // dedup — only ONE start, and the second response then minted a FRESH,
    // never-started id (a dangling tool.done).
    expect(starts).toHaveLength(2);
    const dones = out.filter((e) => e.type === "tool.done") as Array<{ toolCallId: string }>;
    expect(dones).toHaveLength(2);
    const startIds = new Set(starts.map((s) => s.toolCallId));
    for (const d of dones) expect(startIds.has(d.toolCallId)).toBe(true); // no orphan/dangling done
  });

  it("an unrelated intervening non-partial event does NOT wipe a still-open resend window — the true aggregate resend still dedupes to ONE start (round-3 review finding on M47)", () => {
    const echoFc = { functionCall: { name: "echo", args: { text: "hi" } } }; // no id — window-tracked
    const out = run([
      event([echoFc], { partial: true, finishReason: "STOP" }), // echo's resend window opens
      event([{ functionCall: { name: "other", args: { x: 1 }, id: "adk-other" } }], {
        partial: false,
        finishReason: "STOP",
      }), // UNRELATED non-partial event (different tool, real id) — must NOT clear echo's window
      event([echoFc], { partial: false, finishReason: "STOP" }), // echo's TRUE aggregate resend, closes its own window
      event(
        [{ functionResponse: { name: "echo", response: { content: [{ type: "text", text: "echo: hi" }] } } }],
        {}
      ),
      event(
        [
          {
            functionResponse: {
              name: "other",
              id: "adk-other",
              response: { content: [{ type: "text", text: "other done" }] },
            },
          },
        ],
        {}
      ),
    ]);
    const starts = out.filter((e) => e.type === "tool.start") as Array<{ toolCallId: string; name: string }>;
    const echoStarts = starts.filter((s) => s.name === "echo");
    const otherStarts = starts.filter((s) => s.name === "other");
    // Before the fix: the unrelated "other" non-partial event wiped the WHOLE
    // per-turn window map, so echo's true aggregate resend saw no open budget
    // and re-minted+re-emitted a SECOND tool.start (duplicate).
    expect(echoStarts).toHaveLength(1);
    expect(otherStarts).toHaveLength(1);
    const dones = out.filter((e) => e.type === "tool.done") as Array<{ toolCallId: string }>;
    expect(dones).toHaveLength(2); // one per call, correctly paired — no dangling done
    const startIds = new Set(starts.map((s) => s.toolCallId));
    for (const d of dones) expect(startIds.has(d.toolCallId)).toBe(true);
  });

  it("ONE event carrying TWO same-name functionResponses correlates POSITIONALLY to the two pending calls (Gemini parallel-call convention, review finding c-i)", () => {
    const out = run([
      event([{ functionCall: { name: "search", args: { q: "apple" } } }], {
        partial: false,
        finishReason: "STOP",
      }),
      event([{ functionCall: { name: "search", args: { q: "banana" } } }], {
        partial: false,
        finishReason: "STOP",
      }),
      event(
        [
          {
            functionResponse: {
              name: "search",
              response: { content: [{ type: "text", text: "apple result" }] },
            },
          },
          {
            functionResponse: {
              name: "search",
              response: { content: [{ type: "text", text: "banana result" }] },
            },
          },
        ],
        {}
      ),
    ]);
    const starts = out.filter((e) => e.type === "tool.start") as Array<{ toolCallId: string }>;
    expect(starts).toHaveLength(2);
    const dones = out.filter((e) => e.type === "tool.done") as Array<{
      toolCallId: string;
      content: Array<{ text?: string }>;
    }>;
    expect(dones).toHaveLength(2);
    const first = dones.find((d) => d.toolCallId === starts[0]?.toolCallId);
    const second = dones.find((d) => d.toolCallId === starts[1]?.toolCallId);
    expect(first?.content[0]?.text).toBe("apple result");
    expect(second?.content[0]?.text).toBe("banana result");
  });

  it("an ORPHAN functionResponse (no pending call under that name) does NOT fabricate a dangling tool.done — it rides losslessly via ext.google.unparsed (review finding c-iii)", () => {
    const out = run([
      event(
        [
          {
            functionResponse: {
              name: "ghost",
              response: { content: [{ type: "text", text: "nobody called me" }] },
            },
          },
        ],
        {}
      ),
    ]);
    expect(out.some((e) => e.type === "tool.done")).toBe(false);
    const ext = out.find((e) => e.type === "ext.google.unparsed");
    expect(ext).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

// ─── Part A: parity tests for arms covered only in the legacy index.test.ts ──

describe("createAdkNormalizer — promptFeedback.blockReason → prompt.blocked", () => {
  it("emits prompt.blocked with reason:safety and safetyRatings when promptFeedback.blockReason is SAFETY", () => {
    const out = run([
      event([], {
        promptFeedback: {
          blockReason: "SAFETY",
          safetyRatings: [
            { category: "HARM_CATEGORY_DANGEROUS", probability: "HIGH", score: 0.9, blocked: true },
          ],
        },
      }),
    ]);
    const blocked = out.find((e) => e.type === "prompt.blocked");
    expect(blocked).toMatchObject({
      type: "prompt.blocked",
      reason: "safety",
      safety: [{ category: "HARM_CATEGORY_DANGEROUS", probability: "HIGH", score: 0.9, blocked: true }],
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("emits prompt.blocked with reason:other when blockReason is OTHER (no safetyRatings)", () => {
    const out = run([event([], { promptFeedback: { blockReason: "OTHER" } })]);
    const blocked = out.find((e) => e.type === "prompt.blocked");
    expect(blocked).toMatchObject({ type: "prompt.blocked", reason: "other" });
    expect((blocked as { safety?: unknown } | undefined)?.safety).toBeUndefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it('an unmapped promptFeedback.blockReason emits prompt.blocked with reason "other" and reasonRaw verbatim; a mapped reason carries no reasonRaw', () => {
    // genai 2.24.0 BlockedReason: the facet maps SAFETY, BLOCKLIST and
    // PROHIBITED_CONTENT; every other value (and any future one) is "other",
    // and only then does the native value ride reasonRaw (draft.8).
    for (const raw of ["OTHER", "IMAGE_SAFETY", "MODEL_ARMOR", "BLOCKED_REASON_UNSPECIFIED", "SOME_FUTURE_REASON"]) {
      const out = run([event([], { promptFeedback: { blockReason: raw } })]);
      const blocked = out.find((e) => e.type === "prompt.blocked");
      expect(blocked, raw).toMatchObject({ type: "prompt.blocked", reason: "other", reasonRaw: raw });
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    }
    for (const [raw, reason] of [["SAFETY", "safety"], ["BLOCKLIST", "blocklist"], ["PROHIBITED_CONTENT", "prohibited"]] as const) {
      const out = run([event([], { promptFeedback: { blockReason: raw } })]);
      const blocked = out.find((e) => e.type === "prompt.blocked");
      expect(blocked, raw).toMatchObject({ type: "prompt.blocked", reason });
      expect(blocked !== undefined && "reasonRaw" in blocked, raw).toBe(false);
    }
  });
});

describe("createAdkNormalizer — actions.requestedAuthConfigs → hitl.ask (kind auth)", () => {
  // ADK serializes requestedAuthConfigs as dict[str, AuthConfig] keyed by the
  // function-call-id; the AuthConfig is complex/framework-specific and rides
  // opaque in metadata.
  it("emits hitl.ask auth for each requestedAuthConfig dict entry (key = call id)", () => {
    const out = run([
      event([], {
        actions: {
          requestedAuthConfigs: {
            fc_gmail_1: {
              authScheme: { type: "oauth2", flows: {} },
              credentialKey: "adk_gmail_cred",
            },
          },
        },
      }),
    ]);
    const ask = out.find((e) => e.type === "hitl.ask");
    expect(ask).toMatchObject({
      type: "hitl.ask",
      askId: "auth_fc_gmail_1",
      kind: "auth",
      toolCallId: "fc_gmail_1",
      metadata: {
        authConfig: { authScheme: { type: "oauth2", flows: {} }, credentialKey: "adk_gmail_cred" },
      },
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("a requestedAuthConfigs map with two entries emits two hitl.ask auth, one per entry in the map's order, and the paused close carries both in that order", () => {
    const authConfig = (key: string) => ({ authScheme: { type: "oauth2", flows: {} }, credentialKey: key });
    const out = run([event([], { actions: { requestedAuthConfigs: { fc_zeta: authConfig("zeta_cred"), fc_alpha: authConfig("alpha_cred") } } })]);
    expect(out.filter((e) => e.type === "hitl.ask")).toEqual([
      expect.objectContaining({ askId: "auth_fc_zeta", kind: "auth", toolCallId: "fc_zeta", metadata: { authConfig: authConfig("zeta_cred") } }),
      expect.objectContaining({ askId: "auth_fc_alpha", kind: "auth", toolCallId: "fc_alpha", metadata: { authConfig: authConfig("alpha_cred") } }),
    ]);
    const done = out.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({ outcome: { type: "paused", asks: [{ toolCallId: "fc_zeta" }, { toolCallId: "fc_alpha" }] } });
  });

  it("emits no hitl.ask and does not throw when the dicts are empty {} (real ADK shape)", () => {
    // Regression: real ADK sends requestedAuthConfigs/requestedToolConfirmations
    // as {} (empty object) on EVERY event — iterating that as an array threw
    // "actions.requestedAuthConfigs is not iterable" on every ADK event.
    const out = run([
      event([], {
        actions: { requestedAuthConfigs: {}, requestedToolConfirmations: {} },
      }),
    ]);
    expect(out.some((e) => e.type === "hitl.ask")).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — hitl.ask auth: flat `authConfig` view + native AuthConfig verbatim in metadata (SPEC §8.0 item 12)", () => {
  // `authConfig` is the AgAuthConfig view (scheme verbatim from
  // authScheme.type; URLs/scopes by ADK's own auth_handler.js:112-128
  // derivation; clientId/audience from rawAuthCredential.oauth2). The native
  // AuthConfig rides WHOLE in metadata.authConfig, so the ask stays lossless
  // (confirmed 2026-09-23).
  function askFor(native: JsonValue): AgEvent {
    const out = run([event([], { actions: { requestedAuthConfigs: { fc_1: native } } })]);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    const ask = out.find((e) => e.type === "hitl.ask");
    if (ask === undefined) throw new Error("no hitl.ask");
    return ask;
  }
  const viewOf = (ask: AgEvent): unknown => (ask as { authConfig?: unknown }).authConfig;
  const metaOf = (ask: AgEvent): unknown =>
    (ask as { metadata?: { authConfig?: unknown } }).metadata?.authConfig;

  const oauth2Native = {
    authScheme: {
      type: "oauth2",
      flows: {
        authorizationCode: {
          authorizationUrl: "https://accounts.example/auth",
          tokenUrl: "https://accounts.example/token",
          scopes: { "mail.read": "Read mail", "mail.send": "Send mail" },
        },
      },
    },
    rawAuthCredential: {
      authType: "oauth2",
      oauth2: { clientId: "cid-123", clientSecret: "SECRET-CS", audience: "aud-1" },
    },
    exchangedAuthCredential: {
      authType: "oauth2",
      oauth2: { clientId: "cid-123", accessToken: "SECRET-AT", refreshToken: "SECRET-RT", state: "st-9" },
    },
    credentialKey: "adk_mail_cred",
  };

  it("oauth2 authorizationCode → full view; metadata carries the native config reduced to its non-secret members", () => {
    const ask = askFor(oauth2Native);
    expect(viewOf(ask)).toEqual({
      scheme: "oauth2",
      scopes: ["mail.read", "mail.send"],
      authorizationUrl: "https://accounts.example/auth",
      tokenUrl: "https://accounts.example/token",
      clientId: "cid-123",
      audience: "aud-1",
    });
    expect(metaOf(ask)).toEqual({
      authScheme: oauth2Native.authScheme,
      rawAuthCredential: { authType: "oauth2", oauth2: { clientId: "cid-123", audience: "aud-1" } },
      exchangedAuthCredential: { authType: "oauth2", oauth2: { clientId: "cid-123" } },
      credentialKey: "adk_mail_cred",
    });
  });

  it("no secret-bearing field ever reaches the view (clientSecret, tokens, state, exchangedAuthCredential, credentialKey)", () => {
    const view = JSON.stringify(viewOf(askFor(oauth2Native)));
    for (const leak of ["SECRET", "st-9", "adk_mail_cred", "exchangedAuthCredential", "clientSecret", "accessToken"]) {
      expect(view).not.toContain(leak);
    }
  });

  it("oauth2 flow precedence follows ADK's auth_handler.js:119 (implicit > authorizationCode > clientCredentials > password)", () => {
    const ask = askFor({
      authScheme: {
        type: "oauth2",
        flows: {
          clientCredentials: { tokenUrl: "https://cc.example/token", scopes: { cc: "" } },
          implicit: { authorizationUrl: "https://imp.example/auth", scopes: { imp: "" } },
        },
      },
      credentialKey: "k",
    });
    expect(viewOf(ask)).toEqual({ scheme: "oauth2", scopes: ["imp"], authorizationUrl: "https://imp.example/auth" });
  });

  it("OIDC with config → authorizationEndpoint / tokenEndpoint / scopes", () => {
    const ask = askFor({
      authScheme: {
        type: "openIdConnect",
        openIdConnectUrl: "https://idp.example/.well-known/openid-configuration",
        authorizationEndpoint: "https://idp.example/authorize",
        tokenEndpoint: "https://idp.example/token",
        scopes: ["openid", "email"],
      },
      credentialKey: "k",
    });
    expect(viewOf(ask)).toEqual({
      scheme: "openIdConnect",
      scopes: ["openid", "email"],
      authorizationUrl: "https://idp.example/authorize",
      tokenUrl: "https://idp.example/token",
    });
  });

  it("apiKey → scheme only", () => {
    const native = { authScheme: { type: "apiKey", in: "header", name: "X-Api-Key" }, credentialKey: "k" };
    const ask = askFor(native);
    expect(viewOf(ask)).toEqual({ scheme: "apiKey" });
    expect(metaOf(ask)).toEqual(native);
  });

  it("no string scheme → NO authConfig key (never invented); metadata keeps only allowlisted members", () => {
    const cases: Array<[JsonValue, JsonValue]> = [
      [{ credentialKey: "k" }, { credentialKey: "k" }],
      [{ authScheme: { flows: {} }, credentialKey: "k" }, { authScheme: { flows: {} }, credentialKey: "k" }],
      // A scheme leaf is a string or it is dropped: a numeric type does not ride.
      [{ authScheme: { type: 7 }, credentialKey: "k" }, { authScheme: {}, credentialKey: "k" }],
      [{ scope: "x" }, {}],
    ];
    for (const [native, carried] of cases) {
      const ask = askFor(native);
      expect(Object.keys(ask)).not.toContain("authConfig");
      expect(metaOf(ask)).toEqual(carried);
    }
  });

  it("absent requestedAuthConfigs → no hitl.ask and no authConfig anywhere (byte-identical)", () => {
    const out = run([event([{ text: "hi" }], { actions: { stateDelta: {} }, turnComplete: true, finishReason: "STOP" })]);
    expect(out.some((e) => e.type === "hitl.ask")).toBe(false);
    expect(JSON.stringify(out)).not.toContain("authConfig");
  });

  it("the paused close folds the SAME ask (view included) into turn.done asks, and folds cleanly", () => {
    const out = run([
      event([], {
        actions: { requestedAuthConfigs: { fc_1: oauth2Native } },
        turnComplete: true,
        finishReason: "STOP",
      }),
    ]);
    const ask = out.find((e) => e.type === "hitl.ask");
    const done = out.find((e) => e.type === "turn.done");
    const asks = (done as { outcome?: { type?: string; asks?: unknown[] } } | undefined)?.outcome?.asks;
    expect(asks).toHaveLength(1);
    expect(asks?.[0]).toMatchObject({ kind: "auth", toolCallId: "fc_1", authConfig: viewOf(ask ?? out[0]!) });
    const r = new Reducer();
    for (const ev of out) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });
});

describe("createAdkNormalizer — ADK auth objects are carried through an allowlist on every carrier", () => {
  // Every credential member @google/adk 2.1.0 declares (auth_credential.d.ts),
  // filled with a unique SECRET_* marker, in camelCase and snake_case. The scan
  // covers every key AND every value, at any depth, of every emitted event and
  // of the folded result.
  const oauth2Secret = {
    clientId: "cid-ok",
    clientSecret: "SECRET_client_secret",
    authUri: "https://idp.example/auth?client_id=cid-ok",
    nonce: "SECRET_nonce",
    state: "SECRET_state",
    codeVerifier: "SECRET_code_verifier",
    codeChallengeMethod: "S256",
    redirectUri: "https://app.example/cb",
    authResponseUri: "https://app.example/cb?code=SECRET_code_in_uri",
    authCode: "SECRET_auth_code",
    accessToken: "SECRET_access_token",
    refreshToken: "SECRET_refresh_token",
    idToken: "SECRET_id_token",
    expiresAt: 1790000000,
    expiresIn: 3600,
    audience: "aud-ok",
    tokenEndpointAuthMethod: "client_secret_post",
  };
  const credential = {
    authType: "oauth2",
    resourceRef: "SECRET_no_secret_but_not_sent_reference",
    apiKey: "SECRET_api_key",
    http: {
      scheme: "bearer",
      credentials: { username: "SECRET_user", password: "SECRET_password", token: "SECRET_http_token" },
      additionalHeaders: { Authorization: "SECRET_header_value" },
    },
    oauth2: oauth2Secret,
    serviceAccount: {
      serviceAccountCredential: {
        type: "service_account",
        projectId: "SECRET_no_secret_but_not_sent_project",
        privateKeyId: "SECRET_private_key_id",
        privateKey: "SECRET_private_key",
        clientEmail: "SECRET_no_secret_but_not_sent_account",
        clientId: "SECRET_sa_client_id_not_allowlisted",
        authUri: "SECRET_sa_auth_uri_not_allowlisted",
        tokenUri: "https://oauth2.example/token",
        authProviderX509CertUrl: "SECRET_x509_provider",
        clientX509CertUrl: "SECRET_x509_client",
        universeDomain: "example.com",
      },
      scopes: ["scope-ok"],
      useDefaultCredential: false,
      useIdToken: true,
      audience: "sa-aud-ok",
    },
  };
  // The scheme as its declared members only (what must survive, whole).
  const cleanScheme = {
    type: "oauth2",
    flows: {
      authorizationCode: { authorizationUrl: "https://idp.example/auth", tokenUrl: "https://idp.example/token", scopes: { "mail.read": "" } },
      password: { tokenUrl: "https://idp.example/password-grant-token", scopes: { "mail.read": "" } },
    },
  };
  const authConfig = {
    // authScheme.flows.password is the OAuth2 password-GRANT flow object (a
    // tokenUrl + scopes), not a credential: the allowlist is path-aware, and it
    // must survive. Members no scheme type declares, at every scheme depth,
    // carry SECRET_ markers and must not.
    authScheme: {
      ...cleanScheme,
      "x-client-secret": "SECRET_scheme_extension",
      flows: {
        authorizationCode: { ...cleanScheme.flows.authorizationCode, clientSecret: "SECRET_flow_member" },
        password: { ...cleanScheme.flows.password, scopes: { "mail.read": "", "x-extra": { token: "SECRET_scope_value" } } },
        "x-flow": { tokenUrl: "SECRET_undeclared_flow" },
      },
    },
    rawAuthCredential: credential,
    exchangedAuthCredential: credential,
    credentialKey: "cred-key-ok",
  };
  const snakeCase = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(snakeCase)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), snakeCase(x)]))
        : v;

  /** Every key and every string value, at any depth. Keys under an
   *  authScheme subtree are NOT collected: that subtree is a security-scheme
   *  description (e.g. flows.password is the password-grant flow), never a
   *  credential, so the denied-name check is path-aware. Values are always
   *  collected. */
  function walk(v: unknown, keys: Set<string>, values: Set<string>, inScheme = false): void {
    if (Array.isArray(v)) v.forEach((x) => walk(x, keys, values, inScheme));
    else if (v !== null && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        if (!inScheme) keys.add(k);
        walk(x, keys, values, inScheme || k === "authScheme" || k === "auth_scheme");
      }
    else if (typeof v === "string") values.add(v);
  }
  function expectNoSecretAnywhere(out: AgEvent[]): { keys: Set<string>; values: Set<string> } {
    const keys = new Set<string>();
    const values = new Set<string>();
    walk(out, keys, values);
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
    // The folded result's top-level `state` key is the schema's shared-state
    // slot, not a credential member: exempt that one key name and still scan
    // everything inside it.
    for (const [k, member] of Object.entries(r.result())) {
      if (k !== "state") keys.add(k);
      walk(member, keys, values);
    }
    for (const v of values) expect(v).not.toContain("SECRET_");
    for (const denied of [
      "clientSecret", "client_secret", "accessToken", "access_token", "refreshToken", "refresh_token",
      "idToken", "id_token", "apiKey", "api_key", "password", "privateKey", "private_key",
      "codeVerifier", "code_verifier", "authCode", "auth_code", "authResponseUri", "auth_response_uri",
      "state", "nonce", "additionalHeaders", "additional_headers", "credentials", "token",
    ]) {
      expect(keys.has(denied), `denied key "${denied}" reached the wire`).toBe(false);
    }
    return { keys, values };
  }

  it("the hitl.ask metadata (item 12 ask) and the paused asks[] carry only allowlisted members", () => {
    const out = run([
      event([], { actions: { requestedAuthConfigs: { fc_1: authConfig } }, turnComplete: true, finishReason: "STOP" }),
    ]);
    const { values } = expectNoSecretAnywhere(out);
    for (const kept of ["cid-ok", "https://idp.example/auth?client_id=cid-ok", "https://app.example/cb", "cred-key-ok", "https://oauth2.example/token", "example.com", "aud-ok", "S256", "https://idp.example/password-grant-token"]) {
      expect(values.has(kept), `allowlisted value ${kept} must survive`).toBe(true);
    }
  });

  it("path-aware: authScheme.flows.password (the password-grant flow) survives whole, while the credential subtrees keep only allowlisted members", () => {
    const out = run([event([], { actions: { requestedAuthConfigs: { fc_1: authConfig } } })]);
    const ask = out.find((e) => e.type === "hitl.ask") as { metadata?: { authConfig?: { [k: string]: unknown } } } | undefined;
    const carried = ask?.metadata?.authConfig;
    expect(carried?.["authScheme"]).toEqual(cleanScheme);
    expect(carried?.["rawAuthCredential"]).toEqual({
      authType: "oauth2",
      oauth2: {
        clientId: "cid-ok",
        authUri: "https://idp.example/auth?client_id=cid-ok",
        redirectUri: "https://app.example/cb",
        codeChallengeMethod: "S256",
        tokenEndpointAuthMethod: "client_secret_post",
        expiresAt: 1790000000,
        expiresIn: 3600,
        audience: "aud-ok",
      },
      serviceAccount: {
        serviceAccountCredential: { tokenUri: "https://oauth2.example/token", universeDomain: "example.com" },
        scopes: ["scope-ok"],
        useDefaultCredential: false,
        useIdToken: true,
        audience: "sa-aud-ok",
      },
    });
  });

  it("the reserved credential call's args (tool.args.* and the folded tool-call block) are scrubbed, snake_case wire included", () => {
    for (const args of [
      { functionCallId: "orig-1", authConfig, message: "Sign in" },
      snakeCase({ functionCallId: "orig-1", authConfig, message: "Sign in" }) as { [k: string]: JsonValue },
    ]) {
      const out = run([
        event([{ functionCall: { name: "adk_request_credential", args, id: "adk-cred-1" } }], { longRunningToolIds: ["adk-cred-1"] }),
      ]);
      const { values } = expectNoSecretAnywhere(out);
      expect(values.has("orig-1")).toBe(true);
      expect(values.has("Sign in")).toBe(true);
      expect(values.has("cid-ok")).toBe(true);
    }
  });

  it("a reserved-credential answer (the client's credential, e.g. on session replay) is scrubbed the same way", () => {
    const out = run([
      event([{ functionCall: { name: "adk_request_credential", args: { functionCallId: "o", authConfig }, id: "adk-cred-1" } }], { longRunningToolIds: ["adk-cred-1"] }),
      {
        invocationId: "inv_fixture_1",
        content: { role: "user", parts: [{ functionResponse: { name: "adk_request_credential", response: { ...authConfig }, id: "adk-cred-1" } }] },
      },
    ]);
    expectNoSecretAnywhere(out);
  });

  it("an ORPHAN reserved-credential answer (null id, no pending call, e.g. a fresh Normalizer) rides ext.google.unparsed scrubbed, snake_case wire included", () => {
    for (const response of [{ ...authConfig }, snakeCase(authConfig) as { [k: string]: JsonValue }]) {
      // willContinue is a genai FunctionResponse member the hand-typed AdkPart
      // does not declare: it proves the orphan carry is allowlisted too.
      const fr = { name: "adk_request_credential", response, willContinue: false };
      const out = run([{ invocationId: "inv_fixture_1", content: { role: "user", parts: [{ functionResponse: fr }] } }], { carryOriginal: true });
      expect(out.some((e) => e.type === "tool.done")).toBe(false);
      const ext = out.find((e) => e.type === "ext.google.unparsed") as { native?: { functionResponse?: { [k: string]: unknown } } } | undefined;
      expect(Object.keys(ext?.native?.functionResponse ?? {}).sort()).toEqual(["name", "response"]);
      expect(ext?.native?.functionResponse?.["name"]).toBe("adk_request_credential");
      const { values } = expectNoSecretAnywhere(out);
      for (const kept of ["cid-ok", "cred-key-ok"]) expect(values.has(kept)).toBe(true);
      expect(out.find((e) => e.type === "ext.google.unparsed")).toMatchObject({ partial: true }); // the flow named "password" is gone
    }
  });

  const stateDeltaOf = (out: AgEvent[]): JsonValue[] =>
    out.filter((e) => e.type === "state.delta").map((e) => (e as { patch: JsonValue }).patch);
  const foldedState = (out: AgEvent[]): unknown => {
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
    return r.result().state;
  };
  /** Every object, at any depth, that carries an OWN `__proto__` key. */
  const ownProtoPaths = (v: unknown, path = "$", hits: string[] = []): string[] => {
    if (Array.isArray(v)) v.forEach((x, i) => ownProtoPaths(x, `${path}[${i}]`, hits));
    else if (v !== null && typeof v === "object") {
      if (Object.hasOwn(v, "__proto__")) hits.push(path);
      for (const k of Object.keys(v)) ownProtoPaths((v as { [k: string]: unknown })[k], `${path}.${k}`, hits);
    }
    return hits;
  };
  const httpBearer = { authType: "http", http: { scheme: "bearer", credentials: { token: "SECRET_bearer_token" } } };
  const oauth2Exchanged = {
    authType: "oauth2",
    oauth2: {
      clientId: "cid-ok",
      clientSecret: "SECRET_client_secret",
      accessToken: "SECRET_access_token",
      refreshToken: "SECRET_refresh_token",
      codeVerifier: "SECRET_code_verifier",
      state: "SECRET_state",
      authCode: "SECRET_auth_code",
    },
  };

  it("state.delta omits every entry holding an ADK credential (an app key, the <scheme>_existing_exchanged_credential key, the bare and temp: credentialKey) and carries the rest unchanged, in order", () => {
    const stateDelta: { [k: string]: JsonValue } = {
      "app:theme": "dark",
      my_app_cred: httpBearer,
      bearer_existing_exchanged_credential: httpBearer,
      adk_oauth2_abc123: oauth2Exchanged,
      "temp:adk_oauth2_abc123": oauth2Exchanged,
      full: credential,
      counter: 3,
    };
    const out = run([event([], { actions: { stateDelta }, turnComplete: true, finishReason: "STOP" })]);
    expect(stateDeltaOf(out)).toEqual([{ "app:theme": "dark", counter: 3 }]);
    expect(Object.keys(stateDeltaOf(out)[0] as object)).toEqual(["app:theme", "counter"]);
    expectNoSecretAnywhere(out);
  });

  it("state.delta: the snake_case form, a credential nested at any depth (arrays included) and every temp: entry are omitted", () => {
    const stateDelta: { [k: string]: JsonValue } = {
      snake: { auth_type: "oauth2", oauth2: { access_token: "SECRET_snake_access" } },
      sa: { auth_type: "serviceAccount", service_account: { service_account_credential: { private_key: "SECRET_sa_key" } } },
      profile: { name: "ok", vault: [{ note: "x" }, { authType: "apiKey", apiKey: "SECRET_nested_api_key" }] },
      deep: { a: { b: { c: [[{ authType: "openIdConnect", oauth2: { idToken: "SECRET_deep_id_token" } }]] } } },
      "temp:k": "SECRET_temp_string",
      "temp:j": { token: "SECRET_temp_object" },
      keep: { authType: "oauth2" },
    };
    const out = run([event([], { actions: { stateDelta } })]);
    expect(stateDeltaOf(out)).toEqual([{ keep: { authType: "oauth2" } }]);
    expectNoSecretAnywhere(out);
  });

  it("state.delta: a whole ADK AuthConfig stored in state is omitted (only the any-depth walk reaches its credential subtrees)", () => {
    const stateDelta: { [k: string]: JsonValue } = {
      k: {
        authScheme: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://idp.example/token", scopes: {} } } },
        rawAuthCredential: { authType: "oauth2", oauth2: { clientSecret: "SECRET_a" } },
        exchangedAuthCredential: { authType: "oauth2", oauth2: { accessToken: "SECRET_b" } },
        credentialKey: "ck",
      },
      other: 1,
    };
    const out = run([event([], { actions: { stateDelta } })]);
    expect(stateDeltaOf(out)).toEqual([{ other: 1 }]);
    expectNoSecretAnywhere(out);
  });

  it("state.delta: a serviceAccount credential that holds no secret (useDefaultCredential) is still omitted: fail-closed by design, not a false positive", () => {
    const out = run([event([], { actions: { stateDelta: { k: { authType: "serviceAccount", serviceAccount: { useDefaultCredential: true } }, n: 2 } } })]);
    expect(stateDeltaOf(out)).toEqual([{ n: 2 }]);
    const state = foldedState(out);
    expect(state !== null && typeof state === "object" && Object.hasOwn(state, "k")).toBe(false);
  });

  it("state.delta: a credential that only names a stored credential (resourceRef, either spelling) is omitted; a bare resourceRef with no authType is carried", () => {
    const out = run([
      event([], {
        actions: {
          stateDelta: {
            k: { authType: "apiKey", resourceRef: "projects/1/locations/x/resources/LOCATOR_MARKER_k" },
            s: { auth_type: "oauth2", resource_ref: "projects/1/locations/x/resources/LOCATOR_MARKER_s" },
            plain: { resourceRef: "x" },
            nullRef: { authType: "apiKey", resourceRef: null },
          },
        },
      }),
    ]);
    // A null resourceRef is not a credential member (own and non-null only).
    expect(stateDeltaOf(out)).toEqual([{ plain: { resourceRef: "x" }, nullRef: { authType: "apiKey", resourceRef: null } }]);
    expect(JSON.stringify(out)).not.toContain("LOCATOR_MARKER");
    expect(JSON.stringify(foldedState(out))).not.toContain("LOCATOR_MARKER");
  });

  it("a rebuilt state map carries no reserved key: an own __proto__ in a JSON-parsed native (top level and nested) never reaches a patch or the folded state, on either path", () => {
    const natives: JsonValue[] = [
      // nothing omitted: the plain parse path
      JSON.parse('{"invocationId":"inv_fixture_1","author":"agent","content":{"role":"model","parts":[{"text":"ok"}]},"actions":{"stateDelta":{"__proto__":{"polluted":"SECRET_p"},"cart":3,"nested":{"__proto__":{"deep":"SECRET_p"},"b":2}}}}'),
      // an entry omitted: the rebuilt-map path
      JSON.parse('{"invocationId":"inv_fixture_1","author":"agent","content":{"role":"model","parts":[{"text":"ok"}]},"actions":{"stateDelta":{"__proto__":{"polluted":"SECRET_p"},"temp:k":"SECRET_temp","cart":3,"nested":{"__proto__":{"deep":"SECRET_p"},"b":2}}}}'),
    ];
    for (const native of natives) {
      const n = createAdkNormalizer({ invokeId: "adk" });
      const out = [...n.push(native), ...n.flush()];
      expect(stateDeltaOf(out)).toEqual([{ cart: 3, nested: { b: 2 } }]);
      expect(ownProtoPaths(out)).toEqual([]);
      const state = foldedState(out);
      expect(ownProtoPaths(state)).toEqual([]);
      // Neither dropped into a prototype: a rebuild by bracket assignment
      // would SET the prototype to the native's object instead of skipping it.
      for (const obj of [...stateDeltaOf(out), state]) {
        expect(Object.getPrototypeOf(obj)).toBe(Object.prototype);
        expect((obj as { polluted?: unknown }).polluted).toBeUndefined();
      }
      const nested = (stateDeltaOf(out)[0] as { nested?: object }).nested;
      expect(nested !== undefined && Object.getPrototypeOf(nested) === Object.prototype).toBe(true);
      expect(JSON.stringify(out)).not.toContain("SECRET_p");
      expect(JSON.stringify(state)).not.toContain("SECRET_p");
      expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    }
  });

  it("a rebuilt scope map carries no reserved key: an own __proto__ scope in a JSON-parsed credential question never reaches the wire", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [
      ...n.push(
        JSON.parse(
          '{"invocationId":"inv_fixture_1","longRunningToolIds":["adk-cred-1"],"content":{"role":"model","parts":[{"functionCall":{"name":"adk_request_credential","id":"adk-cred-1","args":{"functionCallId":"o","authConfig":{"authScheme":{"type":"oauth2","flows":{"clientCredentials":{"tokenUrl":"https://idp.example/t","scopes":{"__proto__":"x","read":"Read"}}}}}}}}]}}',
        ),
      ),
      ...n.flush(),
    ];    expect(JSON.stringify(out)).toContain('"read":"Read"');
    expect(ownProtoPaths(out)).toEqual([]);
  });

  it("state.delta: one event per native state change that keeps an entry, partial events included; none where it came empty or every entry is omitted", () => {
    const out = run([
      event([{ text: "Hel" }], { partial: true, actions: { stateDelta: { "temp:adk_x": oauth2Exchanged } } }),
      event([{ text: "Hello" }], { partial: false, actions: { stateDelta: { cred: httpBearer } }, turnComplete: true, finishReason: "STOP" }),
    ]);
    expect(stateDeltaOf(out)).toEqual([]);
    expectNoSecretAnywhere(out);
    // The stream does not show that something was omitted: it is that of the same events with an empty map.
    const bare = run([
      event([{ text: "Hel" }], { partial: true, actions: { stateDelta: {} } }),
      event([{ text: "Hello" }], { partial: false, actions: { stateDelta: {} }, turnComplete: true, finishReason: "STOP" }),
    ]);
    expect(out).toEqual(bare);
    expect(foldedState(out)).toBeUndefined();
    const kept = [1, 2].map((v) => event([{ text: `${v}` }], { partial: true, actions: { stateDelta: { v, cred: httpBearer } } }));
    expect(stateDeltaOf(run(kept))).toEqual([{ v: 1 }, { v: 2 }]);
  });

  it("state.delta never throws on a credential-bearing live native: undefined members are dropped and a Date rides as its ISO string (JSON semantics)", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const liveCredential = { authType: "oauth2", oauth2: { accessToken: "SECRET_live_access", refreshToken: undefined, expiresAt: undefined } };
    const native = {
      invocationId: "inv_fixture_1",
      author: "agent",
      content: { role: "model", parts: [{ text: "ok" }] },
      actions: { stateDelta: { "temp:adk_live": liveCredential, adk_live: liveCredential, when: new Date(0), count: 2 } },
    };
    let out: AgEvent[] = [];
    expect(() => {
      out = [...n.push(native as unknown as JsonValue), ...n.flush()];
    }).not.toThrow();
    expect(stateDeltaOf(out)).toEqual([{ when: "1970-01-01T00:00:00.000Z", count: 2 }]);
    expect(out.some((e) => e.type === "ext.google.unparsed")).toBe(false);
    expectNoSecretAnywhere(out);
  });

  it("negative control: a state delta with no ADK credential is carried byte-identical (app objects that merely name an authType, a null entry, malformed maps included)", () => {
    const maps: JsonValue[] = [
      { cart: 3 },
      { step: 1 },
      { profile: { authType: "oauth2" } },
      { x: { authType: "bearer", http: {} } },
      { my_tool_tokens: null },
      { cred: { authType: "oauth2", oauth2: null } },
      [],
      "x",
    ];
    for (const stateDelta of maps) {
      const n = createAdkNormalizer({ invokeId: "adk" });
      const out = [
        ...n.push({ invocationId: "inv_fixture_1", author: "agent", content: { role: "model", parts: [{ text: "ok" }] }, actions: { stateDelta } }),
        ...n.flush(),
      ];
      const patches = stateDeltaOf(out);
      expect(patches, JSON.stringify(stateDelta)).toHaveLength(1);
      expect(JSON.stringify(patches[0]), JSON.stringify(stateDelta)).toBe(JSON.stringify(stateDelta));
    }
  });

  it("state.delta: §8.0 item 28(b) holds for every patch shape", () => {
    const outOf = (stateDelta: JsonValue): AgEvent[] => {
      const n = createAdkNormalizer({ invokeId: "adk" });
      const out = [
        ...n.push({ invocationId: "inv_fixture_1", author: "agent", content: { role: "model", parts: [{ text: "ok" }] }, actions: { stateDelta } }),
        ...n.flush(),
      ];
      return out;
    };
    const patchOf = (stateDelta: JsonValue): { out: AgEvent[]; patch: JsonValue } => {
      const out = outOf(stateDelta);
      const patches = stateDeltaOf(out);
      expect(patches, JSON.stringify(stateDelta)).toHaveLength(1);
      return { out, patch: patches[0] ?? null };
    };
    // No unit remains: no event, other members included (the unit is
    // the whole patch, as it is the whole entry below).
    const emptied: JsonValue[] = [
      { authType: "apiKey", apiKey: "SECRET_fake_api_key" },
      { auth_type: "apiKey", api_key: "SECRET_fake_api_key_snake" },
      { authType: "apiKey", apiKey: "SECRET_fake_api_key", cart: 3 },
      { auth_type: "apiKey", api_key: "SECRET_s", cart: 3 },
      { auth_type: "oauth2", oauth2: { client_secret: "SECRET_cs", access_token: "SECRET_at" }, cart: 3 },
      httpBearer,
      oauth2Exchanged,
    ];
    for (const stateDelta of emptied) {
      const out = outOf(stateDelta);
      expect(stateDeltaOf(out), JSON.stringify(stateDelta)).toEqual([]);
      expect(foldedState(out), JSON.stringify(stateDelta)).toBeUndefined();
      expectNoSecretAnywhere(out);
    }
    // After an ordinary patch, an emptied one leaves the earlier state as it was.
    {
      const n = createAdkNormalizer();
      const ev = (stateDelta: JsonValue) => ({ invocationId: "inv_fixture_1", author: "agent", content: { role: "model", parts: [{ text: "ok" }] }, actions: { stateDelta } });
      const out = [...n.push(ev({ cart: 2 })), ...n.push(ev({ authType: "apiKey", apiKey: "SECRET_e", cart: 3 })), ...n.flush()];
      expect(stateDeltaOf(out)).toEqual([{ cart: 2 }]);
      expect(foldedState(out)).toEqual({ cart: 2 });
      expectNoSecretAnywhere(out);
    }
    // The same object as one entry: that entry is omitted, the rest rides.
    {
      const { out, patch } = patchOf({ entry: { authType: "apiKey", apiKey: "SECRET_fake_api_key" }, keep: 1 });
      expect(patch).toEqual({ keep: 1 });
      expectNoSecretAnywhere(out);
    }
    // Nothing to omit: carried byte-identical.
    const carried: JsonValue[] = [
      { authType: "apiKey" },
      { authType: "apiKey", apiKey: null },
      { authType: "bearer", http: {} },
      { authType: "apiKey", note: "plain" },
      { cart: 3, step: "two" },
    ];
    for (const stateDelta of carried) {
      const { patch } = patchOf(stateDelta);
      expect(JSON.stringify(patch), JSON.stringify(stateDelta)).toBe(JSON.stringify(stateDelta));
    }
  });

  // ── node data in provider-raw (event output, actions.agentState) ──
  const typedReply: { [k: string]: JsonValue } = {
    authScheme: { type: "apiKey", in: "header", name: "X-Key" },
    rawAuthCredential: { authType: "apiKey", apiKey: "SECRET_raw_reply" },
    exchangedAuthCredential: { authType: "apiKey", apiKey: "SECRET_exchanged_reply" },
    credentialKey: "fetch-key",
  };
  const typedReduced = {
    authScheme: { type: "apiKey", in: "header", name: "X-Key" },
    rawAuthCredential: { authType: "apiKey" },
    exchangedAuthCredential: { authType: "apiKey" },
    credentialKey: "fetch-key",
  };
  const untypedReply: { [k: string]: JsonValue } = { token: "SECRET_untyped_reply" };
  /** Producer-strict: every event the facet emitted parses as an AgEvent. */
  const parsesStrict = (out: AgEvent[]): AgEvent[] => {
    for (const e of out) expect(() => AgEvent.parse(e), JSON.stringify(e).slice(0, 120)).not.toThrow();
    return out;
  };
  const rawCarries = (out: AgEvent[]): { [k: string]: JsonValue }[] =>
    parsesStrict(out)
      .filter((e) => e.type === "content.block")
      .map((e) => (e as { block: { type: string; raw?: JsonValue } }).block)
      .filter((b) => b.type === "provider-raw" && isRecord(b.raw))
      .map((b) => b.raw as { [k: string]: JsonValue });
  const carryOf = (out: AgEvent[], member: string): JsonValue | undefined =>
    rawCarries(out).find((r) => Object.hasOwn(r, member))?.[member];
  const isRecord = (v: unknown): v is { [k: string]: JsonValue } => v !== null && typeof v === "object" && !Array.isArray(v);

  it("node data: an ADK credential object inside actions.agentState.input, output or output.result is reduced to its allowlisted members; the rest rides unchanged", () => {
    const cases: [Partial<AdkEvent>, (out: AgEvent[]) => JsonValue | undefined, JsonValue][] = [
      [{ actions: { agentState: { input: typedReply } } }, (o) => carryOf(o, "agentState"), { input: typedReduced }],
      [{ output: typedReply }, (o) => carryOf(o, "output"), typedReduced],
      [{ output: { result: typedReply, step: 2 } }, (o) => carryOf(o, "output"), { result: typedReduced, step: 2 }],
      [
        { output: { cred: { auth_type: "apiKey", api_key: "SECRET_snake_key", resource_ref: "r" } } },
        (o) => carryOf(o, "output"),
        { cred: { auth_type: "apiKey" } },
      ],
    ];
    for (const [extra, pick, want] of cases) {
      const out = run([event([{ text: "done" }], { ...extra, turnComplete: true, finishReason: "STOP" })]);
      expect(pick(out), JSON.stringify(extra)).toEqual(want);
      expectNoSecretAnywhere(out);
    }
  });

  it("node data: a response named adk_request_credential, nested at any depth, keeps only its id, its name and the allowlisted response (an untyped reply becomes {}), matched by name, never by id", () => {
    const record = (reply: JsonValue) => ({ role: "user", parts: [{ functionResponse: { id: "fetch-key", name: "adk_request_credential", response: reply } }] });
    const reduced = (response: JsonValue) => ({ role: "user", parts: [{ functionResponse: { id: "fetch-key", name: "adk_request_credential", response } }] });
    const cases: [Partial<AdkEvent>, string, JsonValue][] = [
      [{ actions: { agentState: { input: record(typedReply) } } }, "agentState", { input: reduced(typedReduced) }],
      [{ actions: { agentState: { input: record(untypedReply) } } }, "agentState", { input: reduced({}) }],
      [{ output: { history: [record(untypedReply)] } }, "output", { history: [reduced({})] }],
      [{ output: { fr: { name: "adk_request_credential", id: "any-other-id", response: "SECRET_string_reply", willContinue: false } } }, "output", { fr: { name: "adk_request_credential", id: "any-other-id" } }],
    ];
    for (const [extra, member, want] of cases) {
      const out = run([event([{ text: "done" }], { ...extra, turnComplete: true, finishReason: "STOP" })]);
      expect(carryOf(out, member), JSON.stringify(extra)).toEqual(want);
      expectNoSecretAnywhere(out);
    }
    // The id alone never matches: another tool's response under the same id rides unchanged.
    const other = { id: "fetch-key", name: "lookup", response: { token: "app-owned" } };
    const out = run([event([{ text: "done" }], { output: { other }, turnComplete: true, finishReason: "STOP" })]);
    expect(carryOf(out, "output")).toEqual({ other });
  });

  it("node data (known limit): an untyped reply forwarded bare, not inside a credential object or a response naming adk_request_credential, is not recognisable within one event and rides unchanged", () => {
    for (const extra of [{ actions: { agentState: { input: { token: "t-open" } } } }, { output: { token: "t-open" } }, { output: { result: { token: "t-open" } } }] as Partial<AdkEvent>[]) {
      const out = run([event([{ text: "done" }], { ...extra, turnComplete: true, finishReason: "STOP" })]);
      expect(JSON.stringify(rawCarries(out))).toContain("t-open");
    }
  });

  it("node data never throws: a live value with undefined members is reduced; a cyclic value rides with \"[Circular]\" at the repeated node and is reduced too", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const live = { invocationId: "inv_fixture_1", author: "node", content: { role: "model", parts: [{ text: "x" }] }, output: { cred: { authType: "apiKey", apiKey: "SECRET_live", resourceRef: undefined }, note: undefined } };
    let out: AgEvent[] = [];
    expect(() => {
      out = [...n.push(live as unknown as JsonValue)];
    }).not.toThrow();
    expect(carryOf(out, "output")).toEqual({ cred: { authType: "apiKey" } });
    const cyclic: { [k: string]: unknown } = { cred: { authType: "apiKey", apiKey: "SECRET_cyclic" } };
    cyclic["self"] = cyclic;
    const n2 = createAdkNormalizer({ invokeId: "adk" });
    let out2: AgEvent[] = [];
    expect(() => {
      out2 = [...n2.push({ invocationId: "inv_fixture_1", author: "node", content: { role: "model", parts: [{ text: "y" }] }, output: cyclic, route: "r" } as unknown as JsonValue), ...n2.flush()];
    }).not.toThrow();
    expect(carryOf(out2, "output")).toEqual({ cred: { authType: "apiKey" }, self: "[Circular]" });
    expect(carryOf(out2, "route")).toBe("r");
    expect(JSON.stringify(out2)).not.toContain("SECRET_cyclic");
    expect(out2.some((e) => e.type === "ext.google.unparsed")).toBe(false);
  });

  it("negative control: node data with no credential object and no credential-request response is carried byte-identical", () => {
    const values: JsonValue[] = [
      { result: { cart: 3 }, authType: "oauth2" },
      { input: { parts: [{ functionResponse: { id: "c1", name: "echo", response: { ok: true } } }] } },
      "plain LLM text as output",
      [1, { authType: "bearer", http: {} }],
    ];
    for (const v of values) {
      const out = run([event([{ text: "done" }], { output: v, actions: { agentState: { input: v } }, turnComplete: true, finishReason: "STOP" })]);
      expect(JSON.stringify(carryOf(out, "output"))).toBe(JSON.stringify(v));
      expect(JSON.stringify(carryOf(out, "agentState"))).toBe(JSON.stringify({ input: v }));
    }
  });

  // ── the same event's text rendering of a reduced output ──
  const textDeltas = (out: AgEvent[]): string[] =>
    parsesStrict(out).filter((e) => e.type === "text.delta").map((e) => (e as { delta: string }).delta);

  it("rendering: the same event's text part byte-equal to JSON.stringify(output) is omitted when the node-data reduction changed output (typed output, output.result, a named response)", () => {
    const outputs: JsonValue[] = [
      typedReply,
      { result: typedReply },
      { history: [{ role: "user", parts: [{ functionResponse: { id: "fetch-key", name: "adk_request_credential", response: untypedReply } }] }] },
    ];
    for (const output of outputs) {
      const out = run([event([{ text: JSON.stringify(output) }], { output, turnComplete: true, finishReason: "STOP" })]);
      expect(textDeltas(out), JSON.stringify(output)).toEqual([]);
      expect(out.some((e) => e.type === "text.start")).toBe(false);
      expectNoSecretAnywhere(out);
    }
  });

  it("rendering: omitted before the aggregate text is computed, so a streamed turn's residual tail cannot re-emit it", () => {
    const rendering = JSON.stringify(typedReply);
    const out = run([
      event([{ text: "Working" }], { partial: true }),
      event([{ text: "Working" }, { text: rendering }], { output: typedReply, turnComplete: true, finishReason: "STOP" }),
    ]);
    expect(textDeltas(out).join("")).toBe("Working");
    expectNoSecretAnywhere(out);
  });

  it("rendering: when the omitted part was the event's only content, the event types equal those of the same native without that part", () => {
    const twin = (parts: AdkPart[]) =>
      run([event(parts, { output: typedReply, turnComplete: true, finishReason: "STOP" })]).map((e) => e.type);
    const types = twin([{ text: JSON.stringify(typedReply) }]);
    expect(types).toEqual(twin([]));
    expect(types).toContain("message.start");
    expect(types).toContain("message.end");
  });

  it("rendering scope: only a byte-equal rendering of an output the reduction changed is omitted (known residue: a bare-string reply, a substring, model text)", () => {
    const cases: [JsonValue, string][] = [
      // A bare-string reply: ADK renders a string as itself, and nothing was reduced.
      ["SECRET_bare_string_reply", "SECRET_bare_string_reply"],
      // Model text restating a value (an LLM node's output is its text).
      ["The input holds a token.", "The input holds a token."],
      // An output with no credential: its rendering rides unchanged.
      [{ result: { cart: 3 } }, JSON.stringify({ result: { cart: 3 } })],
      // Not byte-equal: a text that merely contains the rendering.
      [typedReply, `Result: ${JSON.stringify(typedReply)}`],
    ];
    for (const [output, text] of cases) {
      const out = run([event([{ text }], { output, turnComplete: true, finishReason: "STOP" })]);
      expect(textDeltas(out), text).toEqual([text]);
    }
  });

  // ── every other provider-raw carry ──
  const credObj = { authType: "apiKey", apiKey: "SECRET_widen_key", resourceRef: "r" };
  const credReduced = { authType: "apiKey" };
  const namedReply = { name: "adk_request_credential", id: "k", response: { token: "SECRET_widen_reply" } };
  /** Raw natives, off the hand-typed contract on purpose (a host may push any shape). */
  const runRaw = (natives: unknown[]): AgEvent[] => {
    const n = createAdkNormalizer({ invokeId: "adk", carrySummary: true, carryOriginal: true });
    const out: AgEvent[] = [];
    for (const x of natives) out.push(...n.push(x as JsonValue));
    out.push(...n.flush());
    return out;
  };
  const rawEvent = (extra: { [k: string]: unknown }, parts: unknown[] = [{ text: "done" }]) => ({
    invocationId: "inv_fixture_1",
    content: { role: "model", parts },
    turnComplete: true,
    finishReason: "STOP",
    ...extra,
  });

  it("every provider-raw carry reduces a credential object the same way: customMetadata, route, nodeInfo, isolationScope, citationMetadata, artifactDelta, renderUiWidgets", () => {
    const cases: [{ [k: string]: unknown }, string, JsonValue][] = [
      [{ customMetadata: { keep: 1, cred: credObj } }, "customMetadata", { keep: 1, cred: credReduced }],
      [{ route: { cred: credObj } }, "route", { cred: credReduced }],
      [{ nodeInfo: { path: "wf.n", extra: [credObj] } }, "nodeInfo", { path: "wf.n", extra: [credReduced] }],
      [{ isolationScope: { cred: credObj } }, "isolationScope", { cred: credReduced }],
      [{ citationMetadata: { citations: [{ uri: "u", cred: credObj }] } }, "citationMetadata", { citations: [{ uri: "u", cred: credReduced }] }],
      [{ actions: { artifactDelta: { f: 1, cred: credObj } } }, "artifactDelta", { f: 1, cred: credReduced }],
      [{ actions: { renderUiWidgets: [{ w: namedReply }] } }, "renderUiWidgets", [{ w: { name: "adk_request_credential", id: "k", response: {} } }]],
    ];
    for (const [extra, member, want] of cases) {
      const out = runRaw([rawEvent(extra)]);
      expect(carryOf(out, member), member).toEqual(want);
      expectNoSecretAnywhere(out);
    }
  });

  it("a compacted event's content, a Part-level unmapped field, an unmappable arm and an MCP non-text part reduce too", () => {
    const compacted = runRaw([
      { invocationId: "inv_fixture_1", isCompacted: true, compactedContent: { role: "user", parts: [{ functionResponse: namedReply }] } },
    ]);
    expect(JSON.stringify(parsesStrict(compacted))).not.toContain("SECRET_");
    expect(JSON.stringify(compacted)).toContain('"name":"adk_request_credential"');

    const partField = runRaw([rawEvent({}, [{ text: "t", partMetadata: { cred: credObj } }])]);
    expect(carryOf(partField, "partMetadata")).toEqual({ cred: credReduced });

    const arm = runRaw([rawEvent({}, [{ functionResponse: [credObj] }])]);
    expect(carryOf(arm, "functionResponse")).toEqual([credReduced]);

    const mcp = runRaw([
      rawEvent({ turnComplete: undefined, finishReason: undefined }, [{ functionCall: { name: "fetch", args: {}, id: "c1" } }]),
      { invocationId: "inv_fixture_1", content: { role: "user", parts: [{ functionResponse: { name: "fetch", id: "c1", response: { content: [{ type: "resource", resource: { cred: credObj } }] } } }] } },
    ]);
    const done = parsesStrict(mcp).find((e) => e.type === "tool.done") as { content?: JsonValue } | undefined;
    expect(done?.content).toEqual([{ type: "provider-raw", vendor: "google", raw: { type: "resource", resource: { cred: credReduced } } }]);
    for (const out of [partField, arm, mcp]) expect(JSON.stringify(out)).not.toContain("SECRET_");
  });

  it("negative control: provider-raw carries with no credential object and no credential-request response are byte-identical", () => {
    const extra = {
      customMetadata: { authType: "oauth2", note: "x" },
      route: "r",
      nodeInfo: { path: "wf.n" },
      actions: { artifactDelta: { f: 2 }, renderUiWidgets: [{ id: "w", provider: "mcp", payload: { name: "other", response: { token: "app-owned" } } }] },
    };
    const out = runRaw([rawEvent(extra, [{ text: "done", partMetadata: { k: [1, { authType: "bearer", http: {} }] } }])]);
    expect(JSON.stringify(carryOf(out, "customMetadata"))).toBe(JSON.stringify(extra.customMetadata));
    expect(JSON.stringify(carryOf(out, "renderUiWidgets"))).toBe(JSON.stringify(extra.actions.renderUiWidgets));
    expect(JSON.stringify(carryOf(out, "partMetadata"))).toBe(JSON.stringify({ k: [1, { authType: "bearer", http: {} }] }));
  });

  it("negative control: an ordinary ORPHAN response still rides ext.google.unparsed whole", () => {
    const fr = { name: "ghost", response: { token: "not-a-credential-here", state: "ok" }, willContinue: false };
    const out = run([{ invocationId: "inv_fixture_1", content: { role: "user", parts: [{ functionResponse: fr }] } }], { carryOriginal: true });
    expect(out.find((e) => e.type === "ext.google.unparsed")).toMatchObject({ native: { functionResponse: fr } });
  });

  it("the security scheme rides member by member: each type's declared members survive whole, anything undeclared or non-string is dropped", () => {
    const schemes: { [k: string]: JsonValue }[] = [
      { type: "http", description: "Bearer auth", scheme: "bearer", bearerFormat: "JWT" },
      { type: "apiKey", description: "Key header", name: "X-API-Key", in: "header" },
      { type: "openIdConnect", description: "OIDC", openIdConnectUrl: "https://idp.example/.well-known/openid-configuration" },
      {
        type: "oauth2",
        description: "All four flows",
        flows: {
          implicit: { authorizationUrl: "https://idp.example/i", refreshUrl: "https://idp.example/r", scopes: { a: "A" } },
          password: { tokenUrl: "https://idp.example/p", refreshUrl: "https://idp.example/r", scopes: { b: "B" } },
          clientCredentials: { tokenUrl: "https://idp.example/c", refreshUrl: "https://idp.example/r", scopes: { c: "C" } },
          authorizationCode: { authorizationUrl: "https://idp.example/a", tokenUrl: "https://idp.example/t", refreshUrl: "https://idp.example/r", scopes: { d: "D" } },
        },
      },
      {
        type: "openIdConnect",
        authorizationEndpoint: "https://idp.example/authorize",
        tokenEndpoint: "https://idp.example/token",
        userinfoEndpoint: "https://idp.example/userinfo",
        revocationEndpoint: "https://idp.example/revoke",
        tokenEndpointAuthMethodsSupported: ["client_secret_basic"],
        grantTypesSupported: ["authorization_code"],
        scopes: ["openid", "email"],
      },
    ];
    for (const scheme of schemes) {
      const planted: { [k: string]: JsonValue } = {
        ...scheme,
        "x-api-key-value": "SECRET_scheme_extension",
        credentials: { token: "SECRET_scheme_credentials" },
        ...(scheme["description"] !== undefined ? { description: { token: "SECRET_non_string_leaf" } } : {}),
      };
      const expected = { ...scheme };
      if (scheme["description"] !== undefined) delete expected["description"];
      for (const [cfg, want] of [
        [{ authScheme: planted }, { authScheme: expected }],
        [snakeCase({ authScheme: planted }), snakeCase({ authScheme: expected })],
      ] as const) {
        const out = run([event([], { actions: { requestedAuthConfigs: { fc_1: cfg as { [k: string]: JsonValue } } } })]);
        const ask = out.find((e) => e.type === "hitl.ask") as { metadata?: { authConfig?: unknown } } | undefined;
        expect(ask?.metadata?.authConfig).toEqual(want);
        expectNoSecretAnywhere(out);
      }
      const clean = run([event([], { actions: { requestedAuthConfigs: { fc_1: { authScheme: scheme } } } })]);
      const cleanAsk = clean.find((e) => e.type === "hitl.ask") as { metadata?: { authConfig?: { [k: string]: unknown } } } | undefined;
      expect(cleanAsk?.metadata?.authConfig?.["authScheme"], `${String(scheme["type"])} scheme survives whole`).toEqual(scheme);
    }
  });

  it("negative control: an ordinary tool's args and response are forwarded unchanged", () => {
    const args = { query: "state of the union", token: "not-a-credential-here" };
    const out = run([
      event([{ functionCall: { name: "search", args, id: "c1" } }]),
      { invocationId: "inv_fixture_1", content: { role: "user", parts: [{ functionResponse: { name: "search", response: { state: "ok" }, id: "c1" } }] } },
    ]);
    expect(out.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: args });
    expect(out.find((e) => e.type === "tool.done")).toMatchObject({ content: [{ type: "data", data: { state: "ok" } }] });
  });
});

describe("createAdkNormalizer — actions.requestedToolConfirmations → hitl.ask (kind approval)", () => {
  // ADK serializes requestedToolConfirmations as dict[str, ToolConfirmation]
  // keyed by the function-call-id; hint -> message, confirmed/payload -> metadata.
  it("emits hitl.ask approval for each requestedToolConfirmation dict entry (key = call id)", () => {
    const out = run([
      event([], {
        actions: {
          requestedToolConfirmations: {
            fc_del_1: { hint: "Confirm delete?", confirmed: false, payload: { path: "/x" } },
          },
        },
      }),
    ]);
    const ask = out.find((e) => e.type === "hitl.ask");
    expect(ask).toMatchObject({
      type: "hitl.ask",
      askId: "approval_fc_del_1",
      kind: "approval",
      toolCallId: "fc_del_1",
      message: "Confirm delete?",
      metadata: { confirmed: false, payload: { path: "/x" } },
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("a requestedToolConfirmations map with two entries emits two hitl.ask approval, one per entry in the map's order, and the paused close carries both in that order", () => {
    const out = run([
      event([], {
        actions: {
          requestedToolConfirmations: {
            fc_del_2: { hint: "Delete /b?", confirmed: false, payload: { path: "/b" } },
            fc_del_1: { hint: "Delete /a?", confirmed: false, payload: { path: "/a" } },
          },
        },
      }),
    ]);
    expect(out.filter((e) => e.type === "hitl.ask")).toEqual([
      expect.objectContaining({ askId: "approval_fc_del_2", kind: "approval", toolCallId: "fc_del_2", message: "Delete /b?", metadata: { confirmed: false, payload: { path: "/b" } } }),
      expect.objectContaining({ askId: "approval_fc_del_1", kind: "approval", toolCallId: "fc_del_1", message: "Delete /a?", metadata: { confirmed: false, payload: { path: "/a" } } }),
    ]);
    const done = out.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({ outcome: { type: "paused", asks: [{ toolCallId: "fc_del_2" }, { toolCallId: "fc_del_1" }] } });
  });
});

describe("createAdkNormalizer — HITL pauses fold as outcome:paused at the real close path (audit M26)", () => {
  // The pause-signaling event carries no functionCall part (the call itself
  // already streamed in an earlier event) but DOES carry the completion
  // signals (turnComplete/finishReason) that make maybeCloseTurn's
  // is_final_response check true — the REAL close path, not flush/truncation.
  it("requestedAuthConfigs on the close-path event folds turn.done to outcome:paused with the ask, NOT success", () => {
    const out = run([
      event([], {
        partial: false,
        turnComplete: true,
        actions: {
          requestedAuthConfigs: {
            fc_gmail_1: { authScheme: { type: "oauth2", flows: {} }, credentialKey: "adk_gmail_cred" },
          },
        },
      }),
    ]);
    const done = out.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({
      type: "turn.done",
      outcome: {
        type: "paused",
        asks: [
          {
            askId: "auth_fc_gmail_1",
            kind: "auth",
            toolCallId: "fc_gmail_1",
            metadata: {
              authConfig: { authScheme: { type: "oauth2", flows: {} }, credentialKey: "adk_gmail_cred" },
            },
          },
        ],
      },
    });
    expect(out.some((e) => e.type === "turn.abort")).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("requestedToolConfirmations on the close-path event folds turn.done to outcome:paused with the ask, NOT success", () => {
    const out = run([
      event([], {
        partial: false,
        turnComplete: true,
        actions: {
          requestedToolConfirmations: {
            fc_del_1: { hint: "Confirm delete?", confirmed: false, payload: { path: "/x" } },
          },
        },
      }),
    ]);
    const done = out.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({
      type: "turn.done",
      outcome: {
        type: "paused",
        asks: [
          {
            askId: "approval_fc_del_1",
            kind: "approval",
            toolCallId: "fc_del_1",
            message: "Confirm delete?",
            metadata: { confirmed: false, payload: { path: "/x" } },
          },
        ],
      },
    });
    expect(out.some((e) => e.type === "turn.abort")).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("folds asks from BOTH arms on the same close-path event, in emission order", () => {
    const out = run([
      event([], {
        partial: false,
        turnComplete: true,
        actions: {
          requestedAuthConfigs: {
            fc_a: { scope: "x" },
            fc_b: { scope: "y" },
          },
          requestedToolConfirmations: {
            fc_c: { hint: "confirm?" },
          },
        },
      }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as
      | { outcome?: { type?: string; asks?: Array<{ askId: string }> } }
      | undefined;
    expect(done?.outcome?.type).toBe("paused");
    expect(done?.outcome?.asks?.map((a) => a.askId)).toEqual(["auth_fc_a", "auth_fc_b", "approval_fc_c"]);
  });

  it("a resolved/no-asks close-path event still closes outcome:success (control)", () => {
    const out = run([
      event([{ text: "Hello" }], { partial: false, turnComplete: true, finishReason: "STOP" }),
    ]);
    const done = out.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });

  it("a truncated stream with pending asks but no pause-ending event aborts at flush — never fabricates paused (INV-FLUSH)", () => {
    // Engine shape (@google/adk 2.1.0, requestInputTool): the model's
    // adk_request_input call, then a content-less skipSummarization event that
    // ENDS the pause. Here the stream is cut after the call, so the pause-ending
    // event never arrives. The ask is pending, but a truncated pause is a
    // truncation (INV-FLUSH): flush() aborts and does NOT consult the
    // pending-asks bookkeeping to fabricate a paused close. (R&D item 6 step 1:
    // an event carrying requestedAuthConfigs now IS a pause-ending event, so
    // the pre-step-1 fixture no longer models truncation.)
    const out = run([
      event([{ functionCall: { name: "adk_request_input", args: { message: "Which city?" }, id: "adk-in-1" } }], {
        turnComplete: true,
        longRunningToolIds: ["adk-in-1"],
      }),
    ]);
    expect(out.some((e) => e.type === "hitl.ask")).toBe(true);
    expect(out.some((e) => e.type === "turn.done")).toBe(false);
    expect(out.find((e) => e.type === "turn.abort")).toBeDefined();
  });

  it("the same truncated stream with the hostCompletion opt-in and no host-completion event (an abnormal end) also aborts at flush — no pause signal, no paused close", () => {
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [
      ...n.push(
        toJson(
          event([{ functionCall: { name: "adk_request_input", args: { message: "Which city?" }, id: "adk-in-1" } }], {
            turnComplete: true,
            longRunningToolIds: ["adk-in-1"],
          }),
        ),
      ),
      ...n.flush(),
    ];
    expect(out.some((e) => e.type === "hitl.ask")).toBe(true);
    expect(out.some((e) => e.type === "turn.done")).toBe(false);
    expect(out.find((e) => e.type === "turn.abort")).toMatchObject({ reason: "stream-truncated" });
  });
});

describe("createAdkNormalizer — ADK pause family + Workflow nodeInfo gate (R&D item 6: no park; a pause closes paused at the invocation's end)", () => {
  // Fixtures mirror event sequences observed on the REAL @google/adk 2.1.0
  // engine (offline, stub model; authors, roles, reserved calls, actions,
  // longRunningToolIds and nodeInfo as ADK built them). Every stream is one
  // invoke through one Normalizer with exactly one flush (SPEC §8.0 Lifetime).
  const INV = "e-inv-1";
  const emptyActions = { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} };
  const ev = (e: Partial<AdkEvent>): AdkEvent => ({ invocationId: INV, actions: { ...emptyActions }, ...e });
  const node = (path: string) => ({ nodeInfo: { path } });
  const usage = { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 };

  /** The whole-stream checks every fixture must pass. */
  function fold(out: AgEvent[]) {
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
    const terminals = out.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
    expect(terminals).toHaveLength(1);
    const t = terminals[0];
    if (t === undefined) throw new Error("no terminal");
    // Nothing after the terminal (INV-MSG / INV-TURN).
    expect(out.indexOf(t)).toBe(out.length - 1);
    return t;
  }
  /** Split push() output from flush() output for one stream. */
  function pushAndFlush(events: AdkEvent[]) {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const pushed = events.flatMap((e) => n.push(toJsonValue(e)));
    const flushed = n.flush();
    return { pushed, flushed, all: [...pushed, ...flushed] };
  }

  // (a)/(b)/(c) share the head: classify routes, the LLM node calls echo and answers.
  const workflowHead = (): AdkEvent[] => [
    ev({ author: "classify", output: "Echo wf-probe", route: "tool", ...node("spike_workflow.classify") }),
    ev({
      author: "spike",
      content: { role: "model", parts: [{ functionCall: { name: "echo", args: { message: "wf-probe" }, id: "adk-c1" } }] },
      turnComplete: true,
      usageMetadata: usage,
      ...node("spike_workflow.spike"),
      isolationScope: "spike_workflow.spike@1",
    }),
    ev({
      author: "spike",
      content: { role: "user", parts: [{ functionResponse: { name: "echo", response: { echoed: "wf-probe" }, id: "adk-c1" } }] },
      ...node("spike_workflow.spike"),
      isolationScope: "spike_workflow.spike@1",
    }),
    ev({
      author: "spike",
      content: { role: "model", parts: [{ text: "Done." }] },
      turnComplete: true,
      finishReason: "STOP",
      usageMetadata: usage,
      output: "Done.",
      nodeInfo: { path: "spike_workflow.spike", outputFor: ["spike_workflow.spike"], messageAsOutput: true },
      isolationScope: "spike_workflow.spike@1",
    }),
  ];

  it("(a) workflow pause: the LLM node's final text does NOT close; the root's input record ends the pause, closed paused at the invocation's end (flush() without the opt-in)", () => {
    const { pushed, flushed, all } = pushAndFlush([
      ...workflowHead(),
      ev({
        author: "approve",
        content: { role: "model", parts: [{ functionCall: { name: "adk_request_input", args: { interruptId: "approve-1", payload: { draft: "Done." }, message: "Approve?", response_schema: null }, id: "approve-1" } }] },
        longRunningToolIds: ["approve-1"],
        actions: { ...emptyActions, agentState: { input: "Done." } },
        ...node("spike_workflow.approve"),
      }),
      ev({
        author: "spike_workflow",
        longRunningToolIds: ["approve-1"],
        actions: { ...emptyActions, agentState: { input: "Echo wf-probe" } },
        ...node("spike_workflow"),
      }),
    ]);
    const t = fold(all);
    expect(flushed).toContain(t);
    expect(pushed.some((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort")).toBe(false);
    expect(t).toMatchObject({
      type: "turn.done",
      finishReason: "paused",
      outcome: { type: "paused", asks: [{ askId: "approve-1", kind: "text", toolCallId: "approve-1", message: "Approve?", metadata: { payload: { draft: "Done." } } }] },
      usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 },
    });
    expect(all.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
  });

  it("(b) workflow complete without the host-completion signal: no success close; flush aborts, message.end keeps the usage (the hostCompletion opt-in closes it success)", () => {
    const { flushed, all } = pushAndFlush([
      ...workflowHead(),
      ev({
        author: "finalize",
        content: { role: "model", parts: [{ text: "{\"done\":true,\"result\":\"Done.\"}" }] },
        output: { done: true, result: "Done." },
        nodeInfo: { path: "spike_workflow.finalize", outputFor: ["spike_workflow.finalize"] },
      }),
    ]);
    const t = fold(all);
    expect(flushed).toContain(t);
    expect(t).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
    expect(all.some((e) => e.type === "turn.done")).toBe(false);
    const end = flushed.find((e) => e.type === "message.end");
    expect(end).toMatchObject({ usage: { inputTokens: 20, outputTokens: 6, totalTokens: 26 } });
  });

  it("(c) terminal-LlmAgent workflow without the host-completion signal: the node's STOP text never closes success (abort at flush; the hostCompletion opt-in closes it success)", () => {
    const { flushed, all } = pushAndFlush(workflowHead());
    const t = fold(all);
    expect(flushed).toContain(t);
    expect(t).toMatchObject({ type: "turn.abort" });
  });

  it("(i)/(j) truncated workflow streams (after the spike final, after classify) never close success", () => {
    for (const events of [workflowHead(), workflowHead().slice(0, 1)]) {
      const t = fold(pushAndFlush(events).all);
      expect(t).toMatchObject({ type: "turn.abort" });
    }
  });

  it("(d) plain requireConfirmation: the confirmation-request event closes paused with ONE approval ask that names the call that waits, and ADK's request in its metadata (item 26)", () => {
    const { flushed, all } = pushAndFlush([
      ev({
        author: "agent",
        content: { role: "model", parts: [{ functionCall: { name: "delete_file", args: { path: "/x" }, id: "adk-orig" } }] },
        turnComplete: true,
        usageMetadata: usage,
      }),
      ev({
        author: "agent",
        content: { role: "user", parts: [{ functionCall: { name: "adk_request_confirmation", args: { originalFunctionCall: { name: "delete_file", args: { path: "/x" }, id: "adk-orig" }, toolConfirmation: { hint: "Approve delete_file()?", confirmed: false } }, id: "adk-conf" } }] },
        longRunningToolIds: ["adk-conf"],
        actions: { ...emptyActions, requestedToolConfirmations: { "adk-orig": { hint: "Approve delete_file()?", confirmed: false } }, skipSummarization: true },
      }),
    ]);
    const t = fold(all);
    expect(flushed).toContain(t);
    expect(t).toMatchObject({
      type: "turn.done",
      finishReason: "paused",
      outcome: {
        type: "paused",
        asks: [
          {
            askId: "approval_adk-conf",
            kind: "approval",
            toolCallId: "adk-orig",
            message: "Approve delete_file()?",
            metadata: { requestCallId: "adk-conf", confirmed: false, originalFunctionCall: { name: "delete_file", args: { path: "/x" }, id: "adk-orig" } },
          },
        ],
      },
    });
    // item 26 dedupe: item 18's entry for the same original id yields no second ask.
    expect(all.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
  });

  it("(e) plain credential: the functionResponse carrying requestedAuthConfigs closes paused with ONE auth ask that names the call that waits, and ADK's request in its metadata (item 26)", () => {
    const { flushed, all } = pushAndFlush([
      ev({
        author: "agent",
        content: { role: "model", parts: [{ functionCall: { name: "read_mail", args: {}, id: "adk-orig" } }] },
        turnComplete: true,
      }),
      ev({
        author: "agent",
        content: { role: "user", parts: [{ functionCall: { name: "adk_request_credential", args: { functionCallId: "adk-orig" }, id: "adk-cred" } }] },
        longRunningToolIds: ["adk-cred"],
      }),
      ev({
        author: "agent",
        content: { role: "user", parts: [{ functionResponse: { name: "read_mail", response: { status: "pending auth" }, id: "adk-orig" } }] },
        actions: { ...emptyActions, requestedAuthConfigs: { "adk-orig": { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "k" } } },
      }),
    ]);
    const t = fold(all);
    expect(flushed).toContain(t);
    expect(t).toMatchObject({
      type: "turn.done",
      finishReason: "paused",
      outcome: {
        type: "paused",
        asks: [
          {
            askId: "auth_adk-cred",
            kind: "auth",
            toolCallId: "adk-orig",
            metadata: { requestCallId: "adk-cred" },
          },
        ],
      },
    });
    // item 26 dedupe: item 12's entry for the same original id yields no second ask.
    expect(all.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
  });

  it("(f) plain requestInputTool: text ask, closed paused by the content-less skipSummarization event", () => {
    const { flushed, all } = pushAndFlush([
      ev({
        author: "agent",
        content: { role: "model", parts: [{ functionCall: { name: "adk_request_input", args: { message: "Which city?" }, id: "adk-in" } }] },
        turnComplete: true,
        longRunningToolIds: ["adk-in"],
      }),
      ev({ author: "agent", actions: { ...emptyActions, skipSummarization: true } }),
    ]);
    const t = fold(all);
    expect(flushed).toContain(t);
    expect(t).toMatchObject({
      type: "turn.done",
      finishReason: "paused",
      outcome: { type: "paused", asks: [{ askId: "adk-in", kind: "text", toolCallId: "adk-in", message: "Which city?" }] },
    });
  });

  it("a response_schema object makes the input ask a form carrying the schema", () => {
    const schema = { type: "object", properties: { city: { type: "string" } } };
    const out = pushAndFlush([
      ev({
        author: "agent",
        content: { role: "model", parts: [{ functionCall: { name: "adk_request_input", args: { message: "City?", response_schema: schema }, id: "adk-in" } }] },
        turnComplete: true,
        longRunningToolIds: ["adk-in"],
      }),
      ev({ author: "agent", actions: { ...emptyActions, skipSummarization: true } }),
    ]).all;
    expect(out.find((e) => e.type === "hitl.ask")).toMatchObject({ kind: "form", schema });
    fold(out);
  });

  it("(g) workflow FunctionNode credential: the reserved call yields an auth ask and the root record closes paused (item 26)", () => {
    const { flushed, all } = pushAndFlush([
        ev({
          author: "fetch",
          content: { role: "model", parts: [{ functionCall: { name: "adk_request_credential", args: {}, id: "k2" } }] },
          longRunningToolIds: ["k2"],
          actions: { ...emptyActions, agentState: { input: "x" } },
          ...node("cred_wf.fetch"),
        }),
        ev({ author: "cred_wf", longRunningToolIds: ["k2"], actions: { ...emptyActions, agentState: { input: "x" } }, ...node("cred_wf") }),
      ]);
    const t = fold(all);
    expect(flushed).toContain(t);
    expect(t).toMatchObject({
      type: "turn.done",
      finishReason: "paused",
      outcome: { type: "paused", asks: [{ askId: "auth_k2", kind: "auth", metadata: { requestCallId: "k2" } }] },
    });
    expect(Reflect.get(Object(Reflect.get(Object(t), "outcome")), "asks")[0]).not.toHaveProperty("toolCallId"); // the request names no call
  });

  it("the nodeInfo gate is per EVENT, not a latch: a later plain final response still closes success", () => {
    const t = fold(
      pushAndFlush([
        ev({ author: "tool_node", content: { role: "model", parts: [{ text: "node says" }] }, turnComplete: true, ...node("wf.tool_node") }),
        ev({ author: "agent", content: { role: "model", parts: [{ text: "Final." }] }, turnComplete: true, finishReason: "STOP" }),
      ]).all,
    );
    expect(t).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "stop" });
  });

  it("an in-band error on a nodeInfo event closes no turn from its push(), which emits its error event; flush() closes the turn turn.error with its code", () => {
    const { pushed, flushed, all } = pushAndFlush([ev({ author: "spike", errorCode: "500", errorMessage: "boom", ...node("wf.spike") })]);
    expect(pushed.filter((e) => e.type === "error")).toEqual([expect.objectContaining({ code: "500", message: REQUEST_FAILED })]);
    expect(pushed.some((e) => e.type === "turn.error")).toBe(false);
    expect(flushed.some((e) => e.type === "error")).toBe(false);
    expect(fold(all)).toMatchObject({ type: "turn.error", code: "500" });
  });

  const branchFinal = (author: string, text: string): AdkEvent =>
    ev({ author, branch: `fanout.${author}`, content: { role: "model", parts: [{ text }] }, finishReason: "STOP", usageMetadata: usage });
  const texts = (out: AgEvent[]) => out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : []));

  it("a ParallelAgent branch's final answer never closes the turn without host completion: both branches' answers land in the turn, and flush() closes it turn.abort stream-truncated with the turn's usage", () => {
    const { pushed, all } = pushAndFlush([branchFinal("beta", "Beta answered."), branchFinal("alpha", "Alpha answered.")]);
    expect(pushed.some((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort")).toBe(false);
    expect(fold(all)).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
    expect(texts(all)).toEqual(["Beta answered.", "Alpha answered."]);
    expect(all.find((e) => e.type === "message.end")).toMatchObject({ usage: { inputTokens: 20, outputTokens: 6 } });
  });

  it("with host completion the same two branch finals close turn.done success on the host-completion event, and a final answer with no branch still closes on arrival without it", () => {
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [
      ...n.push(toJsonValue(branchFinal("beta", "Beta answered."))),
      ...n.push(toJsonValue(branchFinal("alpha", "Alpha answered."))),
      ...n.push({ type: "__host_complete__" }),
      ...n.flush(),
    ];
    expect(fold(out)).toMatchObject({ type: "turn.done", outcome: { type: "success" }, usage: { inputTokens: 20 } });
    expect(texts(out)).toEqual(["Beta answered.", "Alpha answered."]);
    const plain = ev({ author: "agent", content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" });
    const { pushed } = pushAndFlush([plain]);
    expect(pushed.filter((e) => e.type === "turn.done")).toEqual([expect.objectContaining({ outcome: { type: "success" } })]);
  });

  it("a ParallelAgent with a single branch closes turn.abort stream-truncated at flush() without host completion, where it closed success on arrival before: its final cannot be told from one whose sibling branches still run; with host completion it closes success", () => {
    const solo = branchFinal("solo", "Only branch.");
    expect(fold(pushAndFlush([solo]).all)).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [...n.push(toJsonValue(solo)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
    expect(fold(out)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });

  it("a SequentialAgent whose first step is a ParallelAgent: the branch finals leave the turn open, and the next sub-agent's final answer, which carries no branch, closes it success from its own push() without host completion", () => {
    const summary = ev({ author: "summarizer", content: { role: "model", parts: [{ text: "Both answered." }] }, finishReason: "STOP", usageMetadata: usage });
    const n = createAdkNormalizer({ invokeId: "adk" });
    const beforeSummary = [...n.push(toJsonValue(branchFinal("beta", "Beta answered."))), ...n.push(toJsonValue(branchFinal("alpha", "Alpha answered.")))];
    const onSummary = n.push(toJsonValue(summary));
    const all = [...beforeSummary, ...onSummary, ...n.flush()];
    expect(onSummary.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" }, usage: { inputTokens: 30 } });
    expect(fold(all)).toBe(onSummary.at(-1));
    expect(texts(all)).toEqual(["Beta answered.", "Alpha answered.", "Both answered."]);
  });

  it("a plugin's replacement for a branch's final answer keeps that branch (the runner copies it when the plugin sets none), so it leaves the turn open as the final it replaced", () => {
    const replaced = { ...branchFinal("beta", "Beta answered."), content: { role: "model", parts: [{ text: "Beta answered (edited by a plugin)." }] } };
    const { pushed, all } = pushAndFlush([replaced]);
    expect(pushed.some((e) => e.type === "turn.done")).toBe(false);
    expect(fold(all)).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
    expect(texts(all)).toEqual(["Beta answered (edited by a plugin)."]);
  });

  it("an adk_request_input call re-sent as the partial:false aggregate yields ONE ask", () => {
    const call = { functionCall: { name: "adk_request_input", args: { message: "City?" }, id: "adk-in" } };
    const out = pushAndFlush([
      ev({ author: "agent", content: { role: "model", parts: [call] }, partial: true }),
      ev({ author: "agent", content: { role: "model", parts: [call] }, turnComplete: true, longRunningToolIds: ["adk-in"] }),
      ev({ author: "agent", actions: { ...emptyActions, skipSummarization: true } }),
    ]).all;
    expect(out.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
    fold(out);
  });

  it("negative control: a plain run with no pause and no nodeInfo closes exactly as before (success, mapped finishReason)", () => {
    const t = fold(
      pushAndFlush([
        ev({ author: "agent", content: { role: "model", parts: [{ text: "Hi." }] }, turnComplete: true, finishReason: "STOP", usageMetadata: usage }),
      ]).all,
    );
    expect(t).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "stop" });
    expect(Object.keys(t)).toContain("usage");
  });
});

describe("createAdkNormalizer({ hostCompletion: true }) — the host-completion sentinel (SPEC §8.0 host obligation 4, draft.4; R&D item 6 step 2)", () => {
  const INV = "e-hc-1";
  const SENTINEL: JsonValue = { type: "__host_complete__" };
  const empty = { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} };
  const ev = (e: Partial<AdkEvent>): AdkEvent => ({ invocationId: INV, actions: { ...empty }, ...e });
  const usage = { promptTokenCount: 10, candidatesTokenCount: 3, totalTokenCount: 13 };
  const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);

  function drive(events: AdkEvent[], opts: { hostCompletion?: boolean; sentinel?: boolean }) {
    const n = createAdkNormalizer({ invokeId: "adk", ...(opts.hostCompletion === true ? { hostCompletion: true } : {}) });
    const pushed = events.flatMap((e) => n.push(toJsonValue(e)));
    const onSentinel = opts.sentinel === true ? n.push(SENTINEL) : [];
    const flushed = n.flush();
    const all = [...pushed, ...onSentinel, ...flushed];
    const r = new Reducer();
    for (const e of all) r.push(e);
    expect(r.needsResync).toBe(false);
    const terms = all.filter((e) => TERMINAL.has(e.type));
    expect(terms).toHaveLength(1);
    expect(all.indexOf(terms[0]!)).toBe(all.length - 1);
    return { pushed, onSentinel, flushed, all, term: terms[0]! };
  }

  const plain = (finishReason = "STOP"): AdkEvent[] => [
    ev({ author: "agent", content: { role: "model", parts: [{ text: "Hi." }] }, turnComplete: true, finishReason, usageMetadata: usage }),
  ];
  const workflow = (terminalLlm: boolean): AdkEvent[] => [
    ev({ author: "classify", output: "q", route: "tool", nodeInfo: { path: "wf.classify", outputFor: ["wf.classify"] } }),
    ev({
      author: "spike",
      content: { role: "model", parts: [{ text: "Done." }] },
      turnComplete: true,
      finishReason: "STOP",
      usageMetadata: usage,
      output: "Done.",
      nodeInfo: { path: "wf.spike", outputFor: ["wf.spike"], messageAsOutput: true },
    }),
    ...(terminalLlm
      ? []
      : [ev({ author: "finalize", content: { role: "model", parts: [{ text: "{}" }] }, output: {}, nodeInfo: { path: "wf.finalize", outputFor: ["wf.finalize"] } })]),
  ];

  it("a plain agent: sentinel-fed output is byte-identical to the option-off stream (the stashed close lands at the same seq)", () => {
    const off = drive(plain(), {});
    const on = drive(plain(), { hostCompletion: true, sentinel: true });
    expect(JSON.stringify(on.all)).toBe(JSON.stringify(off.all));
    expect(on.onSentinel).toContain(on.term);
    expect(on.term).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "stop" });
  });

  it("a lossy finish (metadata + finishReasonRaw) is stashed and emitted unchanged on the sentinel", () => {
    const off = drive(plain("TOO_MANY_TOOL_CALLS"), {});
    const on = drive(plain("TOO_MANY_TOOL_CALLS"), { hostCompletion: true, sentinel: true });
    expect(JSON.stringify(on.all)).toBe(JSON.stringify(off.all));
    expect(on.term).toMatchObject({ finishReason: "other", finishReasonRaw: "TOO_MANY_TOOL_CALLS" });
  });

  it("option on but no sentinel (the host did not feed it): the turn flushes turn.abort, never success", () => {
    const { term, flushed } = drive(plain(), { hostCompletion: true });
    expect(flushed).toContain(term);
    expect(term).toMatchObject({ type: "turn.abort" });
  });

  it("a completed Workflow closes success from push() on the sentinel, with the accumulated usage", () => {
    for (const terminalLlm of [false, true]) {
      const { term, onSentinel } = drive(workflow(terminalLlm), { hostCompletion: true, sentinel: true });
      expect(onSentinel).toContain(term);
      expect(term).toMatchObject({
        type: "turn.done",
        outcome: { type: "success" },
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      });
    }
  });

  it("a pending ask closes paused on the sentinel at the latest (no pause-ending event arrived)", () => {
    const { term, onSentinel } = drive(
      [
        ev({
          author: "agent",
          content: { role: "model", parts: [{ functionCall: { name: "adk_request_input", args: { message: "City?" }, id: "adk-in" } }] },
          turnComplete: true,
          longRunningToolIds: ["adk-in"],
        }),
      ],
      { hostCompletion: true, sentinel: true },
    );
    expect(onSentinel).toContain(term);
    expect(term).toMatchObject({ type: "turn.done", outcome: { type: "paused" }, finishReason: "paused" });
  });

  it("an unanswered NON-HITL long-running call is left to the caller on the sentinel: paused, with the call in openCalls (item 49)", () => {
    const { term, flushed, onSentinel } = drive(
      [
        ev({
          author: "agent",
          content: { role: "model", parts: [{ functionCall: { name: "start_job", args: {}, id: "job-1" } }] },
          turnComplete: true,
          longRunningToolIds: ["job-1"],
        }),
        ev({ author: "agent", content: { role: "model", parts: [{ text: "Started." }] }, turnComplete: true, finishReason: "STOP" }),
      ],
      { hostCompletion: true, sentinel: true },
    );
    expect(onSentinel).toContain(term);
    expect(flushed).toEqual([]);
    expect(term).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [], openCalls: [{ toolCallId: "job-1" }] }, finishReason: "paused" });
  });

  it("the plain-plane parks are fixed on the opt-in path: SequentialAgent roots and after-agent callback content", () => {
    const sequential = [
      ev({ author: "first", content: { role: "model", parts: [{ text: "one" }] }, turnComplete: true, finishReason: "STOP" }),
      ev({ author: "second", content: { role: "model", parts: [{ text: "two" }] }, turnComplete: true, finishReason: "STOP" }),
    ];
    const afterCallback = [
      ev({ author: "agent", content: { role: "model", parts: [{ text: "answer" }] }, turnComplete: true, finishReason: "STOP" }),
      ev({ author: "agent", content: { role: "model", parts: [{ text: "callback note" }] } }),
    ];
    for (const events of [sequential, afterCallback]) {
      const { term, onSentinel } = drive(events, { hostCompletion: true, sentinel: true });
      expect(onSentinel).toContain(term);
      expect(term).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    }
  });

  it("option OFF: a stray sentinel is ignored (a host↔facet contract input, not a framework native) and changes nothing", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const pushed = plain().flatMap((e) => n.push(toJsonValue(e)));
    expect(n.push(SENTINEL)).toEqual([]);
    const withSentinel = [...pushed, ...n.flush()];
    expect(JSON.stringify(withSentinel)).toBe(JSON.stringify(drive(plain(), {}).all));
  });
});

describe("createAdkNormalizer — groundingMetadata.searchEntryPoint → display.required", () => {
  it("emits display.required for searchEntryPoint.renderedContent", () => {
    const out = run([
      event([], {
        groundingMetadata: {
          searchEntryPoint: { renderedContent: "<b>Search results</b>" },
        },
      }),
    ]);
    const disp = out.find((e) => e.type === "display.required");
    expect(disp).toMatchObject({
      type: "display.required",
      provider: "google",
      html: "<b>Search results</b>",
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — actions.escalate:true → handoff escalate", () => {
  it("emits handoff with kind:escalate when actions.escalate is true", () => {
    const out = run([event([], { actions: { escalate: true } })]);
    const handoff = out.find((e) => e.type === "handoff");
    expect(handoff).toMatchObject({ type: "handoff", kind: "escalate" });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — unmapped actions → content.block provider-raw", () => {
  /** The raw of every provider-raw content block the stream emits. */
  const providerRaws = (out: AgEvent[]): unknown[] =>
    out.flatMap((e) => {
      if (e.type !== "content.block") return [];
      const block: unknown = e.block;
      if (typeof block !== "object" || block === null || Array.isArray(block)) return [];
      return "type" in block && block.type === "provider-raw" && "raw" in block ? [block.raw] : [];
    });
  // ADK's createEventActions() default, which every native event carries.
  const adkDefaultActions = { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} };

  it("an empty artifactDelta (ADK's default on every event) emits no provider-raw block", () => {
    const out = run([event([{ text: "Hi" }], { actions: adkDefaultActions, partial: false, finishReason: "STOP" })]);
    expect(providerRaws(out)).toEqual([]);
  });

  it("a non-empty artifactDelta is carried as before", () => {
    const out = run([event([], { actions: { ...adkDefaultActions, artifactDelta: { a: 1 } } })]);
    expect(providerRaws(out)).toEqual([{ artifactDelta: { a: 1 } }]);
  });

  it("a non-object artifactDelta (a stored or hand-built native) is carried with carryOriginal, and a null one is absent, with no error event", () => {
    for (const value of [null, "v1"] as const) {
      const n = createAdkNormalizer({ invokeId: "adk", carryOriginal: true });
      const out = [...n.push({ invocationId: "inv_fixture_1", content: { role: "model", parts: [] }, actions: { artifactDelta: value } }), ...n.flush()];
      expect(out.some((e) => e.type === "error"), String(value)).toBe(false);
      expect(providerRaws(out), String(value)).toEqual(value === null ? [] : [{ artifactDelta: value }]);
    }
  });

  it("an empty artifactDelta beside another unmapped action: the block carries the other action only", () => {
    const widgets = [{ id: "chart", provider: "mcp", payload: { code: "<svg/>" } }];
    const out = run([event([], { actions: { ...adkDefaultActions, renderUiWidgets: widgets } })]);
    expect(providerRaws(out)).toEqual([{ renderUiWidgets: widgets }]);
  });

  it("carries artifactDelta in a provider-raw content.block (lossless opaque passthrough)", () => {
    const out = run([
      event([], { actions: { artifactDelta: { doc1: 1 } } }),
    ]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        typeof (e as { block: { raw?: unknown } }).block === "object" &&
        "artifactDelta" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("does NOT emit provider-raw when no unmapped action fields are present", () => {
    const out = run([event([], { actions: { transferToAgent: "billing" } })]);
    const blocks = out.filter(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw",
    );
    expect(blocks).toHaveLength(0);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — event-level unmapped fields → content.block provider-raw", () => {
  it("carries citationMetadata in a provider-raw content.block", () => {
    const out = run([
      event([], {
        citationMetadata: {
          citations: [{ uri: "https://example.com", title: "Example", startIndex: 0, endIndex: 5 }],
        },
      }),
    ]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "citationMetadata" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries customMetadata in a provider-raw content.block", () => {
    const out = run([event([], { customMetadata: { traceId: "t1", score: 0.9 } })]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "customMetadata" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries both citationMetadata and customMetadata in a single provider-raw block when both present", () => {
    const out = run([
      event([], {
        citationMetadata: { citations: [{ uri: "https://x", title: "X", startIndex: 0, endIndex: 3 }] },
        customMetadata: { version: 2 },
      }),
    ]);
    // One combined provider-raw block for both event-level unmapped fields.
    const raws = out.filter(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw",
    );
    expect(raws.length).toBeGreaterThanOrEqual(1);
    const combined = raws.find(
      (e) =>
        "citationMetadata" in ((e as { block: { raw: object } }).block.raw as object) &&
        "customMetadata" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(combined).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  // fixture-drift ratchet (google-adk-ratchet task): candidateIndex/branch
  // were real upstream Event/LlmResponse fields the hand-typed AdkEvent
  // contract either lacked (candidateIndex — @iqai/adk-era surface, absent
  // from the official @google/adk 1.3.0; the carry stays as harmless
  // tolerance for older wire) or declared but NEVER READ (branch) —
  // genuinely vanishing findings, folded into this SAME event-level
  // unmapped-fields carry. Both are genuinely OPTIONAL wire payloads
  // (multi-candidate / multi-agent-branch scenarios only). modelVersion
  // joined on the official-SDK retarget (2026-07-13): a genuinely-optional
  // @google/adk 1.3.0 LlmResponse field, same carry precedent.
  it("carries candidateIndex in a provider-raw content.block", () => {
    const out = run([event([], { candidateIndex: 1 })]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "candidateIndex" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries branch in a provider-raw content.block", () => {
    const out = run([event([], { branch: "agent_1.agent_2" })]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "branch" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("names the model on the message that its event opens, not in a provider-raw content.block", () => {
    const out = run([event([], { modelVersion: "gemini-3.5-flash-001" })]);
    expect(out.flatMap((e) => (e.type === "message.start" ? [e.model] : []))).toEqual(["gemini-3.5-flash-001"]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "modelVersion" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeUndefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries interactionId in a provider-raw content.block (@google/adk 1.4.0 LlmResponse field)", () => {
    const out = run([event([], { interactionId: "int_abc123" })]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "interactionId" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  // `author`/`timestamp` are ALSO real, currently-unread AdkEvent fields, but
  // are DELIBERATELY excluded from the generic carry (unlike branch/
  // modelVersion above): on the official @google/adk 1.3.0 Event interface
  // `timestamp` is REQUIRED and `author?` optional-in-type but set by the
  // runner on every appended event in practice
  // (present on EVERY event, not an occasional payload) — auto-carrying them
  // here would emit a provider-raw content.block on every single native
  // event, which empirically broke packages/e2e's captured golden fixtures
  // and cross-framework convergence assertions (out of this ratchet's
  // facet+manifests+script+SPEC-§8 boundary to regenerate). Disposed
  // honestly as `silently-dropped` in sdk-surface.json instead of landed —
  // this test documents that boundary explicitly rather than leaving it an
  // untested assumption.
  it("does NOT carry author/timestamp (ubiquitous-on-the-real-wire fields; author is read only by the aggregate window, timestamp never)", () => {
    const out = run([event([], { author: "billing_agent", timestamp: "2026-07-03T00:00:00Z" })]);
    const blocks = out.filter(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw",
    );
    expect(blocks).toHaveLength(0);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — unmapped Part fields → content.block provider-raw", () => {
  // fixture-drift ratchet (google-adk-ratchet task): mediaResolution/videoMetadata/
  // toolCall/toolResponse/partMetadata are real @google/genai `Part` fields with
  // NO route anywhere in driveAdkPart's if-chain — a genuinely-vanishing finding
  // (Tenet-6), fixed via the SAME provider-raw content.block carry pattern
  // already used for unmapped actions/event fields. SPEC §8 item 23.
  it("carries videoMetadata ALONGSIDE the already-handled inlineData block on the SAME part", () => {
    // genai's own doc: videoMetadata "should only be specified while the video
    // data is presented in inline_data or file_data" — i.e. it is a SIBLING of
    // an already-matched primary kind, not a standalone part. The if-chain
    // returns as soon as it matches `inlineData`, so this proves the carry
    // fires BEFORE that early return, not only when nothing else matches.
    const out = run([
      event([
        {
          inlineData: { mimeType: "video/mp4", data: "AAAA" },
          videoMetadata: { startOffset: "1.0s", endOffset: "3.0s" },
        },
      ]),
    ]);
    const fileBlock = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "file",
    );
    expect(fileBlock).toBeDefined();
    const rawBlock = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "videoMetadata" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(rawBlock).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries a standalone toolCall/toolResponse/mediaResolution/partMetadata part", () => {
    const out = run([
      event([
        {
          toolCall: { name: "google_search" },
          toolResponse: { result: "ok" },
          mediaResolution: { level: "MEDIA_RESOLUTION_LOW" },
          partMetadata: { source: "upload.txt" },
        },
      ]),
    ]);
    const raw = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "toolCall" in ((e as { block: { raw: object } }).block.raw as object) &&
        "toolResponse" in ((e as { block: { raw: object } }).block.raw as object) &&
        "mediaResolution" in ((e as { block: { raw: object } }).block.raw as object) &&
        "partMetadata" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(raw).toBeDefined();
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("does NOT emit provider-raw for a plain text part with none of these fields", () => {
    const out = run([event([{ text: "hello" }], { partial: false, turnComplete: true })]);
    const blocks = out.filter(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw",
    );
    expect(blocks).toHaveLength(0);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — per-turn usage summation (echo-gemini35 live-capture finding, 2026-07-13)", () => {
  // ADK usageMetadata is PER-LLM-CALL and one turn spans every round of the
  // invocation — turn.done usage must SUM the rounds, not report only the
  // closing event's call (which silently dropped the tool round's tokens and
  // the whole thoughtsTokenCount on the real gemini-3.5-flash wire).
  it("sums usageMetadata across the invocation's rounds (tool round + final round)", () => {
    const out = run([
      // Round 1: functionCall (never closes the turn) — with thinking tokens.
      event([{ functionCall: { id: "fc_1", name: "echo", args: { message: "hi" } } }], {
        finishReason: "STOP",
        usageMetadata: { promptTokenCount: 109, candidatesTokenCount: 22, totalTokenCount: 256, thoughtsTokenCount: 125 },
      }),
      // Tool result (no usage).
      event([{ functionResponse: { id: "fc_1", name: "echo", response: { output: "hi" } } }]),
      // Round 2: final text — closes the turn.
      event([{ text: "Echoed: hi" }], {
        finishReason: "STOP",
        usageMetadata: { promptTokenCount: 285, candidatesTokenCount: 9, totalTokenCount: 294 },
      }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as { usage?: Record<string, unknown> };
    // draft.3 §4: outputTokens INCLUDES reasoning — round 1's 22 candidates +
    // 125 thoughts and round 2's 9 candidates fold to 156; the provider total
    // identity now holds: 394 + 156 == 550.
    expect(done?.usage).toMatchObject({
      cumulative: false,
      inputTokens: 394,
      outputTokens: 156,
      totalTokens: 550,
      reasoningTokens: 125,
    });
    expect((done?.usage?.["inputTokens"] as number) + (done?.usage?.["outputTokens"] as number)).toBe(550);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  // ─── draft.3 §4 / §8.0 item 24: reasoning-inclusive outputTokens ──────────
  it("thoughts-free usageMetadata normalizes byte-identically to draft.2 (negative control: no reasoningTokens key, outputTokens = candidates)", () => {
    const out = run([
      event([{ text: "plain" }], {
        finishReason: "STOP",
        usageMetadata: { promptTokenCount: 181, candidatesTokenCount: 19, totalTokenCount: 200 },
      }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as { usage?: Record<string, unknown> };
    expect(done?.usage).toEqual({ cumulative: false, inputTokens: 181, outputTokens: 19, totalTokens: 200 });
    expect("reasoningTokens" in (done?.usage ?? {})).toBe(false);
  });

  it("an already-inclusive endpoint (prompt + candidates == total with thoughts present) is NOT double-added — the identity guard", () => {
    const out = run([
      event([{ text: "x" }], {
        finishReason: "STOP",
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 30, totalTokenCount: 150 },
      }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as { usage?: Record<string, unknown> };
    expect(done?.usage).toMatchObject({ inputTokens: 100, outputTokens: 50, reasoningTokens: 30, totalTokens: 150 });
  });

  it("the spec's literal §10 item 21 example folds as written: {109, 22, 125, 256} → outputTokens 147", () => {
    const out = run([
      event([{ text: "x" }], {
        finishReason: "STOP",
        usageMetadata: { promptTokenCount: 109, candidatesTokenCount: 22, thoughtsTokenCount: 125, totalTokenCount: 256 },
      }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as { usage?: Record<string, unknown> };
    expect(done?.usage).toEqual({ cumulative: false, inputTokens: 109, outputTokens: 147, reasoningTokens: 125, totalTokens: 256 });
  });

  it("contradictory data (thoughts present, candidates absent, total balancing on prompt alone) still folds — the guard needs a candidates count to mean anything", () => {
    const out = run([
      event([{ text: "x" }], { finishReason: "STOP", usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 7, totalTokenCount: 10 } }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as { usage?: Record<string, unknown> };
    expect(done?.usage).toMatchObject({ inputTokens: 10, outputTokens: 7, reasoningTokens: 7, totalTokens: 10 });
  });

  it("thoughts without a candidates count (never observed live) still fold: outputTokens = thoughts", () => {
    const out = run([
      event([{ text: "x" }], { finishReason: "STOP", usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 7 } }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as { usage?: Record<string, unknown> };
    expect(done?.usage).toMatchObject({ inputTokens: 10, outputTokens: 7, reasoningTokens: 7 });
    expect("totalTokens" in (done?.usage ?? {})).toBe(false);
  });

  it("counts each round ONCE despite the partial:true stream + partial:false aggregate re-send carrying the same usage (§8.3)", () => {
    const usage1 = { promptTokenCount: 82, candidatesTokenCount: 15, totalTokenCount: 97 };
    const usage2 = { promptTokenCount: 99, candidatesTokenCount: 4, totalTokenCount: 103 };
    const out = run([
      event([{ functionCall: { id: "fc_1", name: "echo", args: { message: "hi" } } }], { partial: true, finishReason: "STOP", usageMetadata: usage1 }),
      event([{ functionCall: { id: "fc_1", name: "echo", args: { message: "hi" } } }], { partial: false, finishReason: "STOP", usageMetadata: usage1 }),
      event([{ functionResponse: { id: "fc_1", name: "echo", response: { output: "hi" } } }]),
      event([{ text: "Echoed: hi" }], { partial: true, finishReason: "STOP", usageMetadata: usage2 }),
      event([{ text: "Echoed: hi" }], { partial: false, finishReason: "STOP", usageMetadata: usage2 }),
    ]);
    const done = out.find((e) => e.type === "turn.done") as { usage?: Record<string, unknown> };
    // 97-round + 103-round each counted exactly once: 82+99 / 15+4 / 97+103.
    expect(done?.usage).toMatchObject({ inputTokens: 181, outputTokens: 19, totalTokens: 200 });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

// ─── adk 1.5.0 + genai 2.15.0 peer-bump carries (2026-08-04) ─────────────────

describe("createAdkNormalizer — genai 2.15.0 Part.audioTranscription → provider-raw carry", () => {
  // The FIRST new genai `Part` field since the partKind ratchet was seeded at
  // 14 members: "Output only. The transcription of the audio part." — a
  // Transcription {text, finished, languageCode, speakerLabel, words[]} riding
  // ALONGSIDE the audio inlineData part it transcribes (the same sibling
  // situation as videoMetadata), so it joins the SAME unconditional
  // unmapped-part-fields carry checked BEFORE the if-chain's early returns.
  // Carried WHOLE, never split: first-class text treatment (the event-level
  // outputTranscription _meta stamp precedent) would orphan speakerLabel/words.
  const transcription = {
    text: "hello there",
    finished: true,
    languageCode: "en-US",
    speakerLabel: "spk_1",
    words: [
      { word: "hello", startOffset: "0s", endOffset: "0.4s" },
      { word: "there", startOffset: "0.4s", endOffset: "0.8s" },
    ],
  };
  const audioPartEvent = (withTranscription: boolean) =>
    event(
      [
        {
          inlineData: { mimeType: "audio/pcm", data: "AAAA" },
          ...(withTranscription ? { audioTranscription: transcription } : {}),
        },
      ],
      { partial: false, turnComplete: true, finishReason: "STOP" }
    );

  it("carries the WHOLE Transcription (speakerLabel + words included) ALONGSIDE the already-handled audio inlineData block on the SAME part", () => {
    const out = run([audioPartEvent(true)]);
    const audioBlock = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "audio",
    );
    expect(audioBlock).toBeDefined();
    const rawBlock = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "audioTranscription" in ((e as { block: { raw: object } }).block.raw as object),
    );
    expect(rawBlock).toBeDefined();
    // Lossless: the carry preserves the full 2.15.0 Transcription shape,
    // including the new speakerLabel + WordInfo duration-string offsets.
    expect(
      ((rawBlock as { block: { raw: Record<string, unknown> } }).block.raw)["audioTranscription"],
    ).toEqual(transcription);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("the audioTranscription stream folds cleanly through the Reducer (INV-MSG fold gate: no parks)", () => {
    const evs = run([audioPartEvent(true)]);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("a 2.12.0-shaped audio part (no audioTranscription) stays byte-identical — NO provider-raw, no new key anywhere (negative control)", () => {
    const out = run([audioPartEvent(false)]);
    const raws = out.filter(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw",
    );
    expect(raws).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain("audioTranscription");
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — adk 1.5.0 CompactedEvent projection → provider-raw carry", () => {
  // CompactedEvent (isCompacted/startTime/endTime/compactedContent + the NEW
  // 1.5.0 isScratchpad, the anchored compactor's persistent scratchpad) is a
  // session-history-plane Event SUBTYPE: compactors rewrite session.events IN
  // PLACE and never yield one on the runner.runAsync boundary — this carry is
  // session-REPLAY ingestion tolerance (the candidateIndex off-inventory
  // precedent), so it can never fire on live-captured wire.
  const compacted = (extra: Partial<AdkEvent> = {}) =>
    event([{ text: "User asked about X; agent answered Y." }], {
      isCompacted: true,
      startTime: 1754265600,
      endTime: 1754269200,
      compactedContent: "User asked about X; agent answered Y.",
      author: "system",
      partial: false,
      turnComplete: true,
      finishReason: "STOP",
      ...extra,
    });
  const findCompactedRaw = (out: AgEvent[]) =>
    out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "provider-raw" &&
        "isCompacted" in ((e as { block: { raw: object } }).block.raw as object),
    ) as { block: { raw: Record<string, unknown> } } | undefined;

  it("carries the full projection with isScratchpad:true — and the ubiquitous author field still does NOT leak into the carry", () => {
    const out = run([compacted({ isScratchpad: true })]);
    const raw = findCompactedRaw(out);
    expect(raw).toBeDefined();
    expect(raw?.block.raw).toEqual({
      isCompacted: true,
      startTime: 1754265600,
      endTime: 1754269200,
      isScratchpad: true,
    });
    // author:"system" is set on every compactor-produced event — the
    // silently-dropped disposition must hold for the subtype too.
    expect("author" in (raw?.block.raw ?? {})).toBe(false);
    // The summary itself is a block of its own kind (context-compaction.test.ts), and no text of the agent.
    expect(out.some((e) => e.type === "text.delta")).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries an explicit isScratchpad:false losslessly (present-check, not truthiness)", () => {
    const out = run([compacted({ isScratchpad: false })]);
    const raw = findCompactedRaw(out);
    expect(raw?.block.raw["isScratchpad"]).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("a 1.4.0-shaped CompactedEvent (no isScratchpad) carries the package WITHOUT an isScratchpad key (negative control)", () => {
    const out = run([compacted()]);
    const raw = findCompactedRaw(out);
    expect(raw).toBeDefined();
    expect("isScratchpad" in (raw?.block.raw ?? {})).toBe(false);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("a scratchpad-compacted turn plus a normal turn fold cleanly through the Reducer (no parks, no re-opened sealed ids)", () => {
    const evs = run([
      compacted({ isScratchpad: true }),
      event([{ text: "fresh turn" }], {
        invocationId: "inv_fixture_2",
        partial: false,
        turnComplete: true,
        finishReason: "STOP",
      }),
    ]);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("a 1.4.0-shaped plain event stream never mentions the compacted keys (byte-identical negative control)", () => {
    const out = run([
      event([{ text: "plain" }], { partial: false, turnComplete: true, finishReason: "STOP" }),
    ]);
    expect(JSON.stringify(out)).not.toContain("isScratchpad");
    expect(JSON.stringify(out)).not.toContain("compactedContent");
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

// ─── adk 2.0.0 + genai 2.20.0 peer-bump carries (2026-09-02) ─────────────────

/** The provider-raw content.block whose raw bag carries `key`, if any. */
function findProviderRawWith(out: AgEvent[], key: string) {
  return out.find(
    (e) =>
      e.type === "content.block" &&
      typeof (e as { block?: unknown }).block === "object" &&
      (e as { block: { type?: string } }).block !== null &&
      (e as { block: { type: string } }).block.type === "provider-raw" &&
      key in ((e as { block: { raw: object } }).block.raw as object),
  ) as { block: { raw: Record<string, unknown> } } | undefined;
}

/** Every provider-raw content.block in the stream (negative controls assert none). */
function providerRawBlocks(out: AgEvent[]): AgEvent[] {
  return out.filter(
    (e) =>
      e.type === "content.block" &&
      typeof (e as { block?: unknown }).block === "object" &&
      (e as { block: { type?: string } }).block !== null &&
      (e as { block: { type: string } }).block.type === "provider-raw",
  );
}

describe("createAdkNormalizer — adk 2.0.0 workflow-plane Event fields → provider-raw carry", () => {
  // output/route/nodeInfo/isolationScope are the four new optional `Event`
  // own-fields in 2.0.0's event.d.ts. They are stamped ONLY by the new
  // workflow plane (dist/esm/workflow/node_runner.js sets output/route on node
  // results; run_llm_agent_as_node.js stamps nodeInfo.messageAsOutput +
  // isolationScope) and round-tripped by vertex_ai_session_service.js — a
  // plain LlmAgent runner.runAsync stream never carries them, so this carry
  // is workflow-plane/session-replay ingestion tolerance (the CompactedEvent/
  // isScratchpad + interactionId precedents) and cannot fire on the standing
  // gemini37 trio. The fixtures below mirror the upstream d.ts shapes exactly:
  // Route = RouteKey | RouteKey[] (RouteKey = string|number|boolean), NodeInfo
  // = {path?, outputFor?: string[], messageAsOutput?}, output: unknown.
  const workflowFields = {
    output: { verdict: "approved", score: 0.92 },
    route: ["approve", "notify"],
    nodeInfo: { path: "wf.review.0", outputFor: ["wf.review.0", "wf.review"], messageAsOutput: true },
    isolationScope: "wf.review.0@run_7",
  };
  const workflowEvent = (extra: Partial<AdkEvent> = {}) =>
    event([{ text: "Approved." }], {
      partial: false,
      turnComplete: true,
      finishReason: "STOP",
      author: "reviewer",
      ...extra,
    });

  it("carries all four workflow fields in ONE event-level provider-raw block (nodeInfo as a whole object) — and the ubiquitous author field still does NOT leak", () => {
    const out = run([workflowEvent(workflowFields)]);
    const raw = findProviderRawWith(out, "nodeInfo");
    expect(raw).toBeDefined();
    expect(raw?.block.raw).toEqual(workflowFields);
    expect("author" in (raw?.block.raw ?? {})).toBe(false);
    // Exactly one provider-raw block: the quartet joins the existing
    // unmappedEvent ledger rather than fanning out per field.
    expect(providerRawBlocks(out)).toHaveLength(1);
    // The node's textual content itself still streams as ordinary text.
    expect(out.some((e) => e.type === "text.delta")).toBe(true);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries a scalar RouteKey route and a falsy one losslessly (present-check, not truthiness)", () => {
    const single = run([workflowEvent({ route: "approve" })]);
    expect(findProviderRawWith(single, "route")?.block.raw).toEqual({ route: "approve" });
    const falsy = run([workflowEvent({ route: false })]);
    expect(findProviderRawWith(falsy, "route")?.block.raw).toEqual({ route: false });
    const zero = run([workflowEvent({ route: 0 })]);
    expect(findProviderRawWith(zero, "route")?.block.raw).toEqual({ route: 0 });
    for (const ev of [...single, ...falsy, ...zero]) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries each field independently (a node event may stamp only isolationScope, or only output)", () => {
    const scoped = run([workflowEvent({ isolationScope: "wf.child.1@run_7" })]);
    expect(findProviderRawWith(scoped, "isolationScope")?.block.raw).toEqual({
      isolationScope: "wf.child.1@run_7",
    });
    const produced = run([workflowEvent({ output: "plain string output" })]);
    expect(findProviderRawWith(produced, "output")?.block.raw).toEqual({
      output: "plain string output",
    });
    for (const ev of [...scoped, ...produced]) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("joins the existing unmappedEvent ledger alongside interactionId/branch in the SAME block", () => {
    const out = run([
      workflowEvent({ ...workflowFields, interactionId: "int_wf_1", branch: "wf.review" }),
    ]);
    const raw = findProviderRawWith(out, "nodeInfo");
    expect(raw?.block.raw).toEqual({ interactionId: "int_wf_1", branch: "wf.review", ...workflowFields });
    expect(providerRawBlocks(out)).toHaveLength(1);
  });

  it("a workflow-node turn plus a plain turn fold cleanly through the Reducer (INV-MSG fold gate: no parks)", () => {
    const evs = run([
      workflowEvent(workflowFields),
      event([{ text: "fresh turn" }], {
        invocationId: "inv_fixture_2",
        partial: false,
        turnComplete: true,
        finishReason: "STOP",
      }),
    ]);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("a 1.6.0-shaped event (none of the four fields) stays byte-identical — NO provider-raw, no new key anywhere (negative control)", () => {
    const out = run([workflowEvent()]);
    expect(providerRawBlocks(out)).toHaveLength(0);
    const json = JSON.stringify(out);
    for (const key of ["output", "route", "nodeInfo", "isolationScope"]) {
      expect(json).not.toContain(`"${key}"`);
    }
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — adk 2.0.0 EventActions.agentState (object-valued) → unmappedActions carry", () => {
  // 2.0.0 promotes agentState/endOfAgent to FIRST-CLASS EventActions members
  // (event_actions.d.ts). Both were already on the hand-typed contract and
  // ledger-carried — but agentState was typed `string`, while the official
  // shape is `Record<string, unknown>` (node_runner.js writes `{ input }` /
  // a resumable-checkpoint snapshot). The contract is widened to JsonValue
  // and the value routed through JsonValue.parse at the boundary.
  const snapshot = {
    input: { query: "refund order 42" },
    checkpoint: { step: 3, pending: ["notify"], done: true },
  };
  const actionsEvent = (actions: NonNullable<AdkEvent["actions"]>) =>
    event([{ text: "done" }], { partial: false, turnComplete: true, finishReason: "STOP", actions });

  it("carries an OBJECT-valued agentState losslessly (nested objects + arrays intact), alongside endOfAgent", () => {
    const out = run([actionsEvent({ agentState: snapshot, endOfAgent: true })]);
    const raw = findProviderRawWith(out, "agentState");
    expect(raw).toBeDefined();
    expect(raw?.block.raw).toEqual({ agentState: snapshot, endOfAgent: true });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("still carries a legacy string-valued agentState (pre-2.0.0 hand-typed shape — older-wire tolerance)", () => {
    const out = run([actionsEvent({ agentState: "opaque-legacy-state" })]);
    expect(findProviderRawWith(out, "agentState")?.block.raw).toEqual({
      agentState: "opaque-legacy-state",
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("an object-valued agentState folds cleanly through the Reducer (no parks)", () => {
    const evs = run([actionsEvent({ agentState: snapshot, endOfAgent: true })]);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("a 1.6.0-shaped actions bag (stateDelta only, no agentState/endOfAgent) stays byte-identical — state.delta emitted, NO provider-raw (negative control)", () => {
    const out = run([actionsEvent({ stateDelta: { step: 1 } })]);
    expect(out.some((e) => e.type === "state.delta")).toBe(true);
    expect(providerRawBlocks(out)).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain("agentState");
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — adk 2.6.0 LlmResponse and EventActions members → provider-raw carries", () => {
  // @google/adk 2.6.0 adds four LlmResponse fields (llm_response.d.ts:
  // cacheCreationTokenCount, avgLogprobs, logprobsResult, cacheMetadata) and two
  // EventActions members (event_actions.d.ts: setModelResponse, compaction).
  // Each rides the existing provider-raw ledger of its plane; an event without
  // them emits exactly what it did before.
  const cacheMetadata = { cacheName: "projects/p/locations/l/cachedContents/c1", expireTime: 1797400000, fingerprint: "f0", invocationsUsed: 1, contentsCount: 3, createdAt: 1797390000 };
  const logprobsResult = { chosenCandidates: [{ token: "Hi", logProbability: -0.25 }], topCandidates: [{ candidates: [{ token: "Hi", logProbability: -0.25 }] }] };
  const final = (extra: Partial<AdkEvent> = {}) => event([{ text: "Hi" }], { partial: false, turnComplete: true, finishReason: "STOP", ...extra });
  const toJsonRecord = (e: AdkEvent): { [k: string]: JsonValue } => {
    const v = toJson(e);
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("not an object");
    return v;
  };

  it("carries the four LlmResponse members verbatim in one event-level provider-raw block", () => {
    const out = run([final({ cacheCreationTokenCount: 4096, cacheMetadata, avgLogprobs: -0.25, logprobsResult })]);
    expect(findProviderRawWith(out, "cacheMetadata")?.block.raw).toEqual({ cacheCreationTokenCount: 4096, cacheMetadata, avgLogprobs: -0.25, logprobsResult });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries setModelResponse in the actions provider-raw block, and of a compaction the times alone", () => {
    const compaction = { startTimestamp: 1797390000000, endTimestamp: 1797390500000, compactedContent: { role: "model", parts: [{ text: "Earlier: the user asked for a refund." }] } };
    const out = run([final({ actions: { setModelResponse: { answer: "x", items: [1, 2] } } })]);
    expect(findProviderRawWith(out, "setModelResponse")?.block.raw).toEqual({ setModelResponse: { answer: "x", items: [1, 2] } });
    expect(findProviderRawWith(run([event([], { actions: { compaction } })]), "compaction")?.block.raw).toEqual({ compaction: { startTimestamp: 1797390000000, endTimestamp: 1797390500000 } });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("carries a falsy value of each member: present is not the same as truthy", () => {
    const falsy = (member: string): JsonValue[] => (member === "cacheCreationTokenCount" || member === "avgLogprobs" ? [0] : [0, false, ""]);
    const carriedBy = (extra: { [k: string]: JsonValue }, member: string) => {
      const n = createAdkNormalizer({ invokeId: "adk", carryOriginal: true }); // a text is no record
      return findProviderRawWith([...n.push({ ...toJsonRecord(final()), ...extra }), ...n.flush()], member)?.block.raw;
    };
    for (const member of ["cacheCreationTokenCount", "cacheMetadata", "avgLogprobs", "logprobsResult"])
      for (const value of falsy(member)) expect(carriedBy({ [member]: value }, member), `${member} ${JSON.stringify(value)}`).toEqual({ [member]: value });
    for (const member of ["setModelResponse", "compaction"])
      for (const value of falsy(member)) expect(carriedBy({ actions: { [member]: value } }, member), `${member} ${JSON.stringify(value)}`).toEqual({ [member]: value });
  });

  it("a setModelResponse value holding a credential is reduced as every node-data carry is", () => {
    const credential = { authType: "oauth2", oauth2: { clientId: "client", accessToken: "SEED_access_token_value" } };
    const out = run([final({ actions: { setModelResponse: { answer: "x", credential } } })]);
    const raw = findProviderRawWith(out, "setModelResponse");
    expect(raw).toBeDefined();
    expect(JSON.stringify(out)).not.toContain("SEED_access_token_value");
    expect(raw?.block.raw["setModelResponse"]).toMatchObject({ answer: "x" });
  });

  it("the folded result of the carried members is valid and needs no resync", () => {
    const evs = run([final({ cacheCreationTokenCount: 4096, cacheMetadata, avgLogprobs: -0.25, logprobsResult, actions: { setModelResponse: { answer: "x" } } })]);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("an event without the 2.6.0 members emits no provider-raw block and names none of them (negative control)", () => {
    const out = run([final({ actions: { stateDelta: { step: 1 } } })]);
    expect(providerRawBlocks(out)).toHaveLength(0);
    for (const k of ["cacheCreationTokenCount", "cacheMetadata", "avgLogprobs", "logprobsResult", "setModelResponse", "compaction"]) expect(JSON.stringify(out)).not.toContain(k);
  });
});

describe("createAdkNormalizer — genai 2.20.0 Part.mediaProcessing → provider-raw carry", () => {
  // The ONE new genai `Part` field 2.17.1 -> 2.20.0: "How the model processes
  // this part's media for understanding." — the MediaProcessing enum
  // (MEDIA_PROCESSING_UNSPECIFIED | STATIC | AGENTIC), a request-side hint
  // riding ALONGSIDE the inlineData/fileData part it qualifies — the same
  // sibling situation as mediaResolution/videoMetadata, so it joins the SAME
  // unconditional unmapped-part-fields carry checked BEFORE the if-chain's
  // early returns (an else-fallback would never see it on a part whose
  // primary kind already matched).
  const mediaPartEvent = (extra: Partial<AdkPart> = {}) =>
    event([{ inlineData: { mimeType: "video/mp4", data: "AAAA" }, ...extra }], {
      partial: false,
      turnComplete: true,
      finishReason: "STOP",
    });

  it("carries mediaProcessing ALONGSIDE the already-handled inlineData block on the SAME part (videoMetadata precedent)", () => {
    const out = run([mediaPartEvent({ mediaProcessing: "AGENTIC" })]);
    const fileBlock = out.find(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type === "file",
    );
    expect(fileBlock).toBeDefined();
    expect(findProviderRawWith(out, "mediaProcessing")?.block.raw).toEqual({
      mediaProcessing: "AGENTIC",
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("rides in the SAME single provider-raw block as its videoMetadata sibling (one ledger, not two blocks)", () => {
    const out = run([
      mediaPartEvent({
        mediaProcessing: "STATIC",
        videoMetadata: { startOffset: "1.0s", endOffset: "3.0s", fps: 2 },
      }),
    ]);
    expect(findProviderRawWith(out, "mediaProcessing")?.block.raw).toEqual({
      videoMetadata: { startOffset: "1.0s", endOffset: "3.0s", fps: 2 },
      mediaProcessing: "STATIC",
    });
    expect(providerRawBlocks(out)).toHaveLength(1);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("also carries it beside a fileData part (the other media kind the hint qualifies)", () => {
    const out = run([
      event([
        {
          fileData: { mimeType: "video/mp4", fileUri: "gs://bucket/clip.mp4" },
          mediaProcessing: "MEDIA_PROCESSING_UNSPECIFIED",
        },
      ]),
    ]);
    expect(out.some((e) => e.type === "content.block" && (e as { block: { type: string } }).block.type === "resource-link")).toBe(true);
    expect(findProviderRawWith(out, "mediaProcessing")?.block.raw).toEqual({
      mediaProcessing: "MEDIA_PROCESSING_UNSPECIFIED",
    });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("a 2.17.1-shaped media part (no mediaProcessing) stays byte-identical — NO provider-raw, no new key anywhere (negative control)", () => {
    const out = run([mediaPartEvent()]);
    expect(providerRawBlocks(out)).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain("mediaProcessing");
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

// ─── adk 2.1.0 + genai 2.24.0 peer-bump carries (cohort 0.6.3, 2026-09-23) ───

/** Drop `seq` so two streams can be compared structurally across an inserted event. */
function withoutSeq(out: AgEvent[]): unknown[] {
  return out.map((e) => {
    const { seq: _seq, ...rest } = e as AgEvent & { seq?: number };
    return rest;
  });
}

/** Every non-provider-raw content.block's `block` (the typed arms). */
function typedBlocks(out: AgEvent[]): Array<Record<string, unknown>> {
  return out
    .filter(
      (e) =>
        e.type === "content.block" &&
        typeof (e as { block?: unknown }).block === "object" &&
        (e as { block: { type?: string } }).block !== null &&
        (e as { block: { type: string } }).block.type !== "provider-raw",
    )
    .map((e) => (e as { block: Record<string, unknown> }).block);
}

describe("createAdkNormalizer — genai 2.24.0 Part.speechMetadata → provider-raw carry", () => {
  // The ONE new genai `Part` field 2.22.0 -> 2.24.0 (Part 16 -> 17 members):
  // "Extra metadata associated with the part for speech synthesis, such as
  // speaker and style. Only valid when `Part.data` is set to `text`." —
  // SpeechMetadata {speaker?, style?}, a request-side TTS hint riding
  // ALONGSIDE a text part. The text arm returns early, so the carry MUST sit
  // in the unconditional unmapped-part-fields block (mediaProcessing
  // precedent), never an else-fallback.
  const speech = { speaker: "Joe", style: "excited, fast-paced" };
  const textPartEvent = (extra: Partial<AdkPart> = {}) =>
    event([{ text: "Hello there", ...extra }], {
      partial: false,
      turnComplete: true,
      finishReason: "STOP",
    });

  it("carries speechMetadata ALONGSIDE the already-handled text block on the SAME part (mirror)", () => {
    const out = run([textPartEvent({ speechMetadata: speech })]);
    // The text arm still maps (the carry never displaces the primary kind).
    expect(out.filter((e) => e.type === "text.delta").map((e) => (e as { delta: string }).delta)).toEqual([
      "Hello there",
    ]);
    // Lossless, verbatim wire key (camelCase on the genai JS wire).
    expect(findProviderRawWith(out, "speechMetadata")?.block.raw).toEqual({ speechMetadata: speech });
    expect(providerRawBlocks(out)).toHaveLength(1);
    // Ledger position: the unconditional block runs BEFORE the text arm.
    expect(out.findIndex((e) => e.type === "content.block")).toBeLessThan(
      out.findIndex((e) => e.type === "text.start"),
    );
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("is purely ADDITIVE: minus the one provider-raw event, the stream equals the field-absent stream", () => {
    const withField = withoutSeq(run([textPartEvent({ speechMetadata: speech })])).filter(
      (e) =>
        !(
          (e as { type?: string }).type === "content.block" &&
          (e as { block: { type: string } }).block.type === "provider-raw"
        ),
    );
    expect(withField).toEqual(withoutSeq(run([textPartEvent()])));
  });

  it("present-checks, never truthiness: an EMPTY SpeechMetadata {} and a falsy value both ride, and a JSON null is absent", () => {
    const out = run([textPartEvent({ speechMetadata: {} })]);
    expect(findProviderRawWith(out, "speechMetadata")?.block.raw).toEqual({ speechMetadata: {} });
    // `{}` is truthy in JS, so only a falsy value actually discriminates a
    // `!== undefined` present-check from a truthiness check (reviewer mutation
    // `if (part.speechMetadata)` survived the `{}` case alone).
    const falsy = run([textPartEvent({ speechMetadata: false })]);
    expect(findProviderRawWith(falsy, "speechMetadata")?.block.raw).toEqual({ speechMetadata: false });
    expect(withoutSeq(run([textPartEvent({ speechMetadata: null })]))).toEqual(withoutSeq(run([textPartEvent()])));
    for (const ev of [...out, ...falsy]) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("rides in the SAME single provider-raw block as a mediaProcessing sibling (one ledger, not two blocks)", () => {
    const out = run([textPartEvent({ mediaProcessing: "STATIC", speechMetadata: speech })]);
    expect(providerRawBlocks(out)).toHaveLength(1);
    const raw = findProviderRawWith(out, "speechMetadata")?.block.raw;
    expect(raw).toEqual({ mediaProcessing: "STATIC", speechMetadata: speech });
    // Ledger insertion order is the named-field order in driveAdkPart.
    expect(Object.keys(raw ?? {})).toEqual(["mediaProcessing", "speechMetadata"]);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("the partial:false aggregate re-send does NOT double-carry it (the suppressed aggregate text part never re-enters driveAdkPart)", () => {
    const out = run([
      event([{ text: "Hello there", speechMetadata: speech }], { partial: true }),
      event([{ text: "Hello there", speechMetadata: speech }], {
        partial: false,
        turnComplete: true,
        finishReason: "STOP",
      }),
    ]);
    expect(providerRawBlocks(out)).toHaveLength(1);
    const r = new Reducer();
    for (const ev of out) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });

  it("a 2.22.0-shaped text part (no speechMetadata) stays byte-identical — NO provider-raw, no new key anywhere (negative control)", () => {
    const out = run([textPartEvent()]);
    expect(providerRawBlocks(out)).toHaveLength(0);
    expect(JSON.stringify(out)).not.toContain("speechMetadata");
    expect(out.map((e) => e.type)).toEqual([
      "turn.start",
      "message.start",
      "text.start",
      "text.delta",
      "text.end",
      "message.end",
      "turn.done",
    ]);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

describe("createAdkNormalizer — genai-optional arm members ride provider-raw, never crash or emit a schema-invalid block", () => {
  // genai types Blob `mimeType?`/`data?`, ExecutableCode `code?` and FileData
  // `fileUri?` as OPTIONAL (doc-"Required" only; upstream adk #868 fixed the
  // same assumption for code). A missing member the AgBlock arm REQUIRES
  // routes the WHOLE arm, verbatim and keyed by its wire field name, to one
  // provider-raw block. No live capture has shown any of these shapes.
  const mediaEvent = (part: AdkPart) =>
    event([part], { partial: false, turnComplete: true, finishReason: "STOP" });

  /** Push raw JSON (shapes the AdkPart projection does not admit, e.g. a null arm). */
  function runRaw(native: JsonValue): AgEvent[] {
    const n = createAdkNormalizer({ invokeId: "adk" });
    return [...n.push(native), ...n.flush()];
  }

  describe("inlineData", () => {
    it("PRESENT mimeType + data maps exactly as before (image / audio / file arms)", () => {
      const out = run([
        mediaEvent({ inlineData: { mimeType: "image/png", data: "AAAA" } }),
        mediaEvent({ inlineData: { mimeType: "audio/wav", data: "BBBB" } }),
        mediaEvent({ inlineData: { mimeType: "video/mp4", data: "CCCC" } }),
      ]);
      expect(typedBlocks(out)).toEqual([
        { type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" } },
        { type: "audio", source: { type: "base64", mediaType: "audio/wav", data: "BBBB" } },
        { type: "file", source: { type: "base64", mediaType: "video/mp4", data: "CCCC" } },
      ]);
      expect(providerRawBlocks(out)).toHaveLength(0);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("typeof, never truthiness: empty-string mimeType/data still map to a media block", () => {
      const out = run([mediaEvent({ inlineData: { mimeType: "", data: "" } })]);
      expect(typedBlocks(out)).toEqual([
        { type: "file", source: { type: "base64", mediaType: "", data: "" } },
      ]);
      expect(providerRawBlocks(out)).toHaveLength(0);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("ABSENT mimeType does not throw (was `mimeType.startsWith` TypeError) — the Blob rides provider-raw", () => {
      let out: AgEvent[] = [];
      expect(() => {
        out = run([mediaEvent({ inlineData: { data: "AAAA" } })]);
      }).not.toThrow();
      expect(typedBlocks(out)).toHaveLength(0);
      expect(findProviderRawWith(out, "inlineData")?.block.raw).toEqual({ inlineData: { data: "AAAA" } });
      expect(out.some((e) => e.type === "turn.done")).toBe(true);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("ABSENT data never emits a data-less base64 source — the Blob rides provider-raw", () => {
      const out = run([mediaEvent({ inlineData: { mimeType: "image/png" } })]);
      expect(typedBlocks(out)).toHaveLength(0);
      expect(findProviderRawWith(out, "inlineData")?.block.raw).toEqual({
        inlineData: { mimeType: "image/png" },
      });
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("an EMPTY Blob {} rides provider-raw verbatim, and a JSON-null arm is absent", () => {
      const empty = run([mediaEvent({ inlineData: {} })]);
      expect(findProviderRawWith(empty, "inlineData")?.block.raw).toEqual({ inlineData: {} });
      const nulled = runRaw({
        content: { role: "model", parts: [{ inlineData: null }] },
        invocationId: "inv_fixture_1",
      });
      expect(findProviderRawWith(nulled, "inlineData")).toBeUndefined();
      for (const ev of [...empty, ...nulled]) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("the arm carry is its OWN block after the sibling-field ledger block (both lossless)", () => {
      const out = run([
        mediaEvent({ inlineData: { data: "AAAA" }, videoMetadata: { startOffset: "1.0s" } }),
      ]);
      expect(providerRawBlocks(out).map((e) => (e as { block: { raw: unknown } }).block.raw)).toEqual([
        { videoMetadata: { startOffset: "1.0s" } },
        { inlineData: { data: "AAAA" } },
      ]);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("a text part carrying a malformed inlineData maps its text, and the inlineData beside it rides its own arm's carry, as a part holding it alone would", () => {
      const out = run([mediaEvent({ text: "hi", inlineData: { data: "AAAA" } })]);
      expect(out.some((e) => e.type === "text.delta")).toBe(true);
      expect(providerRawBlocks(out).map((e) => (e as { block: { raw: unknown } }).block.raw)).toEqual([{ inlineData: { data: "AAAA" } }]);
      expect(typedBlocks(out)).toHaveLength(0);
    });

    it("a malformed-arm stream folds cleanly through the Reducer", () => {
      const r = new Reducer();
      for (const ev of run([mediaEvent({ inlineData: { mimeType: "image/png" } })])) r.push(ev);
      expect(r.needsResync).toBe(false);
      expect(() => AgReduceResult.parse(r.result())).not.toThrow();
    });
  });

  describe("executableCode", () => {
    it("PRESENT code maps to the code block exactly as before", () => {
      const out = run([mediaEvent({ executableCode: { language: "PYTHON", code: "print(1)" } })]);
      expect(typedBlocks(out)).toEqual([{ type: "code", language: "python", code: "print(1)" }]);
      expect(providerRawBlocks(out)).toHaveLength(0);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("typeof, never truthiness: an empty-string code still maps to a code block", () => {
      const out = run([mediaEvent({ executableCode: { code: "" } })]);
      expect(typedBlocks(out)).toEqual([{ type: "code", language: "python", code: "" }]);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("ABSENT code never emits a code-less (schema-invalid) code block — the arm rides provider-raw, id included", () => {
      const out = runRaw({
        content: { role: "model", parts: [{ executableCode: { language: "PYTHON", id: "exec_1" } }] },
        invocationId: "inv_fixture_1",
        turnComplete: true,
      });
      expect(typedBlocks(out)).toHaveLength(0);
      expect(findProviderRawWith(out, "executableCode")?.block.raw).toEqual({
        executableCode: { language: "PYTHON", id: "exec_1" },
      });
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });
  });

  describe("fileData", () => {
    it("PRESENT fileUri maps to the resource-link block exactly as before (mimeType optional)", () => {
      const out = run([
        mediaEvent({ fileData: { mimeType: "video/mp4", fileUri: "gs://bucket/clip.mp4" } }),
        mediaEvent({ fileData: { fileUri: "gs://bucket/any" } }),
      ]);
      expect(typedBlocks(out)).toEqual([
        { type: "resource-link", uri: "gs://bucket/clip.mp4", mimeType: "video/mp4" },
        { type: "resource-link", uri: "gs://bucket/any", mimeType: undefined },
      ]);
      // The absent mimeType serializes away (no key on the wire), as before.
      expect(JSON.stringify(typedBlocks(out)[1])).toBe('{"type":"resource-link","uri":"gs://bucket/any"}');
      expect(providerRawBlocks(out)).toHaveLength(0);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("typeof, never truthiness: an empty-string fileUri still maps to a resource-link", () => {
      const out = run([mediaEvent({ fileData: { fileUri: "" } })]);
      expect(typedBlocks(out)).toEqual([{ type: "resource-link", uri: "", mimeType: undefined }]);
      expect(providerRawBlocks(out)).toHaveLength(0);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("ABSENT fileUri never emits a uri-less (schema-invalid) resource-link — the arm rides provider-raw", () => {
      const out = run([mediaEvent({ fileData: { mimeType: "video/mp4" } })]);
      expect(typedBlocks(out)).toHaveLength(0);
      expect(findProviderRawWith(out, "fileData")?.block.raw).toEqual({
        fileData: { mimeType: "video/mp4" },
      });
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    });
  });
});

describe("createAdkNormalizer — genai 2.24.0 Blob/FileData.displayName (existing field or carry, never a new literal)", () => {
  // genai 2.24.0 drops "not supported in Gemini API" from displayName's doc on
  // Blob and FileData, so the name may now reach the wire. Blob → file.filename
  // (SPEC §2) or providerMetadata.google.displayName on image/audio (no name
  // slot); FileData → a sibling provider-raw, because resource-link has no name
  // slot. Absent ⇒ byte-identical.
  const one = (part: AdkPart) => run([event([part], { partial: false, turnComplete: true, finishReason: "STOP" })]);
  const expectValid = (out: AgEvent[]) => {
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    const r = new Reducer();
    for (const ev of out) r.push(ev);
    expect(r.needsResync).toBe(false);
  };

  it("a file-arm Blob → file.filename", () => {
    const out = one({ inlineData: { mimeType: "application/pdf", data: "JVBE", displayName: "invoice.pdf" } });
    expect(typedBlocks(out)).toEqual([
      { type: "file", source: { type: "base64", mediaType: "application/pdf", data: "JVBE" }, filename: "invoice.pdf" },
    ]);
    expect(providerRawBlocks(out)).toHaveLength(0);
    expectValid(out);
  });

  it("image and audio Blobs → providerMetadata.google.displayName (no name slot)", () => {
    const out = run([
      event([{ inlineData: { mimeType: "image/png", data: "AAAA", displayName: "chart.png" } }]),
      event([{ inlineData: { mimeType: "audio/wav", data: "BBBB", displayName: "memo.wav" } }], {
        partial: false,
        turnComplete: true,
        finishReason: "STOP",
      }),
    ]);
    expect(typedBlocks(out)).toEqual([
      {
        type: "image",
        source: { type: "base64", mediaType: "image/png", data: "AAAA" },
        providerMetadata: { google: { displayName: "chart.png" } },
      },
      {
        type: "audio",
        source: { type: "base64", mediaType: "audio/wav", data: "BBBB" },
        providerMetadata: { google: { displayName: "memo.wav" } },
      },
    ]);
    expectValid(out);
  });

  it("FileData → the resource-link unchanged, then a sibling provider-raw {fileData:{displayName}}", () => {
    const out = one({ fileData: { fileUri: "gs://b/report.pdf", mimeType: "application/pdf", displayName: "Q3 report" } });
    expect(typedBlocks(out)).toEqual([{ type: "resource-link", uri: "gs://b/report.pdf", mimeType: "application/pdf" }]);
    expect(providerRawBlocks(out).map((e) => (e as { block: { raw: unknown } }).block.raw)).toEqual([
      { fileData: { displayName: "Q3 report" } },
    ]);
    expectValid(out);
  });

  it("negative control: absent displayName stays byte-identical (no filename, no providerMetadata, no carry)", () => {
    const out = run([
      event([{ inlineData: { mimeType: "application/pdf", data: "JVBE" } }]),
      event([{ inlineData: { mimeType: "image/png", data: "AAAA" } }]),
      event([{ fileData: { fileUri: "gs://b/o" } }], { partial: false, turnComplete: true, finishReason: "STOP" }),
    ]);
    const json = JSON.stringify(out);
    for (const k of ["filename", "displayName", "providerMetadata"]) expect(json).not.toContain(k);
    expect(providerRawBlocks(out)).toHaveLength(0);
  });

  it("a JSON-null displayName is absent (null guard)", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [
      ...n.push({
        content: {
          role: "model",
          parts: [
            { inlineData: { mimeType: "application/pdf", data: "JVBE", displayName: null } },
            { fileData: { fileUri: "gs://b/o", displayName: null } },
          ],
        },
        invocationId: "inv_fixture_1",
        turnComplete: true,
      }),
      ...n.flush(),
    ];
    expect(JSON.stringify(out)).not.toContain("displayName");
    expectValid(out);
  });

  it("an unmappable Blob carrying displayName rides verbatim once (no second carry)", () => {
    const out = one({ inlineData: { data: "AAAA", displayName: "x.bin" } });
    expect(providerRawBlocks(out).map((e) => (e as { block: { raw: unknown } }).block.raw)).toEqual([
      { inlineData: { data: "AAAA", displayName: "x.bin" } },
    ]);
  });
});

describe("createAdkNormalizer — JSON-null guard: a null arm and a null member are absent, nothing is dereferenced", () => {
  // A snake_case serializer that keeps Python None (session payloads) can hand
  // the facet `null` where the genai types say "optional". The AdkPart
  // projection cannot express these shapes, so they go in as raw JSON. No live
  // capture has shown any of them.
  const INV = "inv_fixture_1";
  const partsEvent = (parts: JsonValue[], extra: { [k: string]: JsonValue } = {}): JsonValue => ({
    content: { role: "model", parts },
    invocationId: INV,
    turnComplete: true,
    finishReason: "STOP",
    ...extra,
  });
  function runRaw(...natives: JsonValue[]): AgEvent[] {
    const n = createAdkNormalizer({ invokeId: "adk" });
    return [...natives.flatMap((v) => n.push(v)), ...n.flush()];
  }
  function expectValidAndFolds(out: AgEvent[]): void {
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    const r = new Reducer();
    for (const ev of out) r.push(ev);
    expect(r.needsResync).toBe(false);
  }

  describe("a null MEMBER is absent: output is byte-identical to the member left out", () => {
    it("thought part: text null (was `null.length`)", () => {
      const nulled = runRaw(partsEvent([{ thought: true, text: null }]));
      expect(nulled).toEqual(runRaw(partsEvent([{ thought: true }])));
      expect(nulled.some((e) => e.type === "reasoning.start")).toBe(true);
      expect(nulled.some((e) => e.type === "reasoning.delta")).toBe(false);
      expectValidAndFolds(nulled);
    });

    it("text part: text null emits no text block (was textDelta(null))", () => {
      const nulled = runRaw(partsEvent([{ text: null }]));
      expect(nulled).toEqual(runRaw(partsEvent([{}])));
      expect(nulled.some((e) => e.type.startsWith("text."))).toBe(false);
      expectValidAndFolds(nulled);
    });

    it("text null beside a functionCall no longer swallows the call", () => {
      const call = { id: "call_1", name: "echo", args: { message: "hi" } };
      const nulled = runRaw(partsEvent([{ text: null, functionCall: call }], { finishReason: null }));
      expect(nulled).toEqual(runRaw(partsEvent([{ functionCall: call }], { finishReason: null })));
      expect(nulled.filter((e) => e.type === "tool.start")).toHaveLength(1);
      for (const ev of nulled) expect(() => AgEvent.parse(ev)).not.toThrow();
    });

    it("a partial null-text part never reaches the streamed-text accumulator", () => {
      const partial = (parts: JsonValue[]): JsonValue => ({
        content: { role: "model", parts },
        invocationId: INV,
        partial: true,
      });
      const aggregate = partsEvent([{ text: "Hello" }]);
      const nulled = runRaw(partial([{ text: "Hel" }]), partial([{ text: null }]), aggregate);
      expect(nulled).toEqual(runRaw(partial([{ text: "Hel" }]), partial([{}]), aggregate));
      expect(JSON.stringify(nulled)).not.toContain("null\"");
      expectValidAndFolds(nulled);
    });

    it("codeExecutionResult: null outcome/output take their existing defaults", () => {
      const nulled = runRaw(partsEvent([{ codeExecutionResult: { outcome: null, output: null } }]));
      expect(nulled).toEqual(runRaw(partsEvent([{ codeExecutionResult: {} }])));
      expect(typedBlocks(nulled)).toEqual([{ type: "code-result", outcome: "failed", output: "" }]);
      expectValidAndFolds(nulled);
    });

    it("executableCode: null language maps as absent → python (was `null.toLowerCase()`)", () => {
      const nulled = runRaw(partsEvent([{ executableCode: { code: "print(1)", language: null } }]));
      expect(nulled).toEqual(runRaw(partsEvent([{ executableCode: { code: "print(1)" } }])));
      expect(typedBlocks(nulled)).toEqual([{ type: "code", language: "python", code: "print(1)" }]);
      expectValidAndFolds(nulled);
    });

    it("fileData: null mimeType is left out of the resource-link (it rode as null)", () => {
      const nulled = runRaw(partsEvent([{ fileData: { fileUri: "gs://b/o", mimeType: null } }]));
      expect(nulled).toEqual(runRaw(partsEvent([{ fileData: { fileUri: "gs://b/o" } }])));
      expectValidAndFolds(nulled);
    });

    it("functionResponse: null response maps as absent (was dereferenced for `content`)", () => {
      const call = partsEvent([{ functionCall: { id: "call_1", name: "echo", args: {} } }], {
        finishReason: null,
        turnComplete: null,
      });
      const resp = (response: JsonValue | undefined): JsonValue =>
        partsEvent([
          response === undefined
            ? { functionResponse: { id: "call_1", name: "echo" } }
            : { functionResponse: { id: "call_1", name: "echo", response } },
        ]);
      const nulled = runRaw(call, resp(null));
      expect(nulled).toEqual(runRaw(call, resp(undefined)));
      expect(nulled.filter((e) => e.type === "tool.done")).toHaveLength(1);
      expectValidAndFolds(nulled);
    });

    it("transcription: a null text emits no transcription block (it rode as null)", () => {
      const nulled = runRaw(
        partsEvent([], { inputTranscription: { text: null }, outputTranscription: { text: null } }),
      );
      expect(nulled).toEqual(
        runRaw(partsEvent([], { inputTranscription: {}, outputTranscription: {} })),
      );
      expectValidAndFolds(nulled);
    });
  });

  describe("a null ARM is absent: output is byte-identical to the part without it", () => {
    for (const field of ["codeExecutionResult", "functionCall", "functionResponse"]) {
      it(`${field}: null`, () => {
        let out: AgEvent[] = [];
        expect(() => {
          out = runRaw(partsEvent([{ [field]: null }]));
        }).not.toThrow();
        expect(out).toEqual(runRaw(partsEvent([{}])));
        expect(typedBlocks(out)).toHaveLength(0);
        expect(out.some((e) => e.type.startsWith("tool."))).toBe(false);
        expectValidAndFolds(out);
      });
    }
  });

  describe("negative controls: present values map exactly as before", () => {
    it("string members still map (language, mimeType, outcome/output, text)", () => {
      const out = runRaw(
        partsEvent([
          { text: "hi" },
          { executableCode: { code: "x", language: "PYTHON" } },
          { codeExecutionResult: { outcome: "OUTCOME_OK", output: "1" } },
          { fileData: { fileUri: "gs://b/o", mimeType: "text/plain" } },
        ]),
      );
      expect(out.some((e) => e.type === "text.delta")).toBe(true);
      expect(typedBlocks(out)).toEqual([
        { type: "code", language: "python", code: "x" },
        { type: "code-result", outcome: "ok", output: "1" },
        { type: "resource-link", uri: "gs://b/o", mimeType: "text/plain" },
      ]);
      expect(providerRawBlocks(out)).toHaveLength(0);
      expectValidAndFolds(out);
    });
  });
});

describe("createAdkNormalizer — ADK tool-failure envelope → tool.done outcome (SPEC §8.0 item 25, draft.4)", () => {
  // Ruled 2026-09-23: "Flip on error, approvals kept". ADK
  // answers a failed tool call with a functionResponse whose response carries
  // Gemini's documented `error` key: an unresolvable tool name
  // (answerUnresolvableCall, functions.js 2.1.0:264), a thrown tool including
  // a thrown MCP call (:282), several built-in tools. Before draft.4 every one
  // read outcome "ok". The pause placeholder stays "ok" and declined approvals
  // read "denied". The vectors mirror spec-conformance §10 item 24 leg (b) (final draft.4 numbering);
  // the literals are pinned at @google/adk 2.1.0.
  const CALL = "adk-5b0e7c1a-9f7d-4c2e-8a51-3d2f6e0b9c47";
  const call = (id: string = CALL): AdkEvent =>
    event([{ functionCall: { name: "lookup_weather", args: { city: "Seoul" }, id } }], {
      partial: false,
      finishReason: "STOP",
    });
  const answer = (response: { [k: string]: JsonValue }, extra: Partial<AdkEvent> = {}, id: string = CALL): AdkEvent => ({
    invocationId: "inv_fixture_1",
    author: "spike",
    content: { role: "user", parts: [{ functionResponse: { name: "lookup_weather", response, id } }] },
    ...extra,
  });
  function doneFor(response: { [k: string]: JsonValue }, extra: Partial<AdkEvent> = {}): AgEvent {
    const out = run([call(), answer(response, extra)]);
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    const dones = out.filter((e) => e.type === "tool.done");
    expect(dones).toHaveLength(1);
    const done = dones[0];
    if (done === undefined) throw new Error("no tool.done");
    return done;
  }
  const keysOf = (e: AgEvent): string[] => Object.keys(e);

  describe("rule 4: an `error` member present and not null/false/0/\"\" → error", () => {
    it("`Function X is not found in the toolsDict.` → error + isError + errorText, the fixed text in place of ADK's in both", () => {
      const envelope = { error: "Function lookup_weather is not found in the toolsDict." };
      expect(doneFor(envelope)).toMatchObject({
        toolCallId: CALL,
        outcome: "error",
        isError: true,
        errorText: TOOL_FAILED,
        content: [{ type: "data", name: "lookup_weather", data: { error: TOOL_FAILED } }],
      });
    });

    it("{error, error_code} → errorText + errorCode; errorCode (camelCase) also read, error_code preferred", () => {
      expect(doneFor({ error: "x", error_code: "E_X" })).toMatchObject({
        outcome: "error",
        isError: true,
        errorText: TOOL_FAILED,
        errorCode: "E_X",
      });
      expect(doneFor({ error: "x", errorCode: "E_CAMEL" })).toMatchObject({ errorCode: "E_CAMEL" });
      expect(doneFor({ error: "x", error_code: "E_SNAKE", errorCode: "E_CAMEL" })).toMatchObject({
        errorCode: "E_SNAKE",
      });
    });

    it("a non-string error ({code:…}, 42, true) → error + isError with NO errorText key", () => {
      for (const error of [{ code: "E" }, 42, true]) {
        const done = doneFor({ error });
        expect(done).toMatchObject({ outcome: "error", isError: true });
        expect(keysOf(done)).not.toContain("errorText");
      }
    });
  });

  describe("negative vectors → ok, with no errorText / isError / errorCode keys", () => {
    const negatives: Array<{ [k: string]: JsonValue }> = [
      { error: "" },
      { error: null },
      { error: false },
      { error: 0 },
      { result: null },
      { status: "error", error_message: "x", detail: "y" },
      { errorCode: "E_ALONE" },
    ];
    for (const response of negatives) {
      it(JSON.stringify(response), () => {
        const done = doneFor(response);
        expect(done).toMatchObject({ outcome: "ok", content: [{ type: "data", data: response }] });
        for (const k of ["errorText", "isError", "errorCode"]) expect(keysOf(done)).not.toContain(k);
      });
    }

    it('MCP {content:[text], isError:false} → ok (MCP blocks in content, no isError key)', () => {
      const done = doneFor({ content: [{ type: "text", text: "fine" }], isError: false });
      expect(done).toMatchObject({ outcome: "ok", content: [{ type: "text", text: "fine" }] });
      for (const k of ["errorText", "isError", "errorCode"]) expect(keysOf(done)).not.toContain(k);
    });
  });

  describe("rule 1: MCP CallToolResult isError:true → error + isError (isError is new)", () => {
    it("{content:[text], isError:true}", () => {
      const done = doneFor({ content: [{ type: "text", text: "boom" }], isError: true });
      expect(done).toMatchObject({ outcome: "error", isError: true, content: [{ type: "text", text: "boom" }] });
      expect(keysOf(done)).not.toContain("errorText");
    });
  });

  describe("rule 2: a call that waits has no result while the turn pauses for it; the pause rides hitl.ask (§8.0 items 12 and 18)", () => {
    // Real shape, built from the ADK source: the placeholder response and the
    // actions are on ONE event (function_tool.js:139-141; functions.js:422-431).
    it("requestedToolConfirmations names the call → exactly one hitl.ask approval, no tool.done yet", () => {
      const out = run([
        call(),
        answer(
          { error: "This tool call requires confirmation, please approve or reject." },
          {
            actions: {
              requestedToolConfirmations: {
                [CALL]: { hint: "Please approve or reject the tool call lookup_weather().", confirmed: false },
              },
            },
          },
        ),
      ]);
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
      expect(out.filter((e) => e.type === "hitl.ask" && e.toolCallId === CALL)).toHaveLength(1);
      expect(out.filter((e) => e.type === "tool.done")).toEqual([]);
    });

    it("requestedAuthConfigs names the call → no tool.done yet", () => {
      const out = run([call(), answer({ error: "This tool call requires authentication." }, { actions: { requestedAuthConfigs: { [CALL]: { authScheme: { type: "oauth2" } } } } })]);
      expect(out.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
      expect(out.filter((e) => e.type === "tool.done")).toEqual([]);
    });

    it("a confirmation naming a DIFFERENT call does not shield this one (negative control)", () => {
      const done = doneFor(
        { error: "Function lookup_weather is not found in the toolsDict." },
        { actions: { requestedToolConfirmations: { "adk-other": { confirmed: false } } } },
      );
      expect(done).toMatchObject({ outcome: "error", isError: true });
    });
  });

  describe("rule 3: a declined approval → denied, with no errorText and no isError", () => {
    const declined: Array<[string, { [k: string]: JsonValue }]> = [
      ["FunctionTool rejection (function_tool.js:144)", { error: "This tool call is rejected." }],
      ["SecurityPlugin rejection (security_plugin.js:75)", { error: "Tool call rejected from confirmation flow." }],
      [
        "policy-engine DENY (security_plugin.js:113)",
        { error: "This tool call is rejected by policy engine. Reason: blocked by rule 7" },
      ],
      ["a policy that says nothing ADK knows (security_plugin.js:44, from 2.6.0 on)", { error: "This tool call is rejected by policy engine due to an unrecognized policy outcome." }],
      [
        "skill CONFIRMATION_REJECTED (run_skill_inline_script_tool.js:160-163)",
        { error: "Inline script execution was not confirmed and was rejected.", errorCode: "CONFIRMATION_REJECTED" },
      ],
      ["error_code CONFIRMATION_REJECTED (snake_case)", { error: "This tool call is rejected.", error_code: "CONFIRMATION_REJECTED" }],
    ];
    for (const [label, response] of declined) {
      it(label, () => {
        const done = doneFor(response);
        expect(done).toMatchObject({ outcome: "denied", content: [{ type: "data", data: response }] });
        for (const k of ["errorText", "isError", "errorCode"]) expect(keysOf(done)).not.toContain(k);
      });
    }
  });

  describe("rule 4: ADK's confirmation-pending literal is the pause placeholder on whichever event it arrives (§8.0 item 25 (a), rc.7)", () => {
    // ADK yields the literal under `error` (function_tool.js :240 and
    // computer_use/computer_use_tool.js :84 at 2.6.0). On a batch that answers
    // a gated call beside another call, the event holding the placeholder does
    // not name it, and the confirmation request comes on a later event
    // (fixtures/adk-confirm-batch). The vectors mirror spec-conformance §10
    // item 24's rc.7 bullets.
    const PENDING = "This tool call requires confirmation, please approve or reject.";
    const GATED = "c_gated";
    const OTHER = "c_other";
    const twoCalls = (): AdkEvent =>
      event(
        [GATED, OTHER].map((id) => ({ functionCall: { name: "lookup_weather", args: {}, id } })),
        { partial: false },
      );
    const batch = (other: { [k: string]: JsonValue }, actions: AdkEvent["actions"] = {}): AdkEvent => ({
      invocationId: "inv_fixture_1",
      author: "spike",
      content: {
        role: "user",
        parts: [
          { functionResponse: { name: "lookup_weather", response: { error: PENDING }, id: GATED } },
          { functionResponse: { name: "lookup_weather", response: other, id: OTHER } },
        ],
      },
      actions,
    });
    const confirmationRequest = (): AdkEvent =>
      event([{ functionCall: { name: "adk_request_confirmation", args: { originalFunctionCall: { id: GATED, name: "lookup_weather", args: {} }, toolConfirmation: { confirmed: false } }, id: "adk-req-1" } }], {
        actions: { requestedToolConfirmations: { [GATED]: { confirmed: false } } },
        longRunningToolIds: ["adk-req-1"],
      });
    const finalText = (): AdkEvent => event([{ text: "Done." }], { partial: false, finishReason: "STOP", turnComplete: true });
    const runBoth = (events: AdkEvent[]): AgEvent[][] =>
      [false, true].map((hostCompleted) => {
        const n = createAdkNormalizer({ invokeId: "adk", ...(hostCompleted ? { hostCompletion: true } : {}) });
        const out = events.flatMap((e) => n.push(toJson(e)));
        if (hostCompleted) out.push(...n.push({ type: "__host_complete__" }));
        out.push(...n.flush());
        for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
        return out;
      });
    const donesFor = (out: AgEvent[], id: string) => out.filter((e) => e.type === "tool.done" && e.toolCallId === id);

    it("on a batch event that names no call, beside another call's result, before the confirmation request, with and without the host-completion event → no tool.done for it; the other call's is ok", () => {
      for (const out of runBoth([twoCalls(), batch({ files: ["x"] }), confirmationRequest()])) {
        expect(donesFor(out, GATED)).toEqual([]);
        expect(donesFor(out, OTHER)).toEqual([expect.objectContaining({ outcome: "ok" })]);
      }
    });

    it("beside a credential's interim result on an event whose requestedAuthConfigs names only the other call → no tool.done for either while the turn is open", () => {
      const out = run([twoCalls(), batch({ status: "pending auth" }, { requestedAuthConfigs: { [OTHER]: { authScheme: { type: "apiKey" } } } })]);
      for (const id of [GATED, OTHER]) expect(donesFor(out, id)).toEqual([]);
    });

    it("followed by a final response and the end of the stream, with no confirmation request, with and without the host-completion event → one error with that sentence as its text, for the tool did not run", () => {
      for (const out of runBoth([call(), answer({ error: PENDING }), finalText()])) {
        const dones = donesFor(out, CALL);
        expect(dones).toEqual([expect.objectContaining({ outcome: "error", isError: true, errorText: PENDING })]);
      }
    });

    it("beside CONFIRMATION_REJECTED, in either spelling → denied, with no errorText, isError or errorCode", () => {
      const rejected: Array<{ [k: string]: JsonValue }> = [
        { error: PENDING, error_code: "CONFIRMATION_REJECTED" },
        { error: PENDING, errorCode: "CONFIRMATION_REJECTED" },
      ];
      for (const response of rejected) {
        const done = doneFor(response);
        expect(done).toMatchObject({ outcome: "denied", content: [{ type: "data", data: response }] });
        for (const k of ["errorText", "isError", "errorCode"]) expect(keysOf(done)).not.toContain(k);
      }
    });

    it("beside isError:true → error with isError and no errorText", () => {
      const done = doneFor({ error: PENDING, isError: true });
      expect(done).toMatchObject({ outcome: "error", isError: true });
      expect(keysOf(done)).not.toContain("errorText");
    });

    it("only the exact string under `error` matches (negative controls): no final full stop, text after it, or the literal under another member → error", () => {
      for (const text of [PENDING.slice(0, -1), `${PENDING} Retry.`]) {
        expect(doneFor({ error: text })).toMatchObject({ outcome: "error", isError: true, errorText: TOOL_FAILED });
      }
      expect(doneFor({ error: "x", message: PENDING })).toMatchObject({ outcome: "error", isError: true, errorText: TOOL_FAILED });
    });

    it("the response stays verbatim in content", () => {
      const out = run([call(), answer({ error: PENDING }), finalText()]);
      expect(donesFor(out, CALL)[0]).toMatchObject({ content: [{ type: "data", name: "lookup_weather", data: { error: PENDING } }] });
    });

    it("the batch folds through the Reducer with no resync", () => {
      const r = new Reducer();
      for (const ev of run([twoCalls(), batch({ files: ["x"] }), confirmationRequest()])) r.push(ev);
      expect(r.needsResync).toBe(false);
      expect(() => AgReduceResult.parse(r.result())).not.toThrow();
    });
  });

  it("a mixed stream (error, denied, ok, then the confirmation placeholder) folds cleanly through the Reducer", () => {
    // The placeholder comes LAST: on the real @google/adk 2.1.0 engine a
    // confirmation pause ENDS the invocation. With parallel calls, ADK yields
    // the model's calls, then the confirmation-bearing event, and withholds the
    // other calls' responses. Nothing follows the pause in the same invoke (R&D
    // item 6 step 1 closes the turn paused on that event).
    const ids = ["c_err", "c_den", "c_ok", "c_pause"];
    const r = new Reducer();
    for (const ev of run([
      event(
        ids.map((id) => ({ functionCall: { name: "lookup_weather", args: {}, id } })),
        { partial: false },
      ),
      answer({ error: "boom" }, {}, "c_err"),
      answer({ error: "This tool call is rejected." }, {}, "c_den"),
      answer({ result: "sunny" }, {}, "c_ok"),
      answer(
        { error: "This tool call requires confirmation, please approve or reject." },
        { actions: { requestedToolConfirmations: { c_pause: { confirmed: false } } } },
        "c_pause",
      ),
    ]))
      r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });
});

describe("createAdkNormalizer — push() reads a live native as plain JSON (SPEC §8.0: push() never throws)", () => {
  const live = (extra: { [k: string]: unknown }): JsonValue =>
    ({ invocationId: "inv_fixture_1", author: "node", content: { role: "model", parts: [{ text: "ok" }] }, ...extra }) as unknown as JsonValue;
  const pushAll = (native: JsonValue): AgEvent[] => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    return [...n.push(native), ...n.flush()];
  };
  const raw = (out: AgEvent[], member: string): JsonValue | undefined =>
    out
      .filter((e) => e.type === "content.block")
      .map((e) => (e as { block: { type: string; raw?: { [k: string]: JsonValue } } }).block)
      .find((b) => b.type === "provider-raw" && b.raw !== undefined && Object.hasOwn(b.raw, member))?.raw?.[member];

  it("an undefined member in output is dropped, as JSON serialization drops it", () => {
    let out: AgEvent[] = [];
    expect(() => (out = pushAll(live({ output: { a: 1, b: undefined } })))).not.toThrow();
    expect(raw(out, "output")).toEqual({ a: 1 });
  });

  it("an undefined member in an ordinary actions.stateDelta is dropped", () => {
    let out: AgEvent[] = [];
    expect(() => (out = pushAll(live({ actions: { stateDelta: { k: { a: 1, b: undefined } } } })))).not.toThrow();
    expect(out.filter((e) => e.type === "state.delta").map((e) => (e as { patch: JsonValue }).patch)).toEqual([{ k: { a: 1 } }]);
  });

  it("an undefined member in functionCall.args is dropped", () => {
    let out: AgEvent[] = [];
    expect(() => (out = pushAll(live({ content: { role: "model", parts: [{ functionCall: { name: "t", id: "c1", args: { a: undefined, b: 2 } } }] } })))).not.toThrow();
    expect(out.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: { b: 2 } });
  });

  it("a Date rides as its ISO string and NaN as null, as core's toJsonValue has them", () => {
    const out = pushAll(live({ output: { when: new Date(0), n: Number.NaN } }));
    expect(raw(out, "output")).toEqual({ when: "1970-01-01T00:00:00.000Z", n: null });
  });

  it("a cycle never throws: the repeated node becomes \"[Circular]\" and the rest of the event rides", () => {
    const cyclic: { [k: string]: unknown } = { note: "n", list: [1] };
    cyclic["self"] = cyclic;
    (cyclic["list"] as unknown[]).push(cyclic);
    let out: AgEvent[] = [];
    expect(() => (out = pushAll(live({ output: cyclic })))).not.toThrow();
    expect(raw(out, "output")).toEqual({ note: "n", list: [1, "[Circular]"], self: "[Circular]" });
    expect(out.some((e) => e.type === "ext.google.unparsed")).toBe(false);
  });

  it("a shared reference that is not a cycle is copied at each use, as JSON serialization copies it", () => {
    const shared = { k: 1 };
    expect(raw(pushAll(live({ output: { a: shared, b: [shared, shared] } })), "output")).toEqual({ a: { k: 1 }, b: [{ k: 1 }, { k: 1 }] });
  });

  it("a BigInt becomes its decimal string; a member whose read throws is dropped; undefined inside an array becomes null", () => {
    const o: { [k: string]: unknown } = { big: 12345678901234567890n, arr: [undefined, 2], ok: true };
    Object.defineProperty(o, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter");
      },
    });
    let out: AgEvent[] = [];
    expect(() => (out = pushAll(live({ output: o })))).not.toThrow();
    expect(raw(out, "output")).toEqual({ big: "12345678901234567890", arr: [null, 2], ok: true });
  });

  it("an output nested past core's depth cap rides with the max-depth mark and never throws", () => {
    let deep: { [k: string]: unknown } = { leaf: new Date(0) };
    for (let i = 0; i < 1100; i++) deep = { d: deep };
    let out: AgEvent[] = [];
    expect(() => (out = pushAll(live({ output: deep, route: "r" })))).not.toThrow();
    expect(JSON.stringify(raw(out, "output"))).toContain("[MaxDepth]");
    expect(raw(out, "route")).toBe("r");
  });

  it("an Error becomes its name and code, with its message only when the app asks for the words of a failure; its stack never rides", () => {
    class QuotaError extends Error {
      override name = "QuotaError";
    }
    const withFields = Object.assign(new TypeError("bad input"), { code: "E1", detail: { retry: false } });
    const enumerableStack = new Error("s");
    Object.defineProperty(enumerableStack, "stack", { value: "at /Users/someone/app.ts:1:1", enumerable: true });
    const native = live({ output: { plain: new Error("returned as a value"), withFields, custom: new QuotaError("over"), enumerableStack } });
    expect(raw(pushAll(native), "output")).toEqual({ plain: { name: "Error" }, withFields: { name: "TypeError", code: "E1" }, custom: { name: "QuotaError" }, enumerableStack: { name: "Error" } });
    const n = createAdkNormalizer({ invokeId: "adk", carryErrorText: true });
    const out = [...n.push(native), ...n.flush()];
    expect(raw(out, "output")).toEqual({
      plain: { name: "Error", message: "returned as a value" },
      withFields: { name: "TypeError", message: "bad input", code: "E1" },
      custom: { name: "QuotaError", message: "over" },
      enumerableStack: { name: "Error", message: "s" },
    });
    expect(JSON.stringify(out)).not.toContain("stack");
    expect(JSON.stringify(out)).not.toContain("/Users/");
  });

  it("a tool that returns an Error as its value: the response rides as its name, and its message with carryErrorText", () => {
    const native = live({
      content: { role: "user", parts: [{ functionResponse: { name: "t", id: "c1", response: new Error("returned as a value") } }] },
    });
    for (const carryErrorText of [false, true]) {
      const n = createAdkNormalizer({ invokeId: "adk", carryErrorText });
      const out = [
        ...n.push(live({ content: { role: "model", parts: [{ functionCall: { name: "t", id: "c1", args: {} } }] } })),
        ...n.push(native),
        ...n.flush(),
      ];
      expect(out.find((e) => e.type === "tool.done")).toMatchObject({ content: [{ data: { name: "Error" } }] });
      expect(JSON.stringify(out).includes("returned as a value")).toBe(carryErrorText);
      expect(JSON.stringify(out)).not.toContain("stack");
    }
  });

  it("a native with nothing serializable (undefined, a function) yields one notice that something came: no content", () => {
    for (const native of [undefined, () => 1] as unknown as JsonValue[]) {
      const out = pushAll(native);
      expect(out.map((e) => e.type)).toEqual(["ext.google.unparsed"]);
      expect(out[0]).toEqual({ type: "ext.google.unparsed", seq: 0, unit: "event", reason: "unknown" });
    }
  });

  it("a JSON native comes out exactly as before (the normalization is the identity on JSON)", () => {
    const native: JsonValue = { invocationId: "inv_fixture_1", author: "agent", content: { role: "model", parts: [{ text: "hi" }] }, output: { x: [1, "two", null, { y: true }] }, turnComplete: true, finishReason: "STOP" };
    expect(JSON.stringify(pushAll(native))).toBe(JSON.stringify(pushAll(JSON.parse(JSON.stringify(native)))));
    expect(raw(pushAll(native), "output")).toEqual({ x: [1, "two", null, { y: true }] });
  });
});

describe("createAdkNormalizer — the host-error sentinel (SPEC §8.0 host obligation 1)", () => {
  const terminals = (out: AgEvent[]) => out.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
  const folds = (out: AgEvent[]) => {
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
  };

  it("an open turn closes turn.error with the sentinel's code and message and the turn's accumulated usage; nothing aborts at flush", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [
      ...n.push(toJsonValue(event([{ text: "working" }], { usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }))),
      ...n.push({ type: ADK_HOST_ERROR_TYPE, code: "max_llm_calls", message: "LLM call limit reached" }),
      ...n.flush(),
    ];
    expect(terminals(out)).toEqual([
      expect.objectContaining({ type: "turn.error", turnId: "turn_adk_inv_fixture_1", code: "max_llm_calls", message: "LLM call limit reached", usage: expect.objectContaining({ inputTokens: 3 }) }),
    ]);
    expect(out.filter((e) => e.type === "message.end")).toHaveLength(1);
    expect(out.some((e) => e.type === "ext.google.unparsed")).toBe(false);
    folds(out);
  });

  it("a sentinel built from the caught Error has the fixed text, and the Error's own with carryErrorText", () => {
    for (const [carryErrorText, message] of [[false, REQUEST_FAILED], [true, "LLM call limit reached"]] as const) {
      const n = createAdkNormalizer({ invokeId: "adk", carryErrorText });
      const caught = Object.assign(new Error("LLM call limit reached"), { type: ADK_HOST_ERROR_TYPE, code: "max_llm_calls", usage: { inputTokens: 3 } });
      const out = [...n.push(toJsonValue(event([{ text: "working" }], {}))), ...n.push(caught as unknown as JsonValue), ...n.flush()];
      expect(terminals(out)).toEqual([expect.objectContaining({ type: "turn.error", code: "max_llm_calls", message, usage: { inputTokens: 3 } })]);
      expect(JSON.stringify(out)).not.toContain("stack");
      folds(out);
    }
  });

  it("with no turn open, a fresh terminal turn carries the error (never start-less)", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [...n.push({ type: ADK_HOST_ERROR_TYPE, code: "runner_error", message: "boom" }), ...n.flush()];
    expect(out.map((e) => e.type)).toEqual(["turn.start", "message.start", "message.end", "turn.error"]);
    folds(out);
  });

  it("after a turn already closed, the error takes a fresh terminal turn rather than a second terminal on the closed one", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [
      ...n.push(toJsonValue(event([{ text: "done" }], { turnComplete: true, finishReason: "STOP" }))),
      ...n.push({ type: ADK_HOST_ERROR_TYPE, code: "runner_error", message: "late" }),
      ...n.flush(),
    ];
    const t = terminals(out);
    expect(t.map((e) => e.type)).toEqual(["turn.done", "turn.error"]);
    expect(new Set(t.map((e) => (e as { turnId: string }).turnId)).size).toBe(2);
    folds(out);
  });

  it("under the host-completion opt-in, a success close stashed for the signal is dropped: the run errored", () => {
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [
      ...n.push(toJsonValue(event([{ text: "answer" }], { turnComplete: true, finishReason: "STOP" }))),
      ...n.push({ type: ADK_HOST_ERROR_TYPE, code: "runner_error", message: "failed after the answer" }),
      ...n.push({ type: "__host_complete__" }),
      ...n.flush(),
    ];
    expect(terminals(out).map((e) => e.type)).toEqual(["turn.error"]);
    folds(out);
  });

  it("two turns open: they close innermost first (reverse opening order, INV-FLUSH), each turn.error with the sentinel's code", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out = [
      ...n.push(toJsonValue(event([{ text: "outer" }], { invocationId: "inv_outer" }))),
      ...n.push(toJsonValue(event([{ text: "inner" }], { invocationId: "inv_inner" }))),
      ...n.push({ type: ADK_HOST_ERROR_TYPE, code: "max_llm_calls", message: "limit" }),
      ...n.flush(),
    ];
    const errs = terminals(out);
    expect(errs.map((e) => [e.type, (e as { turnId: string }).turnId, (e as { code?: string }).code])).toEqual([
      ["turn.error", "turn_adk_inv_inner", "max_llm_calls"],
      ["turn.error", "turn_adk_inv_outer", "max_llm_calls"],
    ]);
    folds(out);
  });

  it("with both a sentinel usage and accumulated turn usage, the two add field by field (the sentinel's covers only work the stream did not report), and a total only one of them carries is omitted", () => {
    for (const [hostUsage, expected] of [
      [{ inputTokens: 9, outputTokens: 1 }, { inputTokens: 12, outputTokens: 3, totalTokens: undefined }],
      [{ inputTokens: 9, outputTokens: 1, totalTokens: 10 }, { inputTokens: 12, outputTokens: 3, totalTokens: 15 }],
    ] as const) {
      const n = createAdkNormalizer({ invokeId: "adk" });
      const out = [
        ...n.push(toJsonValue(event([{ text: "x" }], { usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }))),
        ...n.push({ type: ADK_HOST_ERROR_TYPE, code: "c", message: "m", usage: hostUsage }),
      ];
      const usage = (terminals(out)[0] as { usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }).usage;
      expect(usage?.inputTokens, JSON.stringify(hostUsage)).toBe(expected.inputTokens);
      expect(usage?.outputTokens, JSON.stringify(hostUsage)).toBe(expected.outputTokens);
      expect(usage?.totalTokens, JSON.stringify(hostUsage)).toBe(expected.totalTokens);
    }
  });

  it("a fresh terminal turn is named from the per-invoke stem: two default invokes folded through ONE Reducer never share a turn id", () => {
    const invoke = (inv: string) => {
      const n = createAdkNormalizer();
      return [
        ...n.push(toJsonValue(event([{ text: "done" }], { invocationId: inv, turnComplete: true, finishReason: "STOP" }))),
        ...n.push({ type: ADK_HOST_ERROR_TYPE, code: "runner_error", message: "late" }),
        ...n.flush(),
      ];
    };
    // The same invocationId twice, as ADK-Python's resumable resume reuses it.
    const first = invoke("inv_A");
    const second = invoke("inv_A");
    const errorTurns = [...first, ...second].filter((e) => e.type === "turn.error").map((e) => (e as { turnId: string }).turnId);
    expect(errorTurns).toHaveLength(2);
    expect(errorTurns.every((id) => /^turn_adk_[0-9a-f]{16}_host_error_0$/.test(id))).toBe(true);
    expect(errorTurns[0]).not.toBe(errorTurns[1]);
    const r = new Reducer();
    for (const e of [...first, ...second]) r.push(e);
    expect(r.needsResync).toBe(false);
    const starts = [...first, ...second].filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId);
    expect(new Set(starts).size).toBe(starts.length);
  });

  it("an error before any event: the turn is turn_<invokeId>_host_error_<n>; a sentinel's invocationId member no longer names it", () => {
    const only = (sentinel: JsonValue, invokeId?: string) => {
      const n = createAdkNormalizer(invokeId !== undefined ? { invokeId } : {});
      return [...n.push(sentinel), ...n.flush()];
    };
    const pinned = only({ type: ADK_HOST_ERROR_TYPE, code: "c", message: "m", invocationId: "inv_known" }, "inv-7");
    expect(terminals(pinned)[0]).toMatchObject({ turnId: "turn_inv-7_host_error_0", code: "c", message: "m" });
    const a = only({ type: ADK_HOST_ERROR_TYPE, code: "c", message: "m", invocationId: "inv_known" });
    const b = only({ type: ADK_HOST_ERROR_TYPE, code: "c", message: "m", invocationId: "inv_known" });
    const ids = [...a, ...b].filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    const r = new Reducer();
    for (const e of [...pinned, ...a, ...b]) r.push(e);
    expect(r.needsResync).toBe(false);
  });

  it("the default stem is drawn once, at construction: no push() or flush() reads randomness, and a rebuild after an unmappable native keeps it", () => {
    const draws = vi.spyOn(globalThis.crypto, "getRandomValues");
    try {
      const n = createAdkNormalizer();
      expect(draws).toHaveBeenCalledTimes(1);
      const out = [
        ...n.push(toJsonValue(event([{ text: "a" }], { invocationId: "inv_1" }))),
        ...pushFailing(n, toJsonValue(event([{ text: "x" }], { invocationId: "inv_bad" }))),
        ...n.push(toJsonValue(event([{ text: "b" }], { invocationId: "inv_2" }))),
        ...n.push({ type: ADK_HOST_ERROR_TYPE, code: "c", message: "m" }),
        ...n.flush(),
      ];
      expect(draws).toHaveBeenCalledTimes(1);
      expect(out.filter((e) => e.type === "error")).toHaveLength(1);
      const starts = out.filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId);
      const stem = starts[0]!.slice("turn_".length, "turn_".length + "adk_".length + 16);
      expect(starts).toEqual([`turn_${stem}_inv_1`, `turn_${stem}_inv_2`]);
    } finally {
      draws.mockRestore();
    }
  });

  it("ADK-Python's resumable resume reuses invocation_id: two default invokes with the SAME invocationId mint disjoint turn and message ids and fold as two turns with no park", () => {
    // Invoke 1 pauses on a long-running call; invoke 2 is the resume, whose
    // events carry the same invocationId (ADK-Python resumable apps reuse it).
    const invoke1 = [
      event([{ text: "working" }], { invocationId: "inv_py" }),
      event([{ functionCall: { id: "call_1", name: "approve", args: {} } }], { invocationId: "inv_py", longRunningToolIds: ["call_1"] }),
    ];
    const invoke2 = [
      event([{ functionResponse: { id: "call_1", name: "approve", response: { ok: true } } }], { invocationId: "inv_py", author: "user" }),
      event([{ text: "done" }], { invocationId: "inv_py", turnComplete: true, finishReason: "STOP" }),
    ];
    const drive = (events: AdkEvent[], options: AdkNormalizerOptions = {}): AgEvent[] => {
      const n = createAdkNormalizer(options);
      return [...events.flatMap((e) => n.push(toJson(e))), ...n.flush()];
    };
    const idsOf = (out: AgEvent[], type: "turn.start" | "message.start", key: "turnId" | "id") =>
      out.filter((e) => e.type === type).map((e) => (e as unknown as Record<string, string>)[key]!);
    const first = drive(invoke1);
    const second = drive(invoke2);
    for (const [type, key] of [["turn.start", "turnId"], ["message.start", "id"]] as const) {
      const a = idsOf(first, type, key);
      const b = idsOf(second, type, key);
      expect(a.length, `${type} in invoke 1 (non-vacuity)`).toBeGreaterThan(0);
      expect(b.length, `${type} in invoke 2 (non-vacuity)`).toBeGreaterThan(0);
      expect(b.filter((id) => a.includes(id)), `${key}s invoke 2 repeats`).toEqual([]);
    }
    // Invoke 2's result answers a call invoke 1 opened: it lands in its own
    // message, whose id no message of either invoke uses (spec §5.0 INV-XINV).
    const resultIds = second.filter((e) => e.type === "tool.done").map((e) => (e as { messageId?: string }).messageId);
    expect(resultIds).toHaveLength(1);
    expect(resultIds[0]).toBe(`${idsOf(second, "turn.start", "turnId")[0]!}:call_1:result`);
    expect([...idsOf(first, "message.start", "id"), ...idsOf(second, "message.start", "id")]).not.toContain(resultIds[0]);
    const r = new Reducer();
    for (const e of [...first, ...second]) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns).toHaveLength(idsOf(first, "turn.start", "turnId").length + idsOf(second, "turn.start", "turnId").length);
    // The same fold with ONE pinned invokeId for both invokes is what a host must not do: it repeats.
    expect(idsOf(drive(invoke2, { invokeId: "x" }), "turn.start", "turnId")).toEqual(idsOf(drive(invoke1, { invokeId: "x" }), "turn.start", "turnId"));
  });

  it("id shapes: turn_<invokeId>_<invocationId>, else turn_<invokeId>_<event id>, else turn_<invokeId>; msg_<turnId>; the same native with the same invokeId is identical", () => {
    const natives: JsonValue[] = [
      toJson(event([{ text: "a" }], { invocationId: "inv_1" })),
      { id: "ev_9", author: "agent", content: { role: "model", parts: [{ text: "b" }] } },
      { author: "agent", content: { role: "model", parts: [{ text: "c" }] } },
    ];
    const drive = (): AgEvent[] => {
      const n = createAdkNormalizer({ invokeId: "inv-7" });
      return [...natives.flatMap((x) => n.push(x)), ...n.flush()];
    };
    const out = drive();
    expect(out.filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId)).toEqual([
      "turn_inv-7_inv_1",
      "turn_inv-7_ev_9",
      "turn_inv-7",
    ]);
    expect(out.filter((e) => e.type === "message.start").map((e) => (e as { id: string }).id)).toEqual([
      "msg_turn_inv-7_inv_1",
      "msg_turn_inv-7_ev_9",
      "msg_turn_inv-7",
    ]);
    expect(JSON.stringify(drive())).toBe(JSON.stringify(out));
  });

  it("an event with neither invocationId nor id is turn_<invokeId>, so two default invokes folded through ONE Reducer never share its turn id", () => {
    const invoke = () => {
      const n = createAdkNormalizer();
      return [...n.push({ author: "agent", content: { role: "model", parts: [{ text: "hi" }] } }), ...n.flush()];
    };
    const first = invoke();
    const second = invoke();
    const ids = [...first, ...second].filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids.every((id) => /^turn_adk_[0-9a-f]{16}$/.test(id))).toBe(true);
    const r = new Reducer();
    for (const e of [...first, ...second]) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns).toHaveLength(2);
  });

  it("the sentinel's own usage is used when valid; an invalid one is dropped; a malformed sentinel is not one", () => {
    const withUsage = createAdkNormalizer({ invokeId: "adk" });
    const a = [...withUsage.push(toJsonValue(event([{ text: "x" }], {}))), ...withUsage.push({ type: ADK_HOST_ERROR_TYPE, code: "c", message: "m", usage: { inputTokens: 9, outputTokens: 1 } })];
    expect(terminals(a)[0]).toMatchObject({ usage: { inputTokens: 9, outputTokens: 1 } });
    const badUsage = createAdkNormalizer({ invokeId: "adk" });
    const b = [...badUsage.push(toJsonValue(event([{ text: "x" }], {}))), ...badUsage.push({ type: ADK_HOST_ERROR_TYPE, code: "c", message: "m", usage: { inputTokens: "nine" } })];
    expect(JSON.stringify(terminals(b)[0])).not.toContain("nine");
    const malformed = createAdkNormalizer({ invokeId: "adk" });
    const c = [...malformed.push({ type: ADK_HOST_ERROR_TYPE, code: "c" })];
    expect(c.map((e) => e.type)).toEqual(["ext.google.unparsed"]);
  });
});

describe("createAdkNormalizer — push() is atomic: a native that cannot be mapped is dropped whole and reported once (SPEC §8.0)", () => {
  const errors = (out: AgEvent[]) => out.filter((e) => e.type === "error");
  const stripError = (out: AgEvent[]): AgEvent[] =>
    out.filter((e) => e.type !== "error").map((e, i) => ({ ...e, seq: i }));
  const runEach = (natives: JsonValue[]): AgEvent[][] => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const per = natives.map((x) => (x === openThenThrow ? pushFailing(n, x, "contentBlock") : n.push(x)));
    per.push(n.flush());
    return per;
  };
  const text = (t: string, extra: Partial<AdkEvent> = {}): JsonValue => toJsonValue(event([{ text: t }], extra));
  // Its mapping fails after the event opened its message and emitted a whole text block.
  const openThenThrow: JsonValue = toJsonValue(event([{ text: "SECRET_partial_block" }, { toolCall: { id: "t" } }], {}));

  it("a native that throws after opening a message and a block: its batch is dropped (no seq used), one core error takes its place, and the stream equals the same stream without it", () => {
    const withBad = runEach([text("first"), openThenThrow, text("third", { turnComplete: true, finishReason: "STOP" })]);
    const without = runEach([text("first"), text("third", { turnComplete: true, finishReason: "STOP" })]);
    expect(withBad[1]).toHaveLength(1);
    expect(withBad[1]![0]).toMatchObject({ type: "error", seq: withBad[0]!.length, message: "normalizer error", code: "TypeError" });
    for (const k of Object.keys(withBad[1]![0]!)) expect(["type", "seq", "message", "code", "turnId"]).toContain(k);
    const all = withBad.flat();
    expect(all.map((e) => e.seq)).toEqual(all.map((_, i) => i));
    expect(JSON.stringify(stripError(all))).toBe(JSON.stringify(without.flat()));
    const r = new Reducer();
    for (const e of all) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(all.filter((e) => e.type === "message.start")).toHaveLength(1);
    expect(all.filter((e) => e.type === "message.end")).toHaveLength(1);
    expect(JSON.stringify(all)).not.toContain("SECRET_");
  });

  it("the report carries a fixed message and the error's name only: a marker in the thrown message, in a dropped block and in the native never reaches the wire", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const original = Array.prototype.forEach;
    let armed = true;
    let out: AgEvent[] = [];
    try {
      Array.prototype.forEach = function (this: unknown[], ...args: Parameters<typeof original>) {
        if (armed) {
          armed = false;
          throw new Error("SECRET_in_error_message");
        }
        return original.apply(this, args);
      };
      out = n.push(toJsonValue(event([{ text: "SECRET_native_text" }], { output: { token: "SECRET_native_output" } })));
    } finally {
      Array.prototype.forEach = original;
    }
    out.push(...n.flush());
    expect(errors(out)).toHaveLength(1);
    expect(errors(out)[0]).toMatchObject({ type: "error", seq: 0, message: "normalizer error", code: "Error" });
    for (const k of Object.keys(errors(out)[0]!)) expect(["type", "seq", "message", "code", "turnId"]).toContain(k);
    expect(JSON.stringify(out)).not.toContain("SECRET_");
  });

  it("a state entry whose value is undefined (ADK allows state.set(k, undefined)) is not a failure: the entry is dropped at entry, the native is kept", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const native = { invocationId: "inv_fixture_1", author: "a", content: { role: "model", parts: [{ text: "kept" }] }, actions: { stateDelta: { k: undefined, cart: 3 } } };
    const out = [...n.push(native as unknown as JsonValue), ...n.flush()];
    expect(errors(out)).toEqual([]);
    expect(out.filter((e) => e.type === "state.delta").map((e) => (e as { patch: JsonValue }).patch)).toEqual([{ cart: 3 }]);
    expect(out.some((e) => e.type === "text.delta" && (e as { delta: string }).delta === "kept")).toBe(true);
  });

  it("flush() is guarded too: a failure while closing is reported once, and the open message and turn still close (bare, without usage)", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const out: AgEvent[] = [...n.push(text("open", { usageMetadata: { promptTokenCount: 1 } }))];
    const original = Map.prototype.get;
    let armed = true;
    try {
      Map.prototype.get = function (this: Map<unknown, unknown>, key: unknown) {
        if (armed) {
          armed = false;
          throw new Error("SECRET_flush_failure");
        }
        return original.call(this, key);
      };
      out.push(...n.flush());
    } finally {
      Map.prototype.get = original;
    }
    expect(errors(out)).toHaveLength(1);
    expect(errors(out)[0]).toMatchObject({ message: "normalizer error", code: "Error" });
    expect(out.filter((e) => e.type === "message.start")).toHaveLength(1);
    expect(out.filter((e) => e.type === "message.end")).toHaveLength(1);
    expect(out.filter((e) => e.type === "turn.abort")).toHaveLength(1);
    expect(out.map((e) => e.seq)).toEqual(out.map((_, k) => k));
    expect(JSON.stringify(out)).not.toContain("SECRET_");
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
  });
});

// ─── Live (bidi) barge-in: the interrupted close ─────────────────────────────
// Shapes from @google/adk 2.1.0's own live pipeline (Runner.runLive → the
// LlmAgent live receive loop → LiveResponseAggregator, driven offline by
// synthetic Gemini Live server messages): every event of a live session shares
// one invocationId, carries runLive's default `actions` maps and the
// `modelVersion`, and an interrupt arrives as `interrupted: true` on a bare
// event (audio) or on a partial text event followed by the full-text aggregate
// (utils/live_connection_utils.js:37-186). Synthetic natives, not a capture.
describe("createAdkNormalizer — a Live barge-in closes turn.abort after the event's own content and its message.end", () => {
  const liveEvent = (inv: string, id: string, fields: { [k: string]: JsonValue }): JsonValue => ({
    invocationId: inv,
    author: "voice",
    id,
    actions: { stateDelta: {}, artifactDelta: {}, requestedAuthConfigs: {}, requestedToolConfirmations: {} },
    longRunningToolIds: [],
    modelVersion: "gemini-live-stub",
    ...fields,
  });
  const audio = { role: "model", parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] };
  const text = (t: string) => ({ role: "model", parts: [{ text: t }] });
  const drive = (natives: JsonValue[]): AgEvent[] => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    return [...natives.flatMap((x) => n.push(x)), ...n.flush()];
  };
  const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);
  /** Every event after a turn's first terminal that still names that turn or its message. */
  const afterTerminal = (out: AgEvent[]): string[] => {
    const closed = new Map<string, number>();
    const late: string[] = [];
    out.forEach((e, i) => {
      const rec = e as { turnId?: string; messageId?: string; id?: string };
      const turn = rec.turnId ?? (rec.messageId ?? (e.type === "message.end" ? rec.id : undefined))?.replace(/^msg_/, "");
      if (turn !== undefined && closed.has(turn)) late.push(`${e.seq}:${e.type}`);
      if (TERMINAL.has(e.type) && rec.turnId !== undefined && !closed.has(rec.turnId)) closed.set(rec.turnId, i);
    });
    return late;
  };
  const folds = (out: AgEvent[]) => {
    const r = new Reducer();
    for (const e of out) r.push(e);
    return r;
  };

  it("one barge-in (an audio chunk, then a bare interrupt): message.end then turn.abort close the turn, nothing of the turn follows, and it folds with no park", () => {
    const out = drive([
      liveEvent("inv_live", "a1", { content: audio }),
      liveEvent("inv_live", "a2", { interrupted: true }),
    ]);
    const terminals = out.filter((e) => TERMINAL.has(e.type));
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({ type: "turn.abort", reason: "interrupted", turnId: "turn_adk_inv_live" });
    const endIdx = out.findIndex((e) => e.type === "message.end");
    const abortIdx = out.findIndex((e) => e.type === "turn.abort");
    expect(endIdx).toBeGreaterThanOrEqual(0);
    expect(endIdx).toBeLessThan(abortIdx);
    expect(afterTerminal(out)).toEqual([]);
    expect(abortIdx).toBe(out.length - 1);
    expect(folds(out).needsResync).toBe(false);
  });

  it("a text reply whose turnComplete carries usage: ADK yields the usage report before the full text, and the full text still renders once", () => {
    const out = drive([
      liveEvent("inv_lt", "u1", { content: text("Hel"), partial: true }),
      liveEvent("inv_lt", "u2", { content: text("lo"), partial: true }),
      liveEvent("inv_lt", "u3", { usageMetadata: { promptTokenCount: 5, responseTokenCount: 2, totalTokenCount: 7 } }),
      liveEvent("inv_lt", "u4", { content: text("Hello"), partial: false }),
      liveEvent("inv_lt", "u5", { turnComplete: true }),
    ]);
    expect(out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : []))).toEqual(["Hel", "lo"]);
    expect(out.filter((e) => TERMINAL.has(e.type)).map((e) => e.type)).toEqual(["turn.done"]);
    expect(afterTerminal(out)).toEqual([]);
    expect(folds(out).needsResync).toBe(false);
  });

  it("a text barge-in (the interrupt on a partial text event, then ADK's full-text aggregate): the close waits for the aggregate, and the turn keeps its text", () => {
    const out = drive([
      liveEvent("inv_text", "t1", { content: text("Hello "), partial: true }),
      liveEvent("inv_text", "t2", { content: text("wor"), interrupted: true, partial: true }),
      liveEvent("inv_text", "t3", { content: text("Hello wor") }),
    ]);
    expect(out.filter((e) => TERMINAL.has(e.type)).map((e) => [e.type, (e as { reason?: string }).reason])).toEqual([["turn.abort", "interrupted"]]);
    expect(afterTerminal(out)).toEqual([]);
    const r = folds(out);
    expect(r.needsResync).toBe(false);
    // The partial chunks ride as their own text blocks; ADK's aggregate repeats
    // them and is not re-emitted, so the turn's text is exactly the stream's.
    const texts = r.result().messages.flatMap((m) => m.content).filter((b): b is { type: "text"; text: string } => b.type === "text");
    expect(texts.map((b) => b.text).join("")).toBe("Hello wor");
  });

  it("an interrupt on a partial event with no aggregate after it closes turn.abort{interrupted} at flush, not stream-truncated", () => {
    const out = drive([liveEvent("inv_cut", "c1", { content: text("Hel"), interrupted: true, partial: true })]);
    expect(out.filter((e) => TERMINAL.has(e.type)).map((e) => (e as { reason?: string }).reason)).toEqual(["interrupted"]);
    expect(folds(out).needsResync).toBe(false);
  });

  it("a pending interrupt wins over a completion on the turn's next non-partial event, and over the host-completion event", () => {
    const completed = drive([
      liveEvent("inv_w", "w1", { content: text("Hel"), interrupted: true, partial: true }),
      liveEvent("inv_w", "w2", { content: text("Hel"), turnComplete: true }),
    ]);
    expect(completed.filter((e) => TERMINAL.has(e.type)).map((e) => [e.type, (e as { reason?: string }).reason])).toEqual([["turn.abort", "interrupted"]]);
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const hosted = [
      ...n.push(liveEvent("inv_h", "h1", { content: text("Hel"), interrupted: true, partial: true })),
      ...n.push({ type: "__host_complete__" }),
      ...n.flush(),
    ];
    expect(hosted.filter((e) => TERMINAL.has(e.type)).map((e) => [e.type, (e as { reason?: string }).reason])).toEqual([["turn.abort", "interrupted"]]);
    expect(folds(hosted).needsResync).toBe(false);
  });

  // The order Gemini Live really uses (a gemini-3.8-live capture
  // `live-bargein-gemini38live`): the flag first, then the interrupted
  // generation's usage and turnComplete, then the reply generation.
  // Gemini Live's usage shape: `responseTokenCount` is the output counter, and
  // the total is prompt + response, excluding thoughts.
  const usage = (i: number, o: number, thoughts = 0) => ({
    usageMetadata: { promptTokenCount: i, responseTokenCount: o, totalTokenCount: i + o, ...(thoughts > 0 ? { thoughtsTokenCount: thoughts } : {}) },
  });
  const realBargeIn = (inv: string): JsonValue[] => [
    liveEvent(inv, "r1", { content: audio }),
    liveEvent(inv, "r2", { interrupted: true }),
    liveEvent(inv, "r3", usage(600, 40)),
    liveEvent(inv, "r4", { turnComplete: true }),
    liveEvent(inv, "r5", { content: audio }),
    liveEvent(inv, "r6", usage(660, 20)),
    liveEvent(inv, "r7", { turnComplete: true }),
  ];
  const turnsOf = (out: AgEvent[]) => out.filter((e) => e.type === "turn.start").map((e) => (e as { turnId: string }).turnId);
  const closes = (out: AgEvent[]) =>
    out.filter((e) => TERMINAL.has(e.type)).map((e) => [(e as { turnId: string }).turnId, e.type === "turn.abort" ? `abort:${(e as { reason?: string }).reason}` : `${e.type}:${(e as { outcome?: { type?: string } }).outcome?.type}`]);

  it("a real barge-in: the interrupted generation closes on its own turnComplete with its usage, and the reply opens the next turn (_g1); it folds with no park", () => {
    const out = drive(realBargeIn("inv_r"));
    expect(turnsOf(out)).toEqual(["turn_adk_inv_r", "turn_adk_inv_r_g1"]);
    expect(closes(out)).toEqual([["turn_adk_inv_r", "abort:interrupted"], ["turn_adk_inv_r_g1", "turn.done:success"]]);
    const end0 = out.find((e) => e.type === "message.end" && (e as { id: string }).id === "msg_turn_adk_inv_r") as { usage?: { inputTokens?: number } } | undefined;
    expect(end0?.usage?.inputTokens).toBe(600);
    expect(afterTerminal(out)).toEqual([]);
    const r = folds(out);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns).toHaveLength(2);
  });

  it("two barge-ins in one session: each interrupted generation aborts, and the final reply is the third turn (_g2)", () => {
    const out = drive([
      liveEvent("inv_2", "s1", { content: audio }),
      liveEvent("inv_2", "s2", { interrupted: true }),
      liveEvent("inv_2", "s3", { turnComplete: true }),
      liveEvent("inv_2", "s4", { content: audio }),
      liveEvent("inv_2", "s5", { interrupted: true }),
      liveEvent("inv_2", "s6", { turnComplete: true }),
      liveEvent("inv_2", "s7", { content: audio }),
      liveEvent("inv_2", "s8", { turnComplete: true }),
    ]);
    expect(turnsOf(out)).toEqual(["turn_adk_inv_2", "turn_adk_inv_2_g1", "turn_adk_inv_2_g2"]);
    expect(closes(out).map(([, c]) => c)).toEqual(["abort:interrupted", "abort:interrupted", "turn.done:success"]);
    expect(folds(out).needsResync).toBe(false);
  });

  it("both flags in one server message: ADK's trailing bare {interrupted} re-yield opens no turn and adds no terminal; the reply opens the next turn", () => {
    const out = drive([
      liveEvent("inv_bf", "b1", { content: audio }),
      liveEvent("inv_bf", "b2", { turnComplete: true, interrupted: true }),
      liveEvent("inv_bf", "b3", { interrupted: true }),
      liveEvent("inv_bf", "b4", { content: audio }),
      liveEvent("inv_bf", "b5", { turnComplete: true }),
    ]);
    expect(turnsOf(out)).toEqual(["turn_adk_inv_bf", "turn_adk_inv_bf_g1"]);
    expect(closes(out).map(([, c]) => c)).toEqual(["abort:interrupted", "turn.done:success"]);
    expect(afterTerminal(out)).toEqual([]);
    expect(folds(out).needsResync).toBe(false);
  });

  it("with hostCompletion, the reply's success waits for the host-completion event; the interrupted generation still closes on its own turnComplete", () => {
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [...realBargeIn("inv_hc").flatMap((x) => n.push(x)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
    expect(closes(out)).toEqual([["turn_adk_inv_hc", "abort:interrupted"], ["turn_adk_inv_hc_g1", "turn.done:success"]]);
    expect(folds(out).needsResync).toBe(false);
  });

  it("transcriptions: ADK's finished aggregate that repeats the streamed chunks is not re-emitted, so the turn reads once; a differing or chunk-less one is kept", () => {
    const transcriptTexts = (out: AgEvent[]) =>
      folds(out).result().messages.flatMap((m) => m.content).filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text);
    const out = drive([
      liveEvent("inv_t", "t1", { content: audio }),
      liveEvent("inv_t", "t2", { outputTranscription: { text: "The lighthouse ", finished: false }, partial: true }),
      liveEvent("inv_t", "t3", { outputTranscription: { text: "is fine.", finished: false }, partial: true }),
      liveEvent("inv_t", "t4", { outputTranscription: { text: "The lighthouse is fine.", finished: true } }),
      liveEvent("inv_t", "t5", { inputTranscription: { text: "Stop", finished: false }, partial: true }),
      liveEvent("inv_t", "t6", { inputTranscription: { text: "Stop", finished: true } }),
      liveEvent("inv_t", "t7", { turnComplete: true }),
    ]);
    expect(transcriptTexts(out)).toEqual(["The lighthouse ", "is fine.", "Stop"]);
    expect(folds(out).needsResync).toBe(false);
    const differs = drive([
      liveEvent("inv_d", "d1", { outputTranscription: { text: "Hel", finished: false }, partial: true }),
      liveEvent("inv_d", "d2", { outputTranscription: { text: "Hello", finished: true } }),
      liveEvent("inv_d", "d3", { outputTranscription: { text: "Only final", finished: true } }),
      liveEvent("inv_d", "d4", { turnComplete: true }),
    ]);
    expect(transcriptTexts(differs)).toEqual(["Hel", "Hello", "Only final"]);
  });

  it("transcriptions as @google/adk 2.2.1 yields them on a Gemini 3.x Live model (each fragment non-partial and finished, no aggregate): every fragment reads once, in order, and the fold is clean", () => {
    const transcriptTexts = (out: AgEvent[]) =>
      folds(out).result().messages.flatMap((m) => m.content).filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text);
    for (const i of [0, 1]) {
      const inv = `inv_f${i}`;
      const out = drive([
        liveEvent(inv, "f1", { inputTranscription: { text: `What is `, finished: true }, partial: false, modelVersion: "gemini-3.8-live" }),
        liveEvent(inv, "f2", { inputTranscription: { text: `the time ${i}?`, finished: true }, partial: false, modelVersion: "gemini-3.8-live" }),
        liveEvent(inv, "f3", { content: audio, modelVersion: "gemini-3.8-live" }),
        liveEvent(inv, "f4", { outputTranscription: { text: "It is ", finished: false }, partial: true, modelVersion: "gemini-3.8-live" }),
        liveEvent(inv, "f5", { outputTranscription: { text: "noon.", finished: false }, partial: true, modelVersion: "gemini-3.8-live" }),
        liveEvent(inv, "f6", { outputTranscription: { text: "It is noon.", finished: true }, partial: false, modelVersion: "gemini-3.8-live" }),
        liveEvent(inv, "f7", { turnComplete: true, modelVersion: "gemini-3.8-live" }),
      ]);
      expect(transcriptTexts(out), `#${i}`).toEqual(["What is ", `the time ${i}?`, "It is ", "noon."]);
      expect(turnsOf(out), `#${i}`).toEqual([`turn_adk_${inv}`]);
      expect(closes(out).map(([, c]) => c), `#${i}`).toEqual(["turn.done:success"]);
      expect(folds(out).needsResync, `#${i}`).toBe(false);
    }
  });

  const usagesOf = (out: AgEvent[]) =>
    out
      .filter((e) => e.type === "message.end" || TERMINAL.has(e.type))
      .map((e) => (e as { usage?: object }).usage)
      .filter((u) => u !== undefined);

  it("Live usage: responseTokenCount is the output counter, thoughts fold in, totalTokens is derived (input + output + toolUse), and Google's total rides totalTokensRaw where it differs", () => {
    // The two usage objects of the capture live-bargein-gemini38live.
    const out = drive([
      liveEvent("inv_u", "u1", { content: audio }),
      liveEvent("inv_u", "u2", { interrupted: true }),
      liveEvent("inv_u", "u3", usage(609, 25, 256)),
      liveEvent("inv_u", "u4", { turnComplete: true }),
      liveEvent("inv_u", "u5", { content: audio }),
      liveEvent("inv_u", "u6", usage(668, 52, 38)),
      liveEvent("inv_u", "u7", { turnComplete: true }),
    ]);
    const usages = usagesOf(out);
    expect(usages).toContainEqual({ inputTokens: 609, outputTokens: 281, totalTokens: 890, totalTokensRaw: 634, reasoningTokens: 256, cumulative: false });
    expect(usages).toContainEqual({ inputTokens: 668, outputTokens: 90, totalTokens: 758, totalTokensRaw: 720, reasoningTokens: 38, cumulative: false });
    expect(folds(out).needsResync).toBe(false);
  });

  it("Live usage: an inclusive report (Google's total already counts thoughts) gives the same total and no totalTokensRaw; two reports in one turn sum before the total is derived", () => {
    const live = (u: { [k: string]: number }) => ({ usageMetadata: u });
    const inclusive = drive([
      liveEvent("inv_i", "i1", { content: audio }),
      liveEvent("inv_i", "i2", live({ promptTokenCount: 6037, responseTokenCount: 248, thoughtsTokenCount: 490, totalTokenCount: 6775 })),
      liveEvent("inv_i", "i3", { turnComplete: true }),
    ]);
    expect(usagesOf(inclusive)).toContainEqual({ inputTokens: 6037, outputTokens: 738, totalTokens: 6775, reasoningTokens: 490, cumulative: false });
    const mixed = drive([
      liveEvent("inv_m", "m1", { content: audio }),
      liveEvent("inv_m", "m2", live({ promptTokenCount: 609, responseTokenCount: 25, thoughtsTokenCount: 256, totalTokenCount: 634 })),
      liveEvent("inv_m", "m3", live({ promptTokenCount: 6037, responseTokenCount: 248, thoughtsTokenCount: 490, totalTokenCount: 6775 })),
      liveEvent("inv_m", "m4", { turnComplete: true }),
    ]);
    expect(usagesOf(mixed)).toContainEqual({ inputTokens: 6646, outputTokens: 1019, totalTokens: 7665, totalTokensRaw: 7409, reasoningTokens: 746, cumulative: false });
  });

  it("Live usage without a reported totalTokenCount derives no totalTokens and carries no totalTokensRaw", () => {
    const out = drive([
      liveEvent("inv_nt", "n1", { content: audio }),
      liveEvent("inv_nt", "n2", { usageMetadata: { promptTokenCount: 10, responseTokenCount: 2, thoughtsTokenCount: 3 } }),
      liveEvent("inv_nt", "n3", { turnComplete: true }),
    ]);
    expect(usagesOf(out)).toContainEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 3, cumulative: false });
  });

  it("Live usage details: each report's promptTokensDetails / responseTokensDetails ride the message metadata's usageDetails verbatim, one entry per report, never summed; generateContent usage carries none", () => {
    const d1 = { promptTokenCount: 609, responseTokenCount: 25, thoughtsTokenCount: 256, totalTokenCount: 634, promptTokensDetails: [{ modality: "TEXT", tokenCount: 362 }, { modality: "AUDIO", tokenCount: 222 }], responseTokensDetails: [{ modality: "AUDIO", tokenCount: 25 }] };
    const d2 = { promptTokenCount: 668, responseTokenCount: 52, thoughtsTokenCount: 38, totalTokenCount: 720, promptTokensDetails: [{ modality: "TEXT", tokenCount: 384 }], responseTokensDetails: [{ modality: "AUDIO", tokenCount: 52 }] };
    const out = drive([
      liveEvent("inv_ud", "d1", { content: audio }),
      liveEvent("inv_ud", "d2", { usageMetadata: d1 }),
      liveEvent("inv_ud", "d3", { usageMetadata: d2 }),
      liveEvent("inv_ud", "d4", { turnComplete: true }),
    ]);
    const r = folds(out);
    expect(r.needsResync).toBe(false);
    const meta = r.result().messages[0]?.metadata as { usageDetails?: JsonValue } | undefined;
    expect(meta?.usageDetails).toEqual([
      { promptTokensDetails: d1.promptTokensDetails, responseTokensDetails: d1.responseTokensDetails },
      { promptTokensDetails: d2.promptTokensDetails, responseTokensDetails: d2.responseTokensDetails },
    ]);
    const gc = drive([
      liveEvent("inv_gc", "g1", { content: text("hi") }),
      liveEvent("inv_gc", "g2", { usageMetadata: { promptTokenCount: 109, candidatesTokenCount: 22, totalTokenCount: 131, promptTokensDetails: [{ modality: "TEXT", tokenCount: 109 }] }, turnComplete: true }),
    ]);
    expect(gc.some((e) => e.type === "message.metadata")).toBe(false);
  });

  it("two live invokes, each with one barge-in, folded into ONE Reducer: two aborted turns, no park", () => {
    const one = (inv: string) => drive([liveEvent(inv, `${inv}_1`, { content: audio }), liveEvent(inv, `${inv}_2`, { interrupted: true })]);
    const r = folds([...one("inv_one"), ...one("inv_two")]);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns).toHaveLength(2);
  });

  it("a turn gets one terminal: a second interrupt before the generation completes adds none, and content after a success close opens the next generation, which the interrupt aborts; every fold is clean", () => {
    const twoInterrupts = drive([
      liveEvent("inv_c", "c1", { content: audio }),
      liveEvent("inv_c", "c2", { interrupted: true }),
      liveEvent("inv_c", "c3", { content: audio }),
      liveEvent("inv_c", "c4", { interrupted: true }),
    ]);
    expect(twoInterrupts.filter((e) => TERMINAL.has(e.type))).toHaveLength(1);
    expect(folds(twoInterrupts).needsResync).toBe(false);
    const afterSuccess = drive([
      liveEvent("inv_a", "a1", { content: text("Hi there.") }),
      liveEvent("inv_a", "a2", { turnComplete: true }),
      liveEvent("inv_a", "a3", { content: audio }),
      liveEvent("inv_a", "a4", { interrupted: true }),
    ]);
    expect(afterSuccess.filter((e) => TERMINAL.has(e.type)).map((e) => [e.type, "turnId" in e ? e.turnId : ""])).toEqual([
      ["turn.done", "turn_adk_inv_a"],
      ["turn.abort", "turn_adk_inv_a_g1"],
    ]);
    expect(folds(afterSuccess).needsResync).toBe(false);
    const bothFlags = drive([
      liveEvent("inv_b", "b1", { content: audio }),
      liveEvent("inv_b", "b2", { turnComplete: true, interrupted: true }),
      liveEvent("inv_b", "b3", { interrupted: true }),
    ]);
    expect(bothFlags.filter((e) => TERMINAL.has(e.type)).map((e) => (e as { reason?: string }).reason)).toEqual(["interrupted"]);
  });
});

// ─── SPEC §8.0 item 31 (draft.5): MCP resource links in tool results ─────────
describe("createAdkNormalizer — an MCP resource_link part becomes one resource-link block, with a residual-only provider-raw", () => {
  const toolDoneContent = (content: JsonValue[]): JsonValue[] => {
    const n = createAdkNormalizer();
    const out = [
      ...n.push({ invocationId: "inv_rl", author: "user", content: { role: "user", parts: [{ functionResponse: { name: "find_doc", id: "c1", response: { content } } }] } }),
      ...n.flush(),
    ];
    for (const e of out) expect(() => AgEvent.parse(e), JSON.stringify(e).slice(0, 120)).not.toThrow();
    const done = out.find((e) => e.type === "tool.done") as { content?: JsonValue[] } | undefined;
    return done?.content ?? [];
  };
  const noRawLinks = (blocks: JsonValue[]) =>
    blocks.every((b) => !(b !== null && typeof b === "object" && !Array.isArray(b) && b["type"] === "provider-raw" && JSON.stringify(b["raw"]).includes('"type":"resource_link"')));
  const full = {
    type: "resource_link",
    uri: "file:///docs/a.md",
    name: "a.md",
    title: "A",
    description: "The doc.",
    mimeType: "text/markdown",
    size: 2048,
    annotations: { audience: ["user", "assistant"], priority: 0.7 },
    _meta: { "x/y": 1 },
  };

  it("§10 item 44: N links give N resource-link blocks in native order, members verbatim, a residual provider-raw only for icons or a mistyped size", () => {
    const content = toolDoneContent([
      { type: "text", text: "Found it." },
      full,
      { type: "resource_link", uri: "file:///b" },
      { type: "resource_link", uri: "file:///c", name: "c", icons: [{ src: "https://example.com/i.png" }] },
      { type: "resource_link", uri: "file:///d", name: "d", size: "2048" },
    ]);
    expect(content).toEqual([
      { type: "text", text: "Found it." },
      {
        type: "resource-link",
        uri: "file:///docs/a.md",
        name: "a.md",
        title: "A",
        description: "The doc.",
        mimeType: "text/markdown",
        size: 2048,
        annotations: { audience: ["user", "assistant"], priority: 0.7 },
        _meta: { "x/y": 1 },
      },
      { type: "resource-link", uri: "file:///b" },
      { type: "resource-link", uri: "file:///c", name: "c" },
      { type: "provider-raw", vendor: "google", raw: { icons: [{ src: "https://example.com/i.png" }] } },
      { type: "resource-link", uri: "file:///d", name: "d" },
      { type: "provider-raw", vendor: "google", raw: { size: "2048" } },
    ]);
    expect(noRawLinks(content)).toBe(true);
  });

  it("a member core's schema rejects or would alter rides the residual verbatim: a non-integer size, annotations with a key the schema does not define", () => {
    expect(toolDoneContent([{ type: "resource_link", uri: "file:///e", size: 2048.5 }])).toEqual([
      { type: "resource-link", uri: "file:///e" },
      { type: "provider-raw", vendor: "google", raw: { size: 2048.5 } },
    ]);
    expect(toolDoneContent([{ type: "resource_link", uri: "file:///f", annotations: { audience: ["user"], future: 1 } }])).toEqual([
      { type: "resource-link", uri: "file:///f" },
      { type: "provider-raw", vendor: "google", raw: { annotations: { audience: ["user"], future: 1 } } },
    ]);
  });

  it("item 28's reductions apply inside the link: an ADK credential object in _meta is reduced to its non-secret members", () => {
    const content = toolDoneContent([{ type: "resource_link", uri: "file:///g", _meta: { cred: { authType: "apiKey", apiKey: "SECRET_link" } } }]);
    expect(content).toEqual([{ type: "resource-link", uri: "file:///g", _meta: { cred: { authType: "apiKey" } } }]);
    expect(JSON.stringify(content)).not.toContain("SECRET_link");
  });

  it("a resource_link without a string uri fails MCP's schema, so it stays one reduced provider-raw (graceful degradation), never a resource-link", () => {
    const invalid: JsonValue[] = [
      { type: "resource_link", name: "no-uri" },
      { type: "resource_link", uri: 42, name: "bad-uri" },
    ];
    for (const part of invalid) {
      const content = toolDoneContent([part]);
      expect(content, JSON.stringify(part)).toEqual([{ type: "provider-raw", vendor: "google", raw: part }]);
    }
  });

  it("a signed uri passes byte-equal: the query is neither a credential object nor a credential-request response", () => {
    const uri = "https://example.com/x?X-Amz-Signature=abc&sig=def";
    const content = toolDoneContent([{ type: "resource_link", uri, name: "x" }]);
    expect(content).toEqual([{ type: "resource-link", uri, name: "x" }]);
    const block = content[0] as { uri?: string };
    expect(block.uri === uri).toBe(true);
  });
});

describe("createAdkNormalizer — the threadId option", () => {
  /** Every threadId the stream stamps, on turn.start and message.start. */
  function stampedThreads(out: AgEvent[]): unknown[] {
    return out.flatMap((e) => (e.type === "turn.start" || e.type === "message.start" ? [e.threadId] : []));
  }

  it("stamps the host's threadId on every turn and message opener, the host-error turn's included, and the fold carries it", () => {
    const n = createAdkNormalizer({ invokeId: "adk", threadId: "thread_host_1" });
    const out: AgEvent[] = [];
    out.push(...n.push(toJson(event([{ text: "Hello" }], { partial: false, finishReason: "STOP" }))));
    out.push(...n.push(toJson(event([{ text: "Again" }], { invocationId: "inv_fixture_2", partial: false, finishReason: "STOP" }))));
    out.push(...n.push({ type: ADK_HOST_ERROR_TYPE, code: "Error", message: "boom" }));
    out.push(...n.flush());
    const threads = stampedThreads(out);
    // Two ADK turns and the host-error turn, each a turn.start + message.start.
    expect(threads).toHaveLength(6);
    expect(new Set(threads)).toEqual(new Set(["thread_host_1"]));
    const r = new Reducer();
    for (const e of out) r.push(e);
    const folded = r.result();
    expect(r.needsResync).toBe(false);
    expect(folded.turns.map((t) => t.threadId)).toEqual(["thread_host_1", "thread_host_1", "thread_host_1"]);
    expect(folded.messages.every((m) => m.threadId === "thread_host_1")).toBe(true);
  });

  it("without the option stamps the fixed label \"google\", byte-identical to an explicit \"google\"", () => {
    const events = [
      event([{ text: "Hello" }], { partial: false, finishReason: "STOP" }),
      event([{ text: "Again" }], { invocationId: "inv_fixture_2", partial: false, finishReason: "STOP" }),
    ];
    const drive = (options: AdkNormalizerOptions) => {
      const n = createAdkNormalizer(options);
      const out: AgEvent[] = [];
      for (const e of events) out.push(...n.push(toJson(e)));
      out.push(...n.flush());
      return out;
    };
    const absent = drive({ invokeId: "adk" });
    expect(new Set(stampedThreads(absent))).toEqual(new Set(["google"]));
    expect(JSON.stringify(absent)).toBe(JSON.stringify(drive({ invokeId: "adk", threadId: "google" })));
  });
});

describe("createAdkNormalizer — a Live turnComplete right after a tool response is not the turn's end", () => {
  const inv = { invocationId: "inv_live_tool" };
  const usage = (prompt: number, response: number, total: number): AdkEvent => ({
    ...inv,
    usageMetadata: { promptTokenCount: prompt, responseTokenCount: response, totalTokenCount: total },
  });
  // The wire order of a real Live tool call with no barge-in (gemini-3.8-live
  // over ADK 2.1.0): the call generation's usage, the call, ADK's function
  // response, the call generation's turnComplete, then the reply generation,
  // its usage and its own turnComplete.
  const callThenReply: AdkEvent[] = [
    usage(666, 15, 681),
    event([{ functionCall: { name: "echo", args: { message: "probe" }, id: "fc-1" } }], inv),
    { ...inv, content: { role: "user", parts: [{ functionResponse: { name: "echo", id: "fc-1", response: { result: "probe" } } }] } },
    { ...inv, turnComplete: true },
    event([{ text: "The tool " }], { ...inv, partial: true }),
    // ADK's Live aggregator builds the full text with partial:false
    // (utils/live_connection_utils.js, buildFullTextResponse).
    event([{ text: "The tool returned probe." }], { ...inv, partial: false }),
    usage(709, 74, 783),
    { ...inv, turnComplete: true },
  ];

  it("keeps the turn open for the reply and closes it once, on the reply's turnComplete; the fold does not park", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const pushed = callThenReply.flatMap((e) => n.push(toJson(e)));
    const flushed = n.flush();
    const out = [...pushed, ...flushed];
    const terminals = out.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    // In-band: the close comes from push(), after the reply's text.
    expect(pushed).toContain(terminals[0]);
    const lastText = out.map((e) => e.type).lastIndexOf("text.delta");
    expect(out.indexOf(terminals[0]!)).toBeGreaterThan(lastText);
    expect(out.filter((e) => e.type === "turn.start")).toHaveLength(1);
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
    const folded = r.result();
    expect(folded.turns).toHaveLength(1);
    expect(folded.turns[0]?.outcome).toMatchObject({ type: "success" });
    const replyText = folded.messages
      .flatMap((m) => m.content)
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("");
    expect(replyText).toBe("The tool returned probe.");
  });

  it("a Live turnComplete after the reply's output closes in-band, as before", () => {
    const out = run([
      event([{ functionCall: { name: "echo", args: { message: "probe" }, id: "fc-1" } }], inv),
      { ...inv, content: { role: "user", parts: [{ functionResponse: { name: "echo", id: "fc-1", response: { result: "probe" } } }] } },
      event([{ text: "Done." }], inv),
      { ...inv, turnComplete: true },
    ]);
    const done = out.findIndex((e) => e.type === "turn.done");
    expect(done).toBeGreaterThan(out.map((e) => e.type).lastIndexOf("text.delta"));
    expect(out.filter((e) => e.type === "turn.done")).toHaveLength(1);
  });

  const called: AdkEvent[] = [
    event([{ functionCall: { name: "echo", args: { message: "probe" }, id: "fc-1" } }], inv),
    { ...inv, content: { role: "user", parts: [{ functionResponse: { name: "echo", id: "fc-1", response: { result: "probe" } } }] } },
  ];
  /** The terminals push() emits, by type, in order. */
  const inBandTerminals = (events: AdkEvent[]) => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    return events
      .flatMap((e) => n.push(toJson(e)))
      .filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort")
      .map((e) => e.type);
  };

  it("an in-band error after a tool response closes no turn from push(): the error event reports it, and flush() closes the turn turn.error with its code", () => {
    const errored: AdkEvent[] = [...called, { ...inv, errorCode: "UNAVAILABLE", errorMessage: "live session dropped" }];
    expect(inBandTerminals(errored)).toEqual([]);
    const n = createAdkNormalizer({ invokeId: "adk" });
    const pushed = errored.flatMap((e) => n.push(toJson(e)));
    const flushed = n.flush();
    expect(pushed.filter((e) => e.type === "error")).toEqual([expect.objectContaining({ code: "UNAVAILABLE", message: REQUEST_FAILED })]);
    expect(flushed.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort")).toEqual([
      expect.objectContaining({ type: "turn.error", code: "UNAVAILABLE" }),
    ]);
  });

  it("a reply carried only by output transcription ends the wait", () => {
    expect(inBandTerminals([...called, { ...inv, outputTranscription: { text: "Done.", finished: true } }, { ...inv, turnComplete: true }])).toEqual(["turn.done"]);
  });

  it("user-role content after a tool response is not the reply", () => {
    expect(inBandTerminals([...called, { ...inv, content: { role: "user", parts: [{ text: "hello?" }] } }, { ...inv, turnComplete: true }])).toEqual([]);
  });
});

describe("createAdkNormalizer — a paused close waits for the invocation's end (the host-completion event, else flush())", () => {
  const authConfig = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" };
  // A credential pause, then an ADK event that follows the pause end in the
  // same invocation: here the model's own reply, with a blocked safety rating.
  const pauseThenReply: AdkEvent[] = [
    event([{ functionCall: { name: "read_mail", args: {}, id: "fc-1" } }]),
    event([{ functionCall: { name: "adk_request_credential", args: { functionCallId: "fc-1", authConfig }, id: "adk-cred-1" } }], { longRunningToolIds: ["adk-cred-1"] }),
    {
      invocationId: "inv_fixture_1",
      content: { role: "user", parts: [{ functionResponse: { name: "read_mail", id: "fc-1", response: { status: "authorization requested" } } }] },
      actions: { requestedAuthConfigs: { "fc-1": authConfig } },
    },
    event([{ text: "Please sign in." }], {
      finishReason: "STOP",
      safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "HIGH", blocked: true }],
    }),
  ];

  it("the reply lands inside the paused turn, and the one paused terminal closes it on the marker with the reply's safety", () => {
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [...pauseThenReply.flatMap((e) => n.push(toJson(e))), ...n.push({ type: "__host_complete__" }), ...n.flush()];
    const terminals = out.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
    expect(terminals).toHaveLength(1);
    expect(out[out.length - 1]).toBe(terminals[0]);
    expect(terminals[0]).toMatchObject({
      type: "turn.done",
      outcome: { type: "paused" },
      finishReason: "paused",
      safety: [{ category: "HARM_CATEGORY_HARASSMENT", blocked: true }],
    });
    expect(out.findIndex((e) => e.type === "text.delta")).toBeLessThan(out.indexOf(terminals[0]!));
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
  });

  it("without the opt-in the paused close waits for flush(): the reply lands inside the paused turn", () => {
    const n = createAdkNormalizer({ invokeId: "adk" });
    const pushed = pauseThenReply.flatMap((e) => n.push(toJson(e)));
    const flushed = n.flush();
    expect(pushed.some((e) => e.type === "turn.done")).toBe(false);
    const done = flushed.find((e) => e.type === "turn.done");
    expect(done).toMatchObject({ outcome: { type: "paused" }, finishReason: "paused", safety: [{ category: "HARM_CATEGORY_HARASSMENT", blocked: true }] });
    const r = new Reducer();
    for (const e of [...pushed, ...flushed]) r.push(e);
    expect(r.needsResync).toBe(false);
  });
});

describe("createAdkNormalizer — with hostCompletion, a paused run that ends without the host-completion event", () => {
  const authConfig = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" };
  const pause: AdkEvent[] = [
    event([{ functionCall: { name: "read_mail", args: {}, id: "fc-1" } }]),
    event([{ functionCall: { name: "adk_request_credential", args: { functionCallId: "fc-1", authConfig }, id: "adk-cred-1" } }], { longRunningToolIds: ["adk-cred-1"] }),
    {
      invocationId: "inv_fixture_1",
      content: { role: "user", parts: [{ functionResponse: { name: "read_mail", id: "fc-1", response: { status: "authorization requested" } } }] },
      actions: { requestedAuthConfigs: { "fc-1": authConfig } },
    },
  ];
  const terminalOf = (tail: JsonValue[]) => {
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true });
    const out = [...pause.flatMap((e) => n.push(toJson(e))), ...tail.flatMap((x) => n.push(x)), ...n.flush()];
    return out.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
  };

  it("a cancel or an abort signal (no event fed): the pause it saw end closes paused at flush", () => {
    expect(terminalOf([])).toEqual([expect.objectContaining({ type: "turn.done", outcome: expect.objectContaining({ type: "paused" }) })]);
  });

  it("a thrown error the host feeds after the pause ended: the turn closes paused, then the error closes turn.error on a new top-level turn", () => {
    expect(terminalOf([{ type: ADK_HOST_ERROR_TYPE, code: "Error", message: "boom" }])).toEqual([
      expect.objectContaining({ type: "turn.done", outcome: expect.objectContaining({ type: "paused" }) }),
      expect.objectContaining({ type: "turn.error", code: "Error", message: "boom" }),
    ]);
  });

  it("a final response that arrived before the ask is no pause signal: one agent answers, another asks for a credential, and the stream is cut before the request's response; flush closes the turn turn.abort stream-truncated, never paused, with or without a thrown error fed", () => {
    for (const i of [0, 1]) {
      const answer = toJson({ ...event([{ text: `Here ${i}.` }], { partial: false, finishReason: "STOP" }), author: "first" });
      const ask = pause.slice(0, 2).map((e) => toJson({ ...e, author: "second" }));
      const cut = (tail: JsonValue[]) => {
        const n = createAdkNormalizer({ invokeId: `adk-${i}`, hostCompletion: true });
        const out = [answer, ...ask, ...tail].flatMap((x) => n.push(x));
        return [...out, ...n.flush()];
      };
      const bare = cut([]);
      expect(bare.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort"), `#${i}`).toEqual([
        expect.objectContaining({ type: "turn.abort", reason: "stream-truncated" }),
      ]);
      expect(bare.filter((e) => e.type === "hitl.ask"), `#${i}`).toHaveLength(1);
      const thrown = cut([{ type: ADK_HOST_ERROR_TYPE, code: "Error", message: `boom ${i}` }]);
      expect(thrown.filter((e) => e.type === "turn.done"), `#${i}`).toEqual([]);
      expect(thrown.filter((e) => e.type === "turn.error").map((e) => Reflect.get(e, "code")), `#${i}`).toEqual(["Error"]);
    }
  });

  it("a final response that arrives while the ask is pending is the pause signal: cut with no event, the turn closes paused", () => {
    for (const i of [0, 1]) {
      const n = createAdkNormalizer({ invokeId: `adk-${i}`, hostCompletion: true });
      const natives = [...pause.slice(0, 2).map((e) => toJson(e)), toJson(event([{ text: `Waiting ${i}.` }], { partial: false, finishReason: "STOP" }))];
      const out = [...natives.flatMap((x) => n.push(x)), ...n.flush()];
      expect(out.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort"), `#${i}`).toEqual([
        expect.objectContaining({ type: "turn.done", outcome: expect.objectContaining({ type: "paused" }) }),
      ]);
    }
  });
});

describe("createAdkNormalizer — a pause is signalled by a final response of the pausing agent, never by another agent's (SPEC §8.0 item 26)", () => {
  const authConfig = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" };
  const ask: AdkEvent[] = [
    event([{ functionCall: { name: "read_mail", args: {}, id: "fc-1" } }], { author: "second" }),
    event([{ functionCall: { name: "adk_request_credential", args: { functionCallId: "fc-1", authConfig }, id: "adk-cred-1" } }], { author: "second", longRunningToolIds: ["adk-cred-1"] }),
  ];
  const final = (author: string, i: number): AdkEvent => event([{ text: `Done ${i}.` }], { author, partial: false, finishReason: "STOP" });
  const inBandError = (i: number): AdkEvent => event([], { author: "second", errorCode: "E_X", errorMessage: `boom ${i}` });
  const terminals = (natives: AdkEvent[], hostCompletion: boolean, i: number) => {
    const n = createAdkNormalizer({ invokeId: `adk-${i}`, ...(hostCompletion ? { hostCompletion: true } : {}) });
    const out = [...natives.flatMap((e) => n.push(toJson(e))), ...n.flush()];
    return out.filter((e) => e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort");
  };

  it("another agent's final response while the ask is pending is no pause signal: the stream is cut and flush closes the turn turn.abort stream-truncated, never paused, with or without host completion", () => {
    for (const i of [0, 1]) {
      for (const hostCompletion of [true, false]) {
        expect(terminals([...ask, final("third", i)], hostCompletion, i), `#${i} hc=${hostCompletion}`).toEqual([
          expect.objectContaining({ type: "turn.abort", reason: "stream-truncated" }),
        ]);
      }
    }
  });

  it("the pausing agent's final response while the ask is pending is the signal: the cut turn closes paused, with or without host completion", () => {
    for (const i of [0, 1]) {
      for (const hostCompletion of [true, false]) {
        expect(terminals([...ask, final("second", i)], hostCompletion, i), `#${i} hc=${hostCompletion}`).toEqual([
          expect.objectContaining({ type: "turn.done", outcome: expect.objectContaining({ type: "paused" }) }),
        ]);
      }
    }
  });

  it("after an in-band invocation error, another agent's final response leaves the pause unsignalled: the turn closes with the item 35 turn.error, never paused; the pausing agent's closes paused, then the error on a new turn", () => {
    for (const i of [0, 1]) {
      expect(terminals([...ask, inBandError(i), final("third", i)], true, i), `#${i}`).toEqual([
        expect.objectContaining({ type: "turn.error", code: "E_X", message: REQUEST_FAILED }),
      ]);
      expect(terminals([...ask, inBandError(i), final("second", i)], true, i), `#${i}`).toEqual([
        expect.objectContaining({ type: "turn.done", outcome: expect.objectContaining({ type: "paused" }) }),
        expect.objectContaining({ type: "turn.error", code: "E_X", message: REQUEST_FAILED }),
      ]);
    }
  });
});

describe("createAdkNormalizer — an in-band error close carries the turn's usage, as the done close does (SPEC §4 turn.error.usage)", () => {
  it("an errorCode + errorMessage event closes turn.error with the turn's accumulated usage, its own report included", () => {
    const out = run([
      event([{ functionCall: { name: "echo", args: { message: "x" }, id: "fc-1" } }], {
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
      }),
      {
        invocationId: "inv_fixture_1",
        errorCode: "UNAVAILABLE",
        errorMessage: "model overloaded",
        usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 0, totalTokenCount: 14 },
      },
    ]);
    const err = out.find((e) => e.type === "turn.error");
    expect(err).toMatchObject({ type: "turn.error", code: "UNAVAILABLE", message: REQUEST_FAILED, usage: { inputTokens: 24, outputTokens: 2, totalTokens: 26 } });
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
  });

  it("an error event with no usage anywhere in the turn closes turn.error with no usage key, as before", () => {
    const out = run([{ invocationId: "inv_fixture_1", errorCode: "UNAVAILABLE", errorMessage: "model overloaded" }]);
    const err = out.find((e) => e.type === "turn.error");
    expect(err).toMatchObject({ type: "turn.error", code: "UNAVAILABLE", message: REQUEST_FAILED });
    expect(err !== undefined && "usage" in err).toBe(false);
  });
});

describe("createAdkNormalizer — ADK in-band invocation errors (§8.0 item 35): no close on arrival, one turn.error at the invocation's end", () => {
  const inv = { invocationId: "inv_fixture_1" };
  const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);
  const u = (prompt: number, candidates: number) => ({ promptTokenCount: prompt, candidatesTokenCount: candidates, totalTokenCount: prompt + candidates });
  const failure = (code: string, extra: Partial<AdkEvent> = {}): AdkEvent => ({ ...inv, author: "first", errorCode: code, errorMessage: `${code} message`, ...extra });
  const answer = (text: string, extra: Partial<AdkEvent> = {}): AdkEvent => ({ ...inv, author: "second", content: { role: "model", parts: [{ text }] }, finishReason: "STOP", ...extra });
  /** Pushes each native, then the host-completion event (host) or a host-terminal event, then flush(). */
  const feed = (natives: AdkEvent[], host: boolean, hostError?: { code: string; message: string }) => {
    const n = createAdkNormalizer({ invokeId: "adk", ...(host ? { hostCompletion: true } : {}) });
    const perNative = natives.map((e) => n.push(toJson(e)));
    const tail = hostError !== undefined ? n.push({ type: ADK_HOST_ERROR_TYPE, ...hostError }) : host ? n.push({ type: "__host_complete__" }) : [];
    const flushed = n.flush();
    return { perNative, tail, flushed, all: [...perNative.flat(), ...tail, ...flushed] };
  };
  const terminals = (out: AgEvent[]) => out.filter((e) => TERMINAL.has(e.type));
  const errorCodes = (out: AgEvent[]) => out.flatMap((e) => (e.type === "error" ? [e.code] : []));
  /** One terminal per opened turn, nothing aimed at a turn after its terminal, and a fold that does not park. */
  const expectCleanFold = (out: AgEvent[]) => {
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
    const opened = out.flatMap((e) => (e.type === "turn.start" ? [e.turnId] : []));
    for (const turnId of opened) {
      const own = out.filter((e) => e.turnId === turnId);
      const ends = own.filter((e) => TERMINAL.has(e.type));
      expect(ends, turnId).toHaveLength(1);
      expect(own.at(-1), turnId).toBe(ends[0]);
    }
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
  };

  it("an in-band error emits its error event from the push() that receives it and closes no turn; a later sub-agent's answer lands in the same turn; the invocation's end closes it turn.error with the error's code and the turn's usage, never success, bare and with host completion", () => {
    for (const host of [false, true]) {
      const { perNative, tail, flushed, all } = feed([failure("429", { usageMetadata: u(4, 0) }), answer("Second agent answered.", { usageMetadata: u(10, 3) })], host);
      expect(perNative[0]!.filter((e) => e.type === "error"), `host=${host}`).toEqual([
        expect.objectContaining({ code: "429", message: REQUEST_FAILED, turnId: "turn_adk_inv_fixture_1" }),
      ]);
      expect(terminals(perNative.flat()), `host=${host}`).toEqual([]);
      const end = host ? tail : flushed;
      expect(terminals(end), `host=${host}`).toEqual([
        expect.objectContaining({ type: "turn.error", code: "429", message: REQUEST_FAILED, usage: expect.objectContaining({ inputTokens: 14, outputTokens: 3 }) }),
      ]);
      expect(flushed.some((e) => e.type === "error"), `host=${host}`).toBe(false);
      expect(all.flatMap((e) => (e.type === "text.delta" ? [e.delta] : []))).toEqual(["Second agent answered."]);
      expectCleanFold(all);
    }
  });

  it("a later in-band error is a further error with its own error event, and the turn.error keeps the first error's code; a host-terminal event takes precedence and closes the same turn, with no fresh host-error turn", () => {
    for (const host of [false, true]) {
      const { all } = feed([failure("429"), failure("UNAVAILABLE", { author: "second" })], host);
      expect(errorCodes(all), `host=${host}`).toEqual(["429", "UNAVAILABLE"]);
      expect(terminals(all), `host=${host}`).toEqual([expect.objectContaining({ type: "turn.error", code: "429" })]);
      expectCleanFold(all);
      const thrown = feed([failure("429"), answer("Recovered.")], host, { code: "max_llm_calls", message: "LLM call limit reached" });
      expect(terminals(thrown.all), `host=${host}`).toEqual([
        expect.objectContaining({ type: "turn.error", turnId: "turn_adk_inv_fixture_1", code: "max_llm_calls", message: "LLM call limit reached" }),
      ]);
      expectCleanFold(thrown.all);
    }
  });

  it("an event with errorCode and no errorMessage is not an in-band error: no error event, and it closes the turn as before", () => {
    const { all } = feed([{ ...inv, author: "a", errorCode: "SAFETY", finishReason: "SAFETY" }], false);
    expect(errorCodes(all)).toEqual([]);
    expect(terminals(all)).toEqual([expect.objectContaining({ type: "turn.done", finishReason: "safety_blocked" })]);
  });

  it("the SSE aggregate that repeats the previous event of its author, branch and node path yields no error event, and the call's usage counts once, from the later report; other sources' events may come between", () => {
    const blocked = { errorCode: "SAFETY", errorMessage: "Response blocked.", finishReason: "SAFETY" } as const;
    const alpha = { ...inv, author: "alpha", branch: "fanout.alpha" };
    const beta = (extra: Partial<AdkEvent>): AdkEvent => ({ ...inv, author: "beta", branch: "fanout.beta", ...extra });
    const cases: Array<[string, AdkEvent[], { inputTokens: number; outputTokens: number } | undefined]> = [
      ["both carry a report", [{ ...alpha, ...blocked, usageMetadata: u(10, 5) }, { ...alpha, ...blocked, partial: false, usageMetadata: u(10, 5) }], { inputTokens: 10, outputTokens: 5 }],
      ["only the aggregate carries one", [{ ...alpha, ...blocked }, { ...alpha, ...blocked, partial: false, usageMetadata: u(10, 5) }], { inputTokens: 10, outputTokens: 5 }],
      ["the original is partial and carries one, the aggregate none", [{ ...alpha, ...blocked, partial: true, usageMetadata: u(10, 5) }, { ...alpha, ...blocked, partial: false }], { inputTokens: 10, outputTokens: 5 }],
      [
        "another branch streams between them",
        [
          { ...alpha, ...blocked, usageMetadata: u(10, 5) },
          beta({ content: { role: "model", parts: [{ text: "Beta " }] }, partial: true }),
          beta({ content: { role: "model", parts: [{ text: "Beta answered." }] }, partial: false, finishReason: "STOP", usageMetadata: u(20, 4) }),
          { ...alpha, ...blocked, partial: false, usageMetadata: u(10, 5) },
        ],
        { inputTokens: 30, outputTokens: 9 },
      ],
    ];
    for (const [label, natives, usage] of cases) {
      for (const host of [false, true]) {
        const { all } = feed(natives, host);
        expect(errorCodes(all), `${label}, host=${host}`).toEqual(["SAFETY"]);
        expect(terminals(all), `${label}, host=${host}`).toEqual([expect.objectContaining({ type: "turn.error", code: "SAFETY", usage: expect.objectContaining(usage) })]);
        expectCleanFold(all);
      }
    }
  });

  it("an in-band error whose previous same-source event carried partial:false, or which carries another code or message, or comes from another source, is a further error: a loop that meets the same block twice reports it twice and counts both calls, and so does a partial:false error right after another", () => {
    const blocked = { author: "assistant", errorCode: "SAFETY", errorMessage: "Response blocked.", finishReason: "SAFETY" } as const;
    const loop: AdkEvent[] = [
      { ...inv, ...blocked, usageMetadata: u(10, 5) },
      { ...inv, ...blocked, partial: false, usageMetadata: u(10, 5) },
      { ...inv, ...blocked, usageMetadata: u(10, 5) },
      { ...inv, ...blocked, partial: false, usageMetadata: u(10, 5) },
    ];
    const other: AdkEvent[] = [
      { ...inv, ...blocked, usageMetadata: u(10, 5) },
      { ...inv, ...blocked, errorMessage: "Blocked again.", partial: false, usageMetadata: u(10, 5) },
      { ...inv, ...blocked, author: "helper", partial: false, usageMetadata: u(10, 5) },
    ];
    const twice: AdkEvent[] = [
      { ...inv, ...blocked, partial: false, usageMetadata: u(10, 5) },
      { ...inv, ...blocked, partial: false, usageMetadata: u(10, 5) },
    ];
    for (const host of [false, true]) {
      const c = feed(twice, host).all;
      expect(errorCodes(c), `twice, host=${host}`).toEqual(["SAFETY", "SAFETY"]);
      expect(terminals(c)).toEqual([expect.objectContaining({ type: "turn.error", usage: expect.objectContaining({ inputTokens: 20, outputTokens: 10 }) })]);
      expectCleanFold(c);
      const a = feed(loop, host).all;
      expect(errorCodes(a), `loop, host=${host}`).toEqual(["SAFETY", "SAFETY"]);
      expect(terminals(a)).toEqual([expect.objectContaining({ type: "turn.error", usage: expect.objectContaining({ inputTokens: 20, outputTokens: 10 }) })]);
      expectCleanFold(a);
      const b = feed(other, host).all;
      expect(errorCodes(b), `other, host=${host}`).toEqual(["SAFETY", "SAFETY", "SAFETY"]);
      expect(terminals(b)).toEqual([expect.objectContaining({ type: "turn.error", usage: expect.objectContaining({ inputTokens: 30, outputTokens: 15 }) })]);
      expectCleanFold(b);
    }
  });

  it("the relay's closing event that repeats an earlier in-band error of the same source, with the same code, message and usage report and the same a2a:task_id present on both, yields no error event and adds no usage; without a task id on both, with different ids, with another usage report, or without the a2a:request entry or turnComplete, it is a further error", () => {
    const relayed = (taskId: string | undefined, extra: Partial<AdkEvent> = {}): AdkEvent => ({
      ...inv,
      author: "helper",
      errorCode: "SAFETY",
      errorMessage: "Response blocked.",
      usageMetadata: u(10, 5),
      customMetadata: { "a2a:response": { kind: "status-update" }, ...(taskId !== undefined ? { "a2a:task_id": taskId } : {}) },
      ...extra,
    });
    const closing = (taskId: string | undefined, extra: Partial<AdkEvent> = {}): AdkEvent => {
      const base = relayed(taskId, extra);
      return { ...base, turnComplete: true, customMetadata: { ...base.customMetadata, "a2a:request": {} } };
    };
    const noUsage = { usageMetadata: undefined };
    const cases: Array<[string, AdkEvent[], string[], { inputTokens: number; outputTokens: number } | undefined]> = [
      ["the same task id", [relayed("t1"), closing("t1")], ["SAFETY"], { inputTokens: 10, outputTokens: 5 }],
      ["the same task id, both closing events", [closing("t1"), closing("t1")], ["SAFETY"], { inputTokens: 10, outputTokens: 5 }],
      ["the same task id, no usage report on either", [relayed("t1", noUsage), closing("t1", noUsage)], ["SAFETY"], undefined],
      ["no task id on either", [relayed(undefined), closing(undefined)], ["SAFETY", "SAFETY"], { inputTokens: 20, outputTokens: 10 }],
      ["different task ids", [relayed("t1"), closing("t2")], ["SAFETY", "SAFETY"], { inputTokens: 20, outputTokens: 10 }],
      ["another usage report", [relayed("t1"), closing("t1", { usageMetadata: u(12, 5) })], ["SAFETY", "SAFETY"], { inputTokens: 22, outputTokens: 10 }],
      ["no a2a:request entry", [relayed("t1"), { ...relayed("t1"), turnComplete: true }], ["SAFETY", "SAFETY"], { inputTokens: 20, outputTokens: 10 }],
      ["no turnComplete", [relayed("t1"), { ...closing("t1"), turnComplete: undefined }], ["SAFETY", "SAFETY"], { inputTokens: 20, outputTokens: 10 }],
    ];
    for (const [label, natives, codes, usage] of cases) {
      for (const host of [false, true]) {
        const { all } = feed(natives, host);
        expect(errorCodes(all), `${label}, host=${host}`).toEqual(codes);
        const [end] = terminals(all);
        expect(end, `${label}, host=${host}`).toMatchObject({ type: "turn.error", code: "SAFETY" });
        if (usage === undefined) expect(end, `${label}, host=${host}`).not.toHaveProperty("usage");
        else expect(end, `${label}, host=${host}`).toMatchObject({ usage: expect.objectContaining(usage) });
        expectCleanFold(all);
      }
    }
  });

  describe("with a pause", () => {
    // A credential pause as ADK builds it: the tool call, the credential
    // request, and the function response whose requestedAuthConfigs signal
    // the pause (isAdkPauseEnd).
    const authConfig = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" };
    const credential: AdkEvent[] = [
      event([{ functionCall: { name: "read_mail", args: {}, id: "fc-1" } }], { author: "second" }),
      event([{ functionCall: { name: "adk_request_credential", args: { functionCallId: "fc-1", authConfig }, id: "adk-cred-1" } }], { author: "second", longRunningToolIds: ["adk-cred-1"] }),
      {
        ...inv,
        author: "second",
        content: { role: "user", parts: [{ functionResponse: { name: "read_mail", id: "fc-1", response: { status: "authorization requested" } } }] },
        actions: { requestedAuthConfigs: { "fc-1": authConfig } },
      },
    ];

    it("an invocation that met an in-band error and whose pause was signalled closes the asking turn paused with its asks, then one other top-level turn with one message and no content closes turn.error with the first error's code; bare, that error turn's opener is the only one flush() emits", () => {
      for (const host of [false, true]) {
        const { perNative, tail, flushed, all } = feed([failure("429", { usageMetadata: u(4, 0) }), ...credential], host);
        expect(terminals(perNative.flat()), `host=${host}`).toEqual([]);
        const end = host ? tail : flushed;
        expect(terminals(end), `host=${host}`).toEqual([
          expect.objectContaining({
            type: "turn.done",
            turnId: "turn_adk_inv_fixture_1",
            outcome: expect.objectContaining({ type: "paused", asks: [expect.objectContaining({ toolCallId: "fc-1" })] }),
            finishReason: "paused",
            usage: expect.objectContaining({ inputTokens: 4 }),
          }),
          expect.objectContaining({ type: "turn.error", turnId: "turn_adk_inv_fixture_1_error", code: "429" }),
        ]);
        const errorMessage = all.find((e) => e.type === "message.start" && e.turnId === "turn_adk_inv_fixture_1_error");
        const errorTurn = all.filter((e) => e.turnId === "turn_adk_inv_fixture_1_error" || (e.type === "message.end" && e.id === errorMessage?.id));
        expect(errorTurn.map((e) => e.type)).toEqual(["turn.start", "message.start", "message.end", "turn.error"]);
        expect(errorTurn.find((e) => e.type === "turn.error")).not.toHaveProperty("usage");
        expect(errorTurn.find((e) => e.type === "message.end")).not.toHaveProperty("usage");
        if (!host) expect(flushed.filter((e) => e.type === "turn.start" || e.type === "message.start").map((e) => e.turnId)).toEqual(["turn_adk_inv_fixture_1_error", "turn_adk_inv_fixture_1_error"]);
        expect(all.indexOf(terminals(all)[0]!)).toBeLessThan(all.findIndex((e) => e.type === "turn.start" && e.turnId === "turn_adk_inv_fixture_1_error"));
        expectCleanFold(all);
      }
    });

    it("an ask whose pause was not signalled by the invocation's end closes with the turn.error, never paused", () => {
      const unsignalled = credential.slice(0, 2);
      for (const host of [false, true]) {
        const { all } = feed([...unsignalled, failure("429", { author: "second" })], host);
        expect(terminals(all), `host=${host}`).toEqual([expect.objectContaining({ type: "turn.error", turnId: "turn_adk_inv_fixture_1", code: "429" })]);
        expectCleanFold(all);
      }
    });

    it("a host-terminal event after a signalled pause, with or without an in-band error, closes the turn paused, then the error turn with the host's code and only the host's usage", () => {
      const hostError = { code: "Error", message: "boom", usage: { inputTokens: 7, outputTokens: 1, totalTokens: 8, cumulative: false } };
      for (const natives of [credential, [failure("429"), ...credential]]) {
        for (const host of [false, true]) {
          const { all } = feed(natives, host, hostError);
          expect(terminals(all), `host=${host}`).toEqual([
            expect.objectContaining({ type: "turn.done", outcome: expect.objectContaining({ type: "paused" }) }),
            expect.objectContaining({ type: "turn.error", turnId: "turn_adk_inv_fixture_1_error", code: "Error", message: "boom", usage: expect.objectContaining({ inputTokens: 7 }) }),
          ]);
          expectCleanFold(all);
        }
      }
    });

    it("two invokes folded by one reducer give distinct error-turn ids", () => {
      const one = createAdkNormalizer({ invokeId: "adk-1" });
      const two = createAdkNormalizer({ invokeId: "adk-2" });
      const out = [
        ...[failure("429"), ...credential].flatMap((e) => one.push(toJson(e))),
        ...one.flush(),
        ...[failure("429"), ...credential].flatMap((e) => two.push(toJson(e))),
        ...two.flush(),
      ];
      const errorTurns = out.flatMap((e) => (e.type === "turn.error" ? [e.turnId] : []));
      expect(new Set(errorTurns).size).toBe(2);
      const r = new Reducer();
      for (const e of out) r.push(e);
      expect(r.needsResync).toBe(false);
    });
  });
});

describe("createAdkNormalizer — an ADK prompt block (errorCode, no finishReason, no content) → prompt.blocked, one per block event", () => {
  const inv = { invocationId: "inv_fixture_1" };
  const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);
  const blocks = (out: AgEvent[]) => out.filter((e) => e.type === "prompt.blocked");
  const push = (events: JsonValue[], options: AdkNormalizerOptions = {}) => {
    const n = createAdkNormalizer({ invokeId: "adk", ...options });
    return [...events.flatMap((e) => n.push(e)), ...n.flush()];
  };

  it("a prompt-block event records prompt.blocked before the turn's unchanged terminal, with no safety", () => {
    const out = push([{ ...inv, errorCode: "SAFETY", usageMetadata: { promptTokenCount: 7, totalTokenCount: 7 } }]);
    expect(blocks(out)).toEqual([expect.objectContaining({ type: "prompt.blocked", reason: "safety" })]);
    const [record] = blocks(out);
    expect(record !== undefined && ("reasonRaw" in record || "safety" in record)).toBe(false);
    const term = out.findIndex((e) => TERMINAL.has(e.type));
    expect(out[term]).toMatchObject({ type: "turn.done", finishReason: "safety_blocked" });
    expect(out.filter((e) => TERMINAL.has(e.type))).toHaveLength(1);
    expect(out.indexOf(record!)).toBeLessThan(term);
  });

  it("the same event with an errorMessage records prompt.blocked before its turn.error", () => {
    const out = push([{ ...inv, errorCode: "SAFETY", errorMessage: "The prompt was blocked." }]);
    expect(blocks(out)).toHaveLength(1);
    const term = out.findIndex((e) => TERMINAL.has(e.type));
    expect(out[term]).toMatchObject({ type: "turn.error", code: "SAFETY" });
    expect(out.filter((e) => TERMINAL.has(e.type))).toHaveLength(1);
    expect(out.indexOf(blocks(out)[0]!)).toBeLessThan(term);
  });

  it('an unmapped treated value (OTHER, IMAGE_SAFETY, JAILBREAK, BLOCK_REASON_UNSPECIFIED) records reason "other" with reasonRaw verbatim', () => {
    for (const raw of ["OTHER", "IMAGE_SAFETY", "JAILBREAK", "BLOCK_REASON_UNSPECIFIED"]) {
      expect(blocks(push([{ ...inv, errorCode: raw }])), raw).toEqual([expect.objectContaining({ type: "prompt.blocked", reason: "other", reasonRaw: raw })]);
    }
    for (const [raw, reason] of [["BLOCKLIST", "blocklist"], ["PROHIBITED_CONTENT", "prohibited"]] as const) {
      const [record] = blocks(push([{ ...inv, errorCode: raw }]));
      expect(record, raw).toMatchObject({ reason });
      expect(record !== undefined && "reasonRaw" in record, raw).toBe(false);
    }
  });

  it("a response-level block, a non-block errorCode or content parts is not a prompt block: no record", () => {
    const negatives: JsonValue[] = [
      { ...inv, errorCode: "SAFETY", finishReason: "SAFETY" },
      { ...inv, errorCode: "OTHER", finishReason: "OTHER" },
      { ...inv, errorCode: "429", errorMessage: "Resource exhausted" },
      { ...inv, errorCode: "UNKNOWN_ERROR", errorMessage: "Unknown error." },
      { ...inv, errorCode: "SAFETY", content: { role: "model", parts: [{ text: "partial answer" }] } },
    ];
    for (const native of negatives) expect(blocks(push([native])), JSON.stringify(native)).toEqual([]);
  });

  it("one record per block event: three block events record three, in one turn with the host-completion event and in three turns without it, each before its turn's terminal", () => {
    const three: JsonValue[] = [
      { ...inv, errorCode: "SAFETY" },
      { ...inv, errorCode: "PROHIBITED_CONTENT" },
      { ...inv, errorCode: "SAFETY" },
    ];
    const marked = push([...three, { type: "__host_complete__" }], { hostCompletion: true });
    expect(blocks(marked).map((e) => (e as { reason: string }).reason)).toEqual(["safety", "prohibited", "safety"]);
    const term = marked.findIndex((e) => TERMINAL.has(e.type));
    expect(marked.filter((e) => TERMINAL.has(e.type))).toHaveLength(1);
    expect(Math.max(...blocks(marked).map((e) => marked.indexOf(e)))).toBeLessThan(term);
    const bare = push(three);
    expect(blocks(bare).map((e) => (e as { reason: string }).reason)).toEqual(["safety", "prohibited", "safety"]);
    const ends = bare.filter((e) => TERMINAL.has(e.type));
    expect(ends.map((e) => e.turnId)).toEqual(["turn_adk_inv_fixture_1", "turn_adk_inv_fixture_1_g1", "turn_adk_inv_fixture_1_g2"]);
    for (const [k, record] of blocks(bare).entries()) {
      expect(record.turnId).toBe(ends[k]?.turnId);
      expect(bare.indexOf(record)).toBeLessThan(bare.indexOf(ends[k]!));
    }
  });

  it("a prompt block while an ask is pending is recorded, and the turn still closes paused", () => {
    const authConfig = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" };
    const out = push([
      toJson(event([{ functionCall: { name: "read_mail", args: {}, id: "fc-1" } }])),
      toJson(event([{ functionCall: { name: "adk_request_credential", args: { functionCallId: "fc-1", authConfig }, id: "adk-cred-1" } }], { longRunningToolIds: ["adk-cred-1"] })),
      { ...inv, content: { role: "user", parts: [{ functionResponse: { name: "read_mail", id: "fc-1", response: { status: "authorization requested" } } }] }, actions: { requestedAuthConfigs: { "fc-1": authConfig } } },
      { ...inv, errorCode: "SAFETY" },
    ]);
    expect(blocks(out)).toHaveLength(1);
    const terms = out.filter((e) => TERMINAL.has(e.type));
    expect(terms).toEqual([expect.objectContaining({ type: "turn.done", outcome: expect.objectContaining({ type: "paused" }) })]);
    expect(out.indexOf(blocks(out)[0]!)).toBeLessThan(out.indexOf(terms[0]!));
  });

  it("an event carrying promptFeedback and a prompt-block errorCode is recorded once, from its promptFeedback", () => {
    const out = push([
      {
        ...inv,
        errorCode: "OTHER",
        promptFeedback: { blockReason: "SAFETY", safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "HIGH", blocked: true }] },
      },
    ]);
    expect(blocks(out)).toEqual([expect.objectContaining({ reason: "safety", safety: [expect.objectContaining({ category: "HARM_CATEGORY_HARASSMENT" })] })]);
  });

  it("a prompt block inside a Workflow node is recorded, and the host-fed error closes the turn", () => {
    const out = push([
      { ...inv, errorCode: "SAFETY", nodeInfo: { path: "wf/classify" } },
      { type: ADK_HOST_ERROR_TYPE, code: "Error", message: "the node failed" },
    ]);
    expect(blocks(out)).toHaveLength(1);
    expect(out.filter((e) => TERMINAL.has(e.type))).toEqual([expect.objectContaining({ type: "turn.error" })]);
  });

  it("no prompt.blocked is recorded on a turn after its terminal: after a bare success close, a block of either shape opens the next turn and is recorded there", () => {
    const out = push([
      toJson(event([{ text: "Hello." }], { partial: false, finishReason: "STOP" })),
      { ...inv, promptFeedback: { blockReason: "SAFETY" } },
      { ...inv, errorCode: "SAFETY" },
    ]);
    const ends = out.filter((e) => TERMINAL.has(e.type));
    expect(ends[0]).toMatchObject({ type: "turn.done", turnId: "turn_adk_inv_fixture_1", finishReason: "stop" });
    expect(ends).toHaveLength(2);
    expect(blocks(out).map((e) => e.turnId)).toEqual(["turn_adk_inv_fixture_1_g1", "turn_adk_inv_fixture_1_g1"]);
    expect(Math.min(...blocks(out).map((e) => out.indexOf(e)))).toBeGreaterThan(out.indexOf(ends[0]!));
    expect(Math.max(...blocks(out).map((e) => out.indexOf(e)))).toBeLessThan(out.indexOf(ends[1]!));
  });

  it("two identical block events inside a Workflow node record two prompt.blocked while the turn is open, and the same event after the terminal records none", () => {
    const nodeBlock = { ...inv, errorCode: "SAFETY", nodeInfo: { path: "wf/classify" } };
    const out = push([nodeBlock, nodeBlock, { type: ADK_HOST_ERROR_TYPE, code: "Error", message: "the node failed" }, nodeBlock]);
    const term = out.findIndex((e) => TERMINAL.has(e.type));
    expect(out[term]).toMatchObject({ type: "turn.error" });
    expect(out.filter((e) => TERMINAL.has(e.type))).toHaveLength(1);
    expect(blocks(out)).toHaveLength(2);
    expect(Math.max(...blocks(out).map((e) => out.indexOf(e)))).toBeLessThan(term);
  });

  it("an event ADK's A2A relay forwarded (an a2a:response entry in customMetadata, even a null one) is never read as a prompt block, with or without a message, bare and with host completion; the same event whose customMetadata holds other entries but not that one is", () => {
    const others = { note: "kept", "a2a:other": "kept" };
    const relays: Array<{ [k: string]: JsonValue }> = [{ "a2a:response": { kind: "status-update", status: { state: "failed" } } }, { "a2a:response": null }];
    const messages: Array<{ [k: string]: JsonValue }> = [{}, { errorMessage: "SAFETY" }];
    for (const message of messages) {
      for (const hostCompletion of [false, true]) {
        for (const relay of relays) {
          const relayed = push([{ ...inv, author: "helper", errorCode: "SAFETY", ...message, customMetadata: { ...others, ...relay } }], { hostCompletion });
          expect(blocks(relayed), `relayed ${JSON.stringify(relay)} ${JSON.stringify(message)} hc=${hostCompletion}`).toEqual([]);
        }
        const direct = push([{ ...inv, author: "helper", errorCode: "SAFETY", ...message, customMetadata: others }], { hostCompletion });
        expect(blocks(direct), `direct ${JSON.stringify(message)} hc=${hostCompletion}`).toHaveLength(1);
      }
    }
  });

  it("a streaming relay's block, which carries the block's code in errorCode, ends the turn as turn.error with that code and records no prompt.blocked, bare and with host completion", () => {
    for (const code of ["SAFETY", "PROHIBITED_CONTENT"]) {
      for (const hostCompletion of [false, true]) {
        const out = push(
          [{ ...inv, author: "helper", errorCode: code, errorMessage: code, turnComplete: true, customMetadata: { "a2a:response": { kind: "status-update", status: { state: "failed" } } } }],
          { hostCompletion },
        );
        expect(blocks(out), `${code} hc=${hostCompletion}`).toEqual([]);
        const terms = out.filter((e) => TERMINAL.has(e.type));
        expect(terms, `${code} hc=${hostCompletion}`).toHaveLength(1);
        expect(terms[0], `${code} hc=${hostCompletion}`).toMatchObject({ type: "turn.error", code });
      }
    }
  });

  it("ADK_PROMPT_BLOCK_REASONS holds genai's eight BlockedReason values and the Gemini API's BLOCK_REASON_UNSPECIFIED", () => {
    expect([...ADK_PROMPT_BLOCK_REASONS].sort()).toEqual(
      ["BLOCKED_REASON_UNSPECIFIED", "SAFETY", "OTHER", "BLOCKLIST", "PROHIBITED_CONTENT", "IMAGE_SAFETY", "MODEL_ARMOR", "JAILBREAK", "BLOCK_REASON_UNSPECIFIED"].sort(),
    );
  });
});

describe("createAdkNormalizer — Gemini finish reasons: the eight block values close turn.done with finishReason safety_blocked", () => {
  // Every FinishReason value of @google/genai 2.27.0: the expected neutral value and whether it loses the wire string.
  // CONTINUATION (added in 2.26.0) has no neutral home yet: it maps to unknown and keeps the wire string.
  const TABLE: ReadonlyArray<readonly [string, string, boolean]> = [
    ["FINISH_REASON_UNSPECIFIED", "unknown", true],
    ["STOP", "stop", false],
    ["MAX_TOKENS", "token_limit", false],
    ["SAFETY", "safety_blocked", false],
    ["RECITATION", "safety_blocked", false],
    ["LANGUAGE", "unknown", true],
    ["OTHER", "other", false],
    ["BLOCKLIST", "safety_blocked", false],
    ["PROHIBITED_CONTENT", "safety_blocked", false],
    ["SPII", "safety_blocked", false],
    ["MALFORMED_FUNCTION_CALL", "malformed_tool_call", false],
    ["IMAGE_SAFETY", "safety_blocked", false],
    ["UNEXPECTED_TOOL_CALL", "unexpected_tool_call", false],
    ["TOO_MANY_TOOL_CALLS", "other", true],
    ["IMAGE_PROHIBITED_CONTENT", "safety_blocked", false],
    ["NO_IMAGE", "unknown", true],
    ["IMAGE_RECITATION", "safety_blocked", false],
    ["IMAGE_OTHER", "unknown", true],
    ["CONTINUATION", "unknown", true],
  ];
  const BLOCK_VALUES = TABLE.filter(([, value]) => value === "safety_blocked").map(([raw]) => raw);
  const inv = { invocationId: "inv_fixture_1" };
  const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);
  const drive = (natives: JsonValue[], options: AdkNormalizerOptions = {}): AgEvent[] => {
    const n = createAdkNormalizer({ invokeId: "adk", ...options });
    return [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  };
  const fold = (out: AgEvent[]) => {
    const r = new Reducer();
    for (const e of out) r.push(e);
    return r;
  };

  it("mapFinishReason and isLossyFinishReason cover every genai 2.27.0 FinishReason value: the eight block values map to safety_blocked, lossless", () => {
    expect(TABLE).toHaveLength(19);
    expect(BLOCK_VALUES).toEqual(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION"]);
    for (const [raw, value, lossy] of TABLE) {
      expect(mapFinishReason(raw), raw).toBe(value);
      expect(isLossyFinishReason(raw), raw).toBe(lossy);
    }
  });

  it("a final response with each genai 2.27.0 FinishReason value closes turn.done with the table's finishReason, and carries finishReasonRaw only for a lossy value", () => {
    for (const [raw, value, lossy] of TABLE) {
      const out = drive([toJsonValue({ ...inv, content: { role: "model", parts: [{ text: "answer" }] }, finishReason: raw })]);
      const done = out.find((e) => e.type === "turn.done");
      expect(done, raw).toMatchObject({ type: "turn.done", finishReason: value });
      expect(done !== undefined && "finishReasonRaw" in done ? done.finishReasonRaw : undefined, raw).toBe(lossy ? raw : undefined);
    }
  });

  it("a blocked final as ADK builds it (errorCode and finishReason, no content, no errorMessage), for each of the eight block values, closes exactly one turn.done safety_blocked; every event parses and the fold does not park", () => {
    for (const raw of BLOCK_VALUES) {
      const out = drive([toJsonValue({ ...inv, errorCode: raw, finishReason: raw })]);
      for (const e of out) expect(() => AgEvent.parse(e), raw).not.toThrow();
      const terms = out.filter((e) => TERMINAL.has(e.type));
      expect(terms, raw).toHaveLength(1);
      expect(terms[0], raw).toMatchObject({ type: "turn.done", finishReason: "safety_blocked" });
      expect(terms[0] !== undefined && "finishReasonRaw" in terms[0], raw).toBe(false);
      expect(fold(out).needsResync, raw).toBe(false);
    }
  });

  it("a blocked final as ADK builds it, for each of the eight block values, names the block value as its safety category on the turn.done and on the folded turn record, so the collapsed reason is recoverable", () => {
    for (const raw of BLOCK_VALUES) {
      const out = drive([toJsonValue({ ...inv, errorCode: raw, finishReason: raw })]);
      const done = out.find((e) => e.type === "turn.done");
      expect(done !== undefined && "safety" in done ? done.safety : undefined, raw).toEqual([{ category: raw, blocked: true }]);
      expect(fold(out).result().turns.at(-1)?.safety, raw).toEqual([{ category: raw, blocked: true }]);
    }
  });

  it("an errorCode-only soft close of each block value, and a final carrying a block value beside its text, carry the block value as the safety category too", () => {
    for (const raw of BLOCK_VALUES) {
      for (const native of [{ ...inv, errorCode: raw, finishReason: undefined, turnComplete: true }, { ...inv, content: { role: "model", parts: [{ text: "partial answer" }] }, finishReason: raw }]) {
        const done = drive([toJsonValue(native)]).find((e) => e.type === "turn.done");
        expect(done, `${raw} ${JSON.stringify(native)}`).toMatchObject({ finishReason: "safety_blocked", safety: [{ category: raw, blocked: true }] });
      }
    }
  });

  it("a blocked rating names the category when the event carries one: the block value is not added beside it, and a final that is not safety_blocked gets no safety", () => {
    for (const raw of BLOCK_VALUES) {
      const rating = { category: "HARM_CATEGORY_DANGEROUS_CONTENT", probability: "HIGH", blocked: true };
      const done = drive([toJsonValue({ ...inv, errorCode: raw, finishReason: raw, safetyRatings: [rating, { category: "HARM_CATEGORY_HARASSMENT", probability: "LOW" }] })]).find((e) => e.type === "turn.done");
      expect(done !== undefined && "safety" in done ? done.safety : undefined, raw).toEqual([rating]);
    }
    for (const raw of ["STOP", "MAX_TOKENS", "OTHER"]) {
      const done = drive([toJsonValue({ ...inv, content: { role: "model", parts: [{ text: "answer" }] }, finishReason: raw })]).find((e) => e.type === "turn.done");
      expect(done !== undefined && "safety" in done, raw).toBe(false);
    }
  });

  it("with host completion, the stashed blocked final of each block value is released by the host-completion event as the same one turn.done safety_blocked", () => {
    for (const raw of BLOCK_VALUES) {
      const out = drive([toJsonValue({ ...inv, errorCode: raw, finishReason: raw }), { type: "__host_complete__" }], { hostCompletion: true });
      for (const e of out) expect(() => AgEvent.parse(e), raw).not.toThrow();
      const terms = out.filter((e) => TERMINAL.has(e.type));
      expect(terms, raw).toHaveLength(1);
      expect(terms[0], raw).toMatchObject({ type: "turn.done", finishReason: "safety_blocked", safety: [{ category: raw, blocked: true }] });
      expect(fold(out).needsResync, raw).toBe(false);
    }
  });

  it("with host completion, a stashed blocked final followed by the host's error closes turn.error with the host's code, and the block value does not reach the terminal", () => {
    for (const raw of BLOCK_VALUES) {
      const out = drive([toJsonValue({ ...inv, errorCode: raw, finishReason: raw }), { type: ADK_HOST_ERROR_TYPE, code: "X", message: "the run failed" }], { hostCompletion: true });
      const terms = out.filter((e) => TERMINAL.has(e.type));
      expect(terms, raw).toHaveLength(1);
      expect(terms[0], raw).toMatchObject({ type: "turn.error", code: "X" });
      expect(fold(out).needsResync, raw).toBe(false);
    }
  });
});

describe("createAdkNormalizer — the bookkeeping entries ADK's A2A relay writes into customMetadata are not carried", () => {
  const inv = { invocationId: "inv_fixture_1" };
  const PLANTED: string[] = [];
  const plant = (tag: string): string => {
    const value = `PLANTED-${tag}-${PLANTED.length}`;
    PLANTED.push(value);
    return value;
  };
  /** The four relay entries, each holding planted values at some depth. */
  const relayEntries = (tag: string) => ({
    "a2a:request": {
      message: { parts: [{ kind: "text", text: plant(`${tag}-request-text`) }], metadata: { entry: plant(`${tag}-request-meta`) } },
      configuration: { setting: { nested: plant(`${tag}-request-config`) } },
      metadata: { entry: plant(`${tag}-request-host`) },
    },
    "a2a:response": { kind: "status-update", status: { state: "completed", message: { parts: [{ kind: "text", text: plant(`${tag}-response`) }] } } },
    "a2a:task_id": plant(`${tag}-task`),
    "a2a:context_id": plant(`${tag}-context`),
  });
  const text = (t: string) => ({ role: "model", parts: [{ text: t }] });
  const drive = (natives: JsonValue[]): AgEvent[] => {
    const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
    return [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  };
  const carries = (out: AgEvent[]): Array<{ [k: string]: unknown }> =>
    out.flatMap((e) => {
      if (e.type !== "content.block") return [];
      const block: unknown = Reflect.get(e, "block");
      if (typeof block !== "object" || block === null || Reflect.get(block, "type") !== "provider-raw") return [];
      const raw: unknown = Reflect.get(block, "raw");
      return typeof raw === "object" && raw !== null ? [raw as { [k: string]: unknown }] : [];
    });
  const expectNoPlanted = (out: AgEvent[], label: string) => {
    const wire = JSON.stringify(out);
    for (const value of PLANTED) expect(wire.includes(value), `${label}: ${value}`).toBe(false);
  };

  it("a relayed event's other customMetadata entries ride in the provider-raw carry, without the four relay entries; the pushed native is not changed", () => {
    for (const [tag, kept] of [["done", { note: "kept" }], ["done-nested", { note: { deeper: ["kept", 2] }, "a2a:other": "kept too" }]] as const) {
      const native = toJsonValue({ ...inv, author: "helper", content: text("Done."), turnComplete: true, customMetadata: { ...relayEntries(tag), ...kept } });
      const before = JSON.stringify(native);
      const out = drive([native]);
      expect(JSON.stringify(native), tag).toBe(before);
      expect(carries(out).map((raw) => raw["customMetadata"]), tag).toEqual([kept]);
      expectNoPlanted(out, tag);
    }
  });

  it("a relayed event without turnComplete that carries the relay entries (a chained chunk) carries none of them", () => {
    for (const tag of ["chunk", "chunk-final"]) {
      const out = drive([
        toJsonValue({ ...inv, author: "helper", content: text("Hel"), partial: true, customMetadata: relayEntries(`${tag}-1`) }),
        toJsonValue({ ...inv, author: "helper", content: text("Hello"), partial: false, customMetadata: { ...relayEntries(`${tag}-2`), note: "kept" } }),
      ]);
      expect(carries(out).map((raw) => raw["customMetadata"]), tag).toEqual([{ note: "kept" }]);
      expectNoPlanted(out, tag);
    }
  });

  it("a customMetadata that held only the relay entries is not carried at all, and adds no provider-raw block", () => {
    for (const tag of ["only-a", "only-b"]) {
      const out = drive([toJsonValue({ ...inv, author: "helper", content: text("Done."), turnComplete: true, customMetadata: relayEntries(tag) })]);
      expect(carries(out), tag).toEqual([]);
      expectNoPlanted(out, tag);
    }
  });

  const unparsed = (out: AgEvent[]): unknown => {
    const ext = out.find((e) => e.type === "ext.google.unparsed");
    return ext === undefined ? undefined : Reflect.get(ext, "native");
  };

  it("a native that is not an ADK event rides ext.google.unparsed without the relay entries: its other customMetadata entries stay, and a customMetadata left empty is dropped; the pushed native is not changed", () => {
    for (const [tag, kept] of [["unparsed-kept", { note: "kept", "a2a:other": "kept" }], ["unparsed-empty", undefined]] as const) {
      const native = toJsonValue({ author: "helper", turnComplete: true, customMetadata: { ...relayEntries(tag), ...(kept ?? {}) } });
      const before = JSON.stringify(native);
      const out = drive([native]);
      expect(JSON.stringify(native), tag).toBe(before);
      expect(unparsed(out), tag).toEqual(kept === undefined ? { author: "helper", turnComplete: true } : { author: "helper", turnComplete: true, customMetadata: kept });
      expectNoPlanted(out, tag);
    }
    const plain = toJsonValue({ author: "helper", turnComplete: true, customMetadata: "a plain string" });
    expect(unparsed(drive([plain]))).toEqual({ author: "helper", turnComplete: true, customMetadata: "a plain string" });
  });

  it("an event serialized from Python (snake_case custom_metadata, no content) rides ext.google.unparsed without the relay entries: its other entries stay; the pushed native is not changed", () => {
    for (const [tag, kept] of [["snake-kept", { note: "kept", "a2a:other": "kept" }], ["snake-empty", undefined]] as const) {
      const native = toJsonValue({
        invocation_id: "inv_py_1",
        author: "helper",
        turn_complete: true,
        error_message: "remote failed",
        custom_metadata: { ...relayEntries(tag), ...(kept ?? {}) },
      });
      const before = JSON.stringify(native);
      const out = drive([native]);
      expect(JSON.stringify(native), tag).toBe(before);
      const base = { invocation_id: "inv_py_1", author: "helper", turn_complete: true, error_message: "ADK reported an error message without an error code. The message is left out." };
      expect(unparsed(out), tag).toEqual(kept === undefined ? base : { ...base, custom_metadata: kept });
      expectNoPlanted(out, tag);
    }
  });

  it("a relayed event whose a2a:response records a task at completed with no status message carries none of the relay entries; its other entries ride", () => {
    for (const tag of ["completed-a", "completed-b"]) {
      const entries = { ...relayEntries(tag), "a2a:response": { kind: "task", id: plant(`${tag}-task-id`), status: { state: "completed" }, history: [{ kind: "message", role: "user", parts: [{ kind: "text", text: plant(`${tag}-history`) }] }] } };
      const out = drive([toJsonValue({ ...inv, author: "helper", content: text("Done."), turnComplete: true, customMetadata: { ...entries, note: "kept" } })]);
      expect(carries(out).map((raw) => raw["customMetadata"]), tag).toEqual([{ note: "kept" }]);
      expect(out.some((e) => e.type.startsWith("ext.google.relay")), tag).toBe(false);
      expectNoPlanted(out, tag);
    }
  });

  it("an empty customMetadata, holding no relay entry, rides as {}", () => {
    for (const tag of ["empty-a", "empty-b"]) {
      const out = drive([toJsonValue({ ...inv, author: `${tag}-agent`, content: text("Done."), turnComplete: true, customMetadata: {} })]);
      expect(carries(out).map((raw) => raw["customMetadata"]), tag).toEqual([{}]);
    }
  });

  it("a customMetadata without the relay entries rides unchanged, and so does one that is not an object", () => {
    for (const bag of [{ note: "kept", "a2a:other": "kept" }, "a plain string"]) {
      const out = drive([toJsonValue({ ...inv, author: "a1", content: text("Done."), turnComplete: true, customMetadata: bag })]);
      expect(carries(out).map((raw) => raw["customMetadata"])).toEqual([bag]);
    }
  });
});

describe("createAdkNormalizer — ADK's internal customMetadata entries (__adk_internal_*) are not carried (§8.0 item 38)", () => {
  const inv = { invocationId: "inv_fixture_1" };
  const DROPPED: string[] = [];
  /** A distinct value placed only inside an entry the facet must not carry. */
  const dropped = (tag: string): string => {
    const value = `DROPPED-${tag}-${DROPPED.length}`;
    DROPPED.push(value);
    return value;
  };
  const stamp = (i: number): string => `v1:${(i + 1).toString(16).padStart(2, "0").repeat(32)}`;
  /** A bag with ADK's two observed entries, a third prefixed entry, and entries that are carried. */
  const bag = (tag: string, callId: string, i: number) => {
    const s = stamp(i);
    DROPPED.push(s);
    return {
      __adk_internal_fc_hmac: { [callId]: s },
      __adk_internal_restored_event: true,
      __adk_internal_extra: { leaf: dropped(`${tag}-extra`) },
      other: { note: `kept ${tag}`, list: [1, 2] },
      host: { __adk_internal_nested: `nested ${tag}`, value: 3 },
      __adk_internalx: `near-miss ${tag}`,
    };
  };
  const kept = (tag: string) => ({ other: { note: `kept ${tag}`, list: [1, 2] }, host: { __adk_internal_nested: `nested ${tag}`, value: 3 }, __adk_internalx: `near-miss ${tag}` });
  const drive = (natives: JsonValue[]): AgEvent[] => {
    const n = createAdkNormalizer({ carryOriginal: true, invokeId: "adk" });
    return [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  };
  const carries = (out: AgEvent[]): unknown[] =>
    out.flatMap((e) => {
      const block: unknown = e.type === "content.block" ? Reflect.get(e, "block") : undefined;
      return typeof block === "object" && block !== null && Reflect.get(block, "type") === "provider-raw" ? [Reflect.get(block, "raw")] : [];
    });
  const expectNoDropped = (out: AgEvent[], label: string) => {
    const wire = JSON.stringify(out);
    for (const value of DROPPED) expect(wire.includes(value), `${label}: ${value}`).toBe(false);
    expect(wire.includes("__adk_internal_fc_hmac") || wire.includes("__adk_internal_restored_event") || wire.includes("__adk_internal_extra"), label).toBe(false);
  };
  /** The same natives with the prefixed top-level entries removed, and the member removed where that empties it. */
  const withoutInternal = (native: { [k: string]: unknown }): JsonValue => {
    const out: { [k: string]: unknown } = {};
    for (const [k, v] of Object.entries(native)) {
      if ((k === "customMetadata" || k === "custom_metadata") && typeof v === "object" && v !== null && !Array.isArray(v)) {
        const rest = Object.fromEntries(Object.entries(v).filter(([key]) => !key.startsWith("__adk_internal_")));
        if (Object.keys(rest).length > 0) out[k] = rest;
      } else out[k] = v;
    }
    return toJsonValue(out);
  };
  const call = (tag: string, i: number, partial: boolean) => {
    const callId = `call-${tag}-${i}`;
    return { ...inv, author: "helper", ...(partial ? { partial: true } : {}), content: { role: "model", parts: [{ functionCall: { name: "lookup", id: callId, args: { q: tag } } }] }, customMetadata: bag(tag, callId, i) };
  };

  it("a function-call event, partial and final, whose customMetadata holds the integrity stamp, the restored marker and another prefixed entry carries only the other entries, a nested prefixed key below a carried entry and a near-miss name included; the pushed native is not changed, and the events equal those of the natives without the prefixed entries", () => {
    for (const i of [0, 1]) {
      for (const partial of [true, false]) {
        const tag = `call-${partial ? "partial" : "final"}-${i}`;
        const native = call(tag, i, partial);
        const json = toJsonValue(native);
        const before = JSON.stringify(json);
        const out = drive([json]);
        expect(JSON.stringify(json), tag).toBe(before);
        expect(carries(out).map((raw) => Reflect.get(Object(raw), "customMetadata")), tag).toEqual([kept(tag)]);
        expectNoDropped(out, tag);
        expect(JSON.stringify(out), tag).toBe(JSON.stringify(drive([withoutInternal(native)])));
      }
    }
  });

  it("a customMetadata that held only prefixed entries is not carried: an event with nothing else unmapped yields no provider-raw block, and its events and fold equal those of the native without the member", () => {
    for (const i of [0, 1]) {
      const tag = `only-${i}`;
      const native = { ...inv, author: "helper", content: { role: "model", parts: [{ text: `Done ${i}.` }] }, turnComplete: true, customMetadata: { __adk_internal_fc_hmac: { [`c-${i}`]: stamp(i + 4) }, __adk_internal_restored_event: true } };
      DROPPED.push(stamp(i + 4));
      const out = drive([toJsonValue(native)]);
      expect(carries(out), tag).toEqual([]);
      expectNoDropped(out, tag);
      const without = drive([withoutInternal(native)]);
      expect(JSON.stringify(out), tag).toBe(JSON.stringify(without));
      const r1 = new Reducer();
      const r2 = new Reducer();
      for (const e of out) r1.push(e);
      for (const e of without) r2.push(e);
      expect(JSON.stringify(r1.result()), tag).toBe(JSON.stringify(r2.result()));
    }
  });

  it("a native that is not an ADK event rides ext.google.unparsed without the prefixed entries, under customMetadata and under custom_metadata: other entries stay, and a member left empty is dropped", () => {
    for (const member of ["customMetadata", "custom_metadata"] as const) {
      for (const i of [0, 1]) {
        const tag = `unparsed-${member}-${i}`;
        const mixed = { author: "helper", turnComplete: true, [member]: bag(tag, `u-${i}`, i + 8) };
        const only = { author: "helper", turnComplete: true, [member]: { __adk_internal_fc_hmac: { [`o-${i}`]: stamp(i + 12) } } };
        DROPPED.push(stamp(i + 12));
        const native = (out: AgEvent[]): unknown => Reflect.get(Object(out.find((e) => e.type === "ext.google.unparsed")), "native");
        const outMixed = drive([toJsonValue(mixed)]);
        expect(Reflect.get(Object(native(outMixed)), member), tag).toEqual(kept(tag));
        expectNoDropped(outMixed, tag);
        const outOnly = drive([toJsonValue(only)]);
        expect(Object.hasOwn(Object(native(outOnly)), member), tag).toBe(false);
        expectNoDropped(outOnly, tag);
      }
    }
  });
});

describe("createAdkNormalizer — the aggregate window (§8.0 item 3): keyed per source; every other non-partial event of the source closes it, except the ones ADK yields between a call's chunks and its repeat", () => {
  const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);
  const inv = { invocationId: "inv_fixture_1" };
  const say = (text: string, extra: Partial<AdkEvent> = {}): AdkEvent => ({ ...inv, content: { role: "model", parts: [{ text }] }, ...extra });
  const drive = (natives: AdkEvent[], host: boolean): AgEvent[] => {
    const n = createAdkNormalizer({ invokeId: "adk", ...(host ? { hostCompletion: true } : {}) });
    return [
      ...natives.flatMap((e) => n.push(toJsonValue(e))),
      ...(host ? n.push({ type: "__host_complete__" }) : []),
      ...n.flush(),
    ];
  };
  const deltas = (out: AgEvent[]) => out.flatMap((e) => (e.type === "text.delta" ? [e.delta] : []));
  /** One terminal, nothing after it, and a fold that does not park. */
  const expectCleanFold = (out: AgEvent[]) => {
    const terms = out.filter((e) => TERMINAL.has(e.type));
    expect(terms).toHaveLength(1);
    expect(out.indexOf(terms[0]!)).toBe(out.length - 1);
    const r = new Reducer();
    for (const e of out) r.push(e);
    expect(r.needsResync).toBe(false);
    return terms[0]!;
  };

  it("streamed text, then a block chunk with a message, then the re-yield: the text renders once and the fold is clean, bare and with host completion", () => {
    const blocked = { errorCode: "SAFETY", errorMessage: "Response blocked.", finishReason: "SAFETY" } as const;
    const natives: AdkEvent[] = [
      say("Here is the start of ", { author: "assistant", partial: true }),
      say("an answer", { author: "assistant", partial: true }),
      { ...inv, author: "assistant", ...blocked },
      say("Here is the start of an answer", { author: "assistant", partial: false, ...blocked }),
    ];
    for (const host of [false, true]) {
      const out = drive(natives, host);
      expect(deltas(out), `host=${host}`).toEqual(["Here is the start of ", "an answer"]);
      expect(expectCleanFold(out), `host=${host}`).toMatchObject({ type: "turn.error", code: "SAFETY" });
    }
  });

  it("streamed text, then a message-less block chunk, then the re-yield: the text renders once and the fold is clean, bare and with host completion", () => {
    const blocked = { errorCode: "SAFETY", finishReason: "SAFETY", usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } } as const;
    const natives: AdkEvent[] = [
      say("Hel", { author: "assistant", partial: true }),
      say("lo", { author: "assistant", partial: true }),
      { ...inv, author: "assistant", ...blocked },
      say("Hello", { author: "assistant", partial: false, ...blocked }),
    ];
    for (const host of [false, true]) {
      const out = drive(natives, host);
      expect(deltas(out), `host=${host}`).toEqual(["Hel", "lo"]);
      expect(expectCleanFold(out), `host=${host}`).toMatchObject({ type: "turn.done", finishReason: "safety_blocked" });
    }
  });

  it("interleaved streams from two parallel branches, with host completion: each re-yield matches its own branch's text, so nothing renders twice and the fold is clean", () => {
    const alpha = { author: "alpha", branch: "fanout.alpha" };
    const beta = { author: "beta", branch: "fanout.beta" };
    const natives: AdkEvent[] = [
      say("A1 ", { ...alpha, partial: true }),
      say("B1 ", { ...beta, partial: true }),
      say("A2", { ...alpha, partial: true, finishReason: "STOP" }),
      say("B2", { ...beta, partial: true, finishReason: "STOP" }),
      say("A1 A2", { ...alpha, partial: false, finishReason: "STOP" }),
      say("B1 B2", { ...beta, partial: false, finishReason: "STOP" }),
    ];
    // Without the opt-in, the first branch's final response closes the turn and
    // the other branch's events land after it: a host-completion-only shape.
    const out = drive(natives, true);
    expect(deltas(out)).toEqual(["A1 ", "B1 ", "A2", "B2"]);
    expect(expectCleanFold(out)).toMatchObject({ type: "turn.done", finishReason: "stop" });
  });

  it("two branches streaming the same text: each branch's re-yield is suppressed once, so the text renders once per branch", () => {
    const natives: AdkEvent[] = [
      say("Same", { author: "alpha", branch: "fanout.alpha", partial: true }),
      say("Same", { author: "beta", branch: "fanout.beta", partial: true }),
      say("Same", { author: "alpha", branch: "fanout.alpha", partial: false }),
      say("Same", { author: "beta", branch: "fanout.beta", partial: false }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["Same", "Same"]);
  });

  it("one author on two branches, one author with no branch on two node paths (two runs under a Workflow dynamic entry), two authors with neither (a custom agent running two sub-agents at once), and one author and branch on two node paths: each source keeps its own window", () => {
    const cases: Array<[string, Partial<AdkEvent>, Partial<AdkEvent>]> = [
      ["branch", { author: "worker", branch: "fan.worker@1" }, { author: "worker", branch: "fan.worker@2" }],
      ["node path", { author: "worker", nodeInfo: { path: "wfd.worker@1" } }, { author: "worker", nodeInfo: { path: "wfd.worker@2" } }],
      ["author", { author: "alpha" }, { author: "beta" }],
      ["node path under one branch", { author: "worker", branch: "wf", nodeInfo: { path: "wf.a" } }, { author: "worker", branch: "wf", nodeInfo: { path: "wf.b" } }],
    ];
    for (const [label, first, second] of cases) {
      const natives: AdkEvent[] = [
        say("one ", { ...first, partial: true }),
        say("two ", { ...second, partial: true }),
        say("one", { ...first, partial: true }),
        say("two", { ...second, partial: true }),
        say("one one", { ...first, partial: false }),
        say("two two", { ...second, partial: false }),
      ];
      expect(deltas(drive(natives, true)), label).toEqual(["one ", "two ", "one", "two"]);
    }
  });

  // In these two, the in-band error closes the turn on arrival, so what follows
  // it lands after the terminal; they pin the rendered text only.
  it("a stream that fails mid-text, then a text event of the same source that does not continue it: that text renders in full, bare and with host completion", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "assistant", partial: true }),
      { ...inv, author: "assistant", errorCode: "429", errorMessage: "Resource exhausted" },
      say("Here is the fallback.", { author: "assistant", finishReason: "STOP" }),
    ];
    for (const host of [false, true]) expect(deltas(drive(natives, host)), `host=${host}`).toEqual(["Hel", "Here is the fallback."]);
  });

  it("a stream that fails mid-text, then the retried call streams and repeats: the retry's chunks start a new window, so its repeat renders nothing", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "assistant", partial: true }),
      { ...inv, author: "assistant", errorCode: "429", errorMessage: "Resource exhausted" },
      say("Sorry, ", { author: "assistant", partial: true }),
      say("try again", { author: "assistant", partial: true }),
      say("Sorry, try again", { author: "assistant", partial: false, finishReason: "STOP" }),
    ];
    for (const host of [false, true]) expect(deltas(drive(natives, host)), `host=${host}`).toEqual(["Hel", "Sorry, ", "try again"]);
  });

  it("a stream that fails mid-text, then a text event that happens to start with the streamed text: the in-band error closed the window, so that text renders in full", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "assistant", partial: true }),
      { ...inv, author: "assistant", errorCode: "429", errorMessage: "Resource exhausted" },
      say("Hello, fallback", { author: "assistant", finishReason: "STOP" }),
    ];
    for (const host of [false, true]) expect(deltas(drive(natives, host)), `host=${host}`).toEqual(["Hel", "Hello, fallback"]);
  });

  it("a same-source text event right after streamed text that does not continue it (an agent's own text) renders in full, marked partial:false or not", () => {
    const cases: Array<[string, AdkEvent, string[]]> = [
      ["unmarked", say("Goodbye", { author: "assistant", finishReason: "STOP" }), ["Hel", "Goodbye"]],
      ["partial:false", say("Goodbye", { author: "assistant", partial: false, finishReason: "STOP" }), ["Hel", "Goodbye"]],
    ];
    for (const [label, next, expected] of cases)
      for (const host of [false, true])
        expect(deltas(drive([say("Hel", { author: "assistant", partial: true }), next], host)), `${label}, host=${host}`).toEqual(expected);
  });

  it("a fresh final response without a partial flag (an after-model callback's replacement) is the repeat when one text starts with the other: an extension renders only its added text, a shorter one nothing", () => {
    const cases: Array<[string, string, string[]]> = [
      ["an extension", "Hello [checked]", ["Hel", "lo", " [checked]"]],
      ["a shorter replacement", "Hel", ["Hel", "lo"]],
    ];
    for (const [label, final, expected] of cases) {
      const natives: AdkEvent[] = [
        say("Hel", { author: "assistant", partial: true }),
        say("lo", { author: "assistant", partial: true, finishReason: "STOP" }),
        say(final, { author: "assistant", finishReason: "STOP" }),
      ];
      for (const host of [false, true]) {
        const out = drive(natives, host);
        expect(deltas(out), `${label}, host=${host}`).toEqual(expected);
        expectCleanFold(out);
      }
    }
  });

  it("an in-band error without a branch closes the window its call streamed under a branch: a retry's chunks start a new one, so its repeat renders nothing", () => {
    const b1 = { author: "b1", branch: "par.b1" };
    const natives: AdkEvent[] = [
      say("Hel", { ...b1, partial: true }),
      { ...inv, author: "b1", errorCode: "429", errorMessage: "Resource exhausted" },
      say("Sorry, ", { ...b1, partial: true }),
      say("try again", { ...b1, partial: true }),
      say("Sorry, try again", { ...b1, partial: false, finishReason: "STOP" }),
    ];
    for (const host of [false, true]) expect(deltas(drive(natives, host)), `host=${host}`).toEqual(["Hel", "Sorry, ", "try again"]);
  });

  it("a function call without a partial flag that replaces a failed call's close (ADK's retry plugin) closes the window: the retry call's repeat renders nothing", () => {
    const natives: AdkEvent[] = [
      say("Let me ", { author: "a1", partial: true }),
      say("check", { author: "a1", partial: true }),
      { ...inv, author: "a1", content: { role: "model", parts: [{ functionCall: { name: "reflect_and_retry", args: {}, id: "r-1" } }] } },
      { ...inv, author: "a1", content: { role: "user", parts: [{ functionResponse: { name: "reflect_and_retry", id: "r-1", response: { retry: true } } }] } },
      say("Here is ", { author: "a1", partial: true }),
      say("the answer.", { author: "a1", partial: true }),
      say("Here is the answer.", { author: "a1", partial: false, finishReason: "STOP" }),
    ];
    for (const host of [false, true]) expect(deltas(drive(natives, host)), `host=${host}`).toEqual(["Let me ", "check", "Here is ", "the answer."]);
  });

  it("events ADK yields between a call's chunks and its repeat leave the window open: a Live usage report, a transcription event, a partial:false function call or media part, and a function response", () => {
    const between: Array<[string, AdkEvent]> = [
      ["a Live usage report", { ...inv, author: "a1", usageMetadata: { promptTokenCount: 5, responseTokenCount: 2, totalTokenCount: 7 } }],
      ["a transcription event", { ...inv, author: "a1", partial: false, outputTranscription: { text: "Hello", finished: true } }],
      ["a partial:false function call", { ...inv, author: "a1", partial: false, content: { role: "model", parts: [{ functionCall: { name: "lookup", args: {}, id: "fc-1" } }] } }],
      ["a function response", { ...inv, author: "a1", content: { role: "user", parts: [{ functionResponse: { name: "lookup", id: "fc-1", response: { ok: true } } }] } }],
    ];
    for (const [label, mid] of between) {
      const natives: AdkEvent[] = [say("Hel", { author: "a1", partial: true }), say("lo", { author: "a1", partial: true }), mid, say("Hello", { author: "a1", partial: false })];
      expect(deltas(drive(natives, true)), label).toEqual(["Hel", "lo"]);
    }
  });

  it("a usage-only record that is not Live's (a callback's replacement for a final whose text it removed) ends the window: a later text that is a start of the streamed text renders", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "a1", partial: true }),
      say("lo", { author: "a1", partial: true }),
      { ...inv, author: "a1", usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } },
      say("Hel", { author: "a1" }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["Hel", "lo", "Hel"]);
  });

  it("a later call's repeat after a call whose close never arrived is the repeat because the streamed text ends with it: each call's text renders once", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "a1", partial: true }),
      say("lo", { author: "a1", partial: true }),
      say("Hi ", { author: "a1", partial: true }),
      say("there", { author: "a1", partial: true }),
      say("Hi there", { author: "a1", partial: false, finishReason: "STOP" }),
    ];
    for (const host of [false, true]) expect(deltas(drive(natives, host)), `host=${host}`).toEqual(["Hel", "lo", "Hi ", "there"]);
  });

  it("an A2A relay's status text and each relayed artifact keep their own windows: the artifact's repeat matches its chunks, around status text or with status text between them", () => {
    const status = (text: string): AdkEvent => say(text, { author: "helper", partial: true, customMetadata: { "a2a:response": { kind: "status-update" } } });
    const chunk = (text: string, extra: Partial<AdkEvent> = {}): AdkEvent =>
      say(text, { author: "helper", partial: true, customMetadata: { "a2a:response": { kind: "artifact-update", artifact: { artifactId: "art-1" } } }, ...extra });
    const repeat = say("Hello", { author: "helper", partial: false, customMetadata: { "a2a:response": { kind: "artifact-update", artifact: { artifactId: "art-1" } } } });
    const cases: Array<[string, AdkEvent[], string[]]> = [
      ["status first", [status("Looking that up. "), chunk("Hel"), chunk("lo"), repeat], ["Looking that up. ", "Hel", "lo"]],
      ["status between", [chunk("Hel"), status("Still working. "), chunk("lo"), repeat], ["Hel", "Still working. ", "lo"]],
    ];
    for (const [label, natives, expected] of cases) expect(deltas(drive(natives, true)), label).toEqual(expected);
  });

  it("a relayed event that ends its own call ends none of the relay's other streams: a relayed status record with turnComplete between an artifact's chunks and its repeat leaves the artifact's window open, and the text renders once", () => {
    const art = { "a2a:response": { kind: "artifact-update", artifact: { artifactId: "art-1" } } };
    for (const [i, task] of ["task-a", "task-b"].entries()) {
      const meta = { ...art, "a2a:task_id": task };
      const natives: AdkEvent[] = [
        say(`Hel${i}`, { author: "helper", partial: true, customMetadata: meta }),
        say("lo", { author: "helper", partial: true, customMetadata: meta }),
        { ...inv, author: "helper", turnComplete: true, customMetadata: { "a2a:response": { kind: "status-update" }, "a2a:task_id": task } },
        say(`Hel${i}lo`, { author: "helper", partial: false, customMetadata: meta }),
      ];
      expect(deltas(drive(natives, true)), task).toEqual([`Hel${i}`, "lo"]);
    }
  });

  it("a relayed artifact that repeats the relay's status text, with no chunks of its own, reads the status window: the text renders once", () => {
    const natives: AdkEvent[] = [
      say("Let me check the rates. ", { author: "helper", partial: true, customMetadata: { "a2a:response": { kind: "status-update" } } }),
      say("1 USD = 0.92 EUR.", { author: "helper", partial: true, customMetadata: { "a2a:response": { kind: "status-update" } } }),
      say("1 USD = 0.92 EUR.", { author: "helper", partial: false, customMetadata: { "a2a:response": { kind: "artifact-update", artifact: { artifactId: "art-9" } } } }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["Let me check the rates. ", "1 USD = 0.92 EUR."]);
  });

  it("a record that ends the call closes the window, alone or beside a Live usage report, so a later text that is a start of the streamed text renders: a state or artifact delta, an error code or message, the relay's failure record, turnComplete, an interrupt, a session-resumption update, goAway", () => {
    const liveUsage = { usageMetadata: { promptTokenCount: 5, responseTokenCount: 2, totalTokenCount: 7 } };
    const closing: Array<[string, AdkEvent]> = [
      ["a state delta", { ...inv, author: "a1", actions: { stateDelta: { seen: true } } }],
      ["an artifact delta", { ...inv, author: "a1", actions: { artifactDelta: { "notes.txt": 1 } } }],
      ["an error code", { ...inv, author: "a1", errorCode: "UNAVAILABLE" }],
      ["an error message", { ...inv, author: "a1", errorMessage: "remote failed" }],
      ["the relay's failure record", { ...inv, author: "a1", errorMessage: "remote failed", turnComplete: true }],
      ["turnComplete", { ...inv, author: "a1", turnComplete: true }],
      ["an interrupt", { ...inv, author: "a1", interrupted: true }],
      ["a session-resumption update", { ...inv, author: "a1", liveSessionResumptionUpdate: { newHandle: "h-1" } } as AdkEvent],
      ["goAway", { ...inv, author: "a1", goAway: { timeLeft: "5s" } } as AdkEvent],
    ];
    for (const [label, record] of closing) {
      for (const mid of [record, { ...record, ...liveUsage }]) {
        const natives: AdkEvent[] = [say("Hel", { author: "a1", partial: true }), say("lo", { author: "a1", partial: true }), mid, say("Hel", { author: "a1" })];
        expect(deltas(drive(natives, true)), `${label}, usage=${mid !== record}`).toEqual(["Hel", "lo", "Hel"]);
      }
    }
  });

  it("ADK's partial:false skipSummarization rewrite that the streamed text ends with is the repeat: the structured answer renders once", () => {
    const answer = '{"answer":"x"}';
    const rewrite = (extra: Partial<AdkEvent>): AdkEvent => say(answer, { author: "a1", actions: { skipSummarization: true }, ...extra });
    const cases: Array<[string, AdkEvent[], string[]]> = [
      ["text before the answer", [say("Sure. ", { author: "a1", partial: true }), rewrite({ partial: true }), rewrite({ partial: false })], ["Sure. ", answer]],
      ["the answer alone", [rewrite({ partial: true }), rewrite({ partial: false })], [answer]],
    ];
    for (const [label, natives, expected] of cases) expect(deltas(drive(natives, true)), label).toEqual(expected);
  });


  it("text chunks, then ADK's partial:false flush before a function call, then new chunks and a close that repeats only them: each text renders once, the flushed chunk's own text as a tail", () => {
    const call: AdkEvent = { ...inv, author: "assistant", partial: false, content: { role: "model", parts: [{ functionCall: { name: "lookup", args: {}, id: "fc-1" } }] } };
    const cases: Array<[string, string, string[]]> = [
      ["the call chunk has no text", "A1A2", ["A1", "A2", "B"]],
      ["the call chunk also has text", "A1A2A3", ["A1", "A2", "A3", "B"]],
    ];
    for (const [label, flushed, expected] of cases) {
      const natives: AdkEvent[] = [
        say("A1", { author: "assistant", partial: true }),
        say("A2", { author: "assistant", partial: true }),
        say(flushed, { author: "assistant", partial: false }),
        call,
        say("B", { author: "assistant", partial: true }),
        say("B", { author: "assistant", partial: false, finishReason: "STOP" }),
      ];
      for (const host of [false, true]) expect(deltas(drive(natives, host)), `${label}, host=${host}`).toEqual(expected);
    }
  });

  it("a call's partial:false close that arrives without content (a callback removed its text) ends the window, with host completion: the next call's chunks start a new one, and a later text renders in full", () => {
    // Without the opt-in, that close ends the turn before the next call.
    const u15 = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 };
    const streamed: AdkEvent[] = [
      say("Hel", { author: "a1", partial: true }),
      say("lo", { author: "a1", partial: true, usageMetadata: u15 }),
      { ...inv, author: "a1", partial: false, finishReason: "STOP", usageMetadata: u15 },
    ];
    const cases: Array<[string, AdkEvent[], string[]]> = [
      ["a new streamed call", [say("Hi ", { author: "a1", partial: true }), say("there", { author: "a1", partial: true }), say("Hi there", { author: "a1", partial: false, finishReason: "STOP" })], ["Hel", "lo", "Hi ", "there"]],
      ["a new call extending the stale text", [say("Hello ", { author: "a1", partial: true }), say("again", { author: "a1", partial: true }), say("Hello again", { author: "a1", partial: false, finishReason: "STOP" })], ["Hel", "lo", "Hello ", "again"]],
      ["a callback's text", [say("From callback.", { author: "a1" })], ["Hel", "lo", "From callback."]],
      ["an after-agent callback's text", [say("Appended note.", { author: "a1" })], ["Hel", "lo", "Appended note."]],
    ];
    for (const [label, next, expected] of cases) {
      const out = drive([...streamed, ...next], true);
      expect(deltas(out), label).toEqual(expected);
      expectCleanFold(out);
    }
  });

  it("a repeat without a branch (ADK's A2A relay rebuilds it without the one its chunks carried) takes the one open window of the same author and path; with two such windows it takes neither", () => {
    const one: AdkEvent[] = [
      say("Hel", { author: "helper", branch: "par.helper", partial: true }),
      say("lo", { author: "helper", branch: "par.helper", partial: true }),
      say("Hello", { author: "helper", partial: false }),
    ];
    const out = drive(one, true);
    expect(deltas(out)).toEqual(["Hel", "lo"]);
    expectCleanFold(out);
    const two: AdkEvent[] = [
      say("A", { author: "worker", branch: "wf.worker@1", partial: true }),
      say("B", { author: "worker", branch: "wf.worker@2", partial: true }),
      say("A", { author: "worker", partial: false }),
      say("B", { author: "worker", branch: "wf.worker@2", partial: false }),
    ];
    // The ambiguous repeat renders and closes neither window, so the second one's own repeat still matches.
    expect(deltas(drive(two, true))).toEqual(["A", "B", "A"]);
  });

  it("an in-band error without a branch closes every open window of the same author and path: two calls that differ only by branch both start anew", () => {
    const natives: AdkEvent[] = [
      say("A", { author: "worker", branch: "wf.worker@1", partial: true }),
      say("B", { author: "worker", branch: "wf.worker@2", partial: true }),
      { ...inv, author: "worker", errorCode: "429", errorMessage: "Resource exhausted" },
      say("C", { author: "worker", branch: "wf.worker@1", partial: true }),
      say("C", { author: "worker", branch: "wf.worker@1", partial: false }),
      say("D", { author: "worker", branch: "wf.worker@2", partial: true }),
      say("D", { author: "worker", branch: "wf.worker@2", partial: false }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["A", "B", "C", "D"]);
    // After the error, a text of either branch that repeats what that branch
    // streamed before it is a new call's text: both windows ended.
    const again: AdkEvent[] = [
      say("A", { author: "worker", branch: "wf.worker@1", partial: true }),
      say("B", { author: "worker", branch: "wf.worker@2", partial: true }),
      { ...inv, author: "worker", errorCode: "429", errorMessage: "Resource exhausted" },
      say("A", { author: "worker", branch: "wf.worker@1", partial: false }),
      say("B", { author: "worker", branch: "wf.worker@2", partial: false }),
    ];
    expect(deltas(drive(again, true))).toEqual(["A", "B", "A", "B"]);
  });

  it("a branched text with no window of its own leaves the window of another branch of the same author untouched: it renders in full, and that branch's repeat still matches its own chunks", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "worker", branch: "fanout.worker@1", partial: true }),
      say("lo", { author: "worker", branch: "fanout.worker@1", partial: true }),
      say("Hel", { author: "worker", branch: "fanout.worker@2", partial: false }),
      say("Hello", { author: "worker", branch: "fanout.worker@1", partial: false }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["Hel", "lo", "Hel"]);
  });

  it("a window is kept per turn: text a source streamed in one turn is never matched by that source's text in a later turn", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "assistant", partial: true }),
      say("Hello there", { invocationId: "inv_fixture_2", author: "assistant", partial: false, finishReason: "STOP" }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["Hel", "Hello there"]);
  });

  it("an empty text part is not text: an event carrying only one leaves the window open for the repeat", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "assistant", partial: true }),
      say("", { author: "assistant", partial: false }),
      say("Hel", { author: "assistant", partial: false, finishReason: "STOP" }),
    ];
    // The empty part itself renders as an empty text block, as it always has.
    expect(deltas(drive(natives, true)).filter((d) => d !== "")).toEqual(["Hel"]);
  });

  it("an absent author, branch or node path is its own key: a source without one never shares a window with a source whose value is the empty string", () => {
    const natives: AdkEvent[] = [
      say("x", { partial: true }),
      say("y", { author: "", branch: "", nodeInfo: { path: "" }, partial: true }),
      say("x", { partial: false }),
      say("y", { author: "", branch: "", nodeInfo: { path: "" }, partial: false }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["x", "y"]);
  });

  const relayed = (task: string | null, response: { [k: string]: JsonValue }) => ({
    customMetadata: { "a2a:response": response, ...(task !== null ? { "a2a:task_id": task } : {}) },
  });
  const statusText = (text: string, task: string | null): AdkEvent => say(text, { author: "helper", partial: true, ...relayed(task, { kind: "status-update" }) });
  const artifact = (text: string, task: string | null, partial: boolean, id = "art-1"): AdkEvent =>
    say(text, { author: "helper", partial, ...relayed(task, { kind: "artifact-update", artifact: { artifactId: id } }) });

  it("a relay pass's windows belong to its A2A task: the next pass's one-shot artifact, in a new task, renders in full when it repeats or extends the text the earlier pass streamed as status messages, while one of the same task still reads that task's status window", () => {
    for (const [label, next] of [["repeats", "Hello"], ["extends", "Hello there"]] as const) {
      const natives: AdkEvent[] = [statusText("Hel", "task-1"), statusText("lo", "task-1"), artifact(next, "task-2", false)];
      expect(deltas(drive(natives, true)), label).toEqual(["Hel", "lo", next]);
    }
    const sameTask: AdkEvent[] = [statusText("Hel", "task-1"), statusText("lo", "task-1"), artifact("Hello", "task-1", false)];
    expect(deltas(drive(sameTask, true)), "same task").toEqual(["Hel", "lo"]);
  });

  it("the relay's own failure event (errorMessage and turnComplete, no relay entries), or an event of the relaying agent that carries either one without relay entries, ends every relayed window of its author and path: a later text of the same task that starts the streamed text renders in full", () => {
    const failures: Array<[string, AdkEvent]> = [
      ["the failure event", { ...inv, author: "helper", errorMessage: "remote failed", turnComplete: true }],
      ["an errorMessage alone", { ...inv, author: "helper", errorMessage: "remote failed" }],
      ["a turnComplete alone", { ...inv, author: "helper", turnComplete: true }],
    ];
    const streams: Array<[string, AdkEvent[]]> = [
      ["status messages", [statusText("Hel", "task-1"), statusText("lo", "task-1")]],
      ["an artifact", [artifact("Hel", "task-1", true), artifact("lo", "task-1", true)]],
    ];
    for (const [ending, failure] of failures) {
      for (const [label, stream] of streams) {
        const natives: AdkEvent[] = [...stream, failure, artifact("Hel", "task-1", false)];
        expect(deltas(drive(natives, true)), `${ending}, ${label}`).toEqual(["Hel", "lo", "Hel"]);
      }
    }
  });

  it("a relayed Task or Message restates its task: after the task's status messages or artifact chunks it is the repeat (its added text renders), it ends those windows, and a snapshot of another task renders in full", () => {
    const snapshot = (text: string, task: string | null, kind: "task" | "message"): AdkEvent =>
      say(text, { author: "helper", turnComplete: true, ...(kind === "message" ? { partial: false } : {}), ...relayed(task, { kind }) });
    const cases: Array<[string, AdkEvent[], string[]]> = [
      ["a Task after status messages", [statusText("Hel", "task-1"), statusText("lo", "task-1"), snapshot("Hello", "task-1", "task")], ["Hel", "lo"]],
      ["a Message after artifact chunks", [artifact("Hel", "task-1", true), artifact("lo", "task-1", true), snapshot("Hello", "task-1", "message")], ["Hel", "lo"]],
      [
        "a Task adding its status message after a status text and two artifacts: it restates the artifacts",
        [statusText("Looking. ", "task-1"), artifact("Hel", "task-1", true), artifact("lo ", "task-1", true, "art-2"), snapshot("Hello Done.", "task-1", "task")],
        ["Looking. ", "Hel", "lo ", "Done."],
      ],
      ["a Task of another task", [statusText("Hel", "task-1"), statusText("lo", "task-1"), snapshot("Hello", "task-2", "task")], ["Hel", "lo", "Hello"]],
      [
        "a Task restating one artifact, with a status text open beside it",
        [statusText("Wait. ", "task-1"), artifact("Hel", "task-1", true), artifact("lo", "task-1", true), snapshot("Hello", "task-1", "task")],
        ["Wait. ", "Hel", "lo"],
      ],
      [
        "a Task restating two artifacts",
        [artifact("Hello ", "task-1", true), artifact("World", "task-1", true, "art-2"), snapshot("Hello World", "task-1", "task")],
        ["Hello ", "World"],
      ],
      [
        "a Task still in the state it streamed: its artifacts, then its status text",
        [statusText("Wait.", "task-1"), artifact("Hello ", "task-1", true), snapshot("Hello Wait.", "task-1", "task")],
        ["Wait.", "Hello "],
      ],
      ["a Task that extends its artifact", [artifact("Hel", "task-1", true), artifact("lo", "task-1", true), snapshot("Hello there", "task-1", "task")], ["Hel", "lo", " there"]],
      ["a final Message after the task's status text", [statusText("Hel", "task-1"), statusText("lo", "task-1"), snapshot("Hello", "task-1", "message")], ["Hel", "lo"]],
      [
        "a final Message that extends the task's status text while an artifact of the task is open",
        [statusText("Hel", "task-1"), statusText("lo", "task-1"), artifact("Chart", "task-1", true, "art-9"), snapshot("Hello there", "task-1", "message")],
        ["Hel", "lo", "Chart", " there"],
      ],
      [
        "a later text of the same task, after the snapshot ended the windows",
        [artifact("Hel", "task-1", true), artifact("lo", "task-1", true), snapshot("Hello", "task-1", "message"), artifact("Hel", "task-1", false)],
        ["Hel", "lo", "Hel"],
      ],
      [
        "a later artifact of the same task, after a snapshot that restated two artifacts ended both",
        [artifact("Hel", "task-1", true), artifact("lo", "task-1", true, "art-2"), snapshot("Hello", "task-1", "task"), artifact("lo", "task-1", false, "art-2")],
        ["Hel", "lo", "lo"],
      ],
    ];
    for (const [label, natives, expected] of cases) expect(deltas(drive(natives, true)), label).toEqual(expected);
  });

  it("a first final a callback stripped but whose usage it kept (partial:false, a finishReason, no content) ends the window: a before-model callback's answer that is a start of the streamed text renders in full", () => {
    const natives: AdkEvent[] = [
      say("Hel", { author: "a1", partial: true }),
      say("lo", { author: "a1", partial: true }),
      { ...inv, author: "a1", partial: false, finishReason: "STOP", usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } },
      say("Hel", { author: "a1" }),
    ];
    expect(deltas(drive(natives, true))).toEqual(["Hel", "lo", "Hel"]);
  });

  it("a Live grounding record between the chunks and the repeat (ADK yields one for a message with no parts, a barge-in's among them) leaves the window open: the text renders once", () => {
    for (const extra of [{}, { interrupted: true }]) {
      const natives: AdkEvent[] = [
        say("Hel", { author: "a1", partial: true }),
        say("lo", { author: "a1", partial: true }),
        { ...inv, author: "a1", groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/hello", title: "Hello" } }] }, ...extra },
        say("Hello", { author: "a1", partial: false }),
      ];
      expect(deltas(drive(natives, true)), JSON.stringify(extra)).toEqual(["Hel", "lo"]);
    }
  });
});
