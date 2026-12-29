/** A usage number that isn't a real number has no form in JSON: it becomes null, and a client refuses the event. */
import { describe, expect, it } from "vitest";
import { AgEvent, AgUsage, Reducer } from "@silverprotocol/core";
import { createClaudeNormalizer } from "./index.js";

type Counts = { readonly [name: string]: unknown };
/** The SDK's counters and the cost, for a message, for the turn and for one model. */
const TOKENS: Counts = { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
const MODEL: Counts = { inputTokens: 11, outputTokens: 7, cacheReadInputTokens: 3, cacheCreationInputTokens: 2, thinkingTokens: 5, costUSD: 0.5, webSearchRequests: 4 };
const NOT_REAL: readonly unknown[] = [NaN, Infinity, -Infinity, null, "5"];

interface Run {
  readonly step?: Counts;
  readonly turn?: Counts;
  readonly model?: Counts;
  readonly cost?: unknown;
  readonly subtype?: string;
}
/** A streamed run with these counts, as a client gets it: through JSON, and only what the schema takes. */
function received({ step = TOKENS, turn = TOKENS, model = MODEL, cost = 0.5, subtype = "success" }: Run) {
  const n = createClaudeNormalizer({ carryCost: true, invokeId: "usage" });
  const frame = (type: string, more: Counts) => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
  const message = (content: unknown[], usage: Counts) => ({ id: "m1", type: "message", role: "assistant", model: "m", content, stop_reason: null, usage });
  const frames = [
    frame("stream_event", { event: { type: "message_start", message: message([], TOKENS) } }),
    frame("assistant", { message: message([{ type: "text", text: "hi" }], step) }),
    frame("result", { subtype, is_error: subtype !== "success", result: "r", errors: [], stop_reason: "end_turn", usage: turn, modelUsage: { m: model }, total_cost_usd: cost, permission_denials: [] }),
  ];
  // The message's own count comes last, as Claude Code sends it.
  frames.splice(2, 0, frame("stream_event", { event: { type: "message_delta", delta: {}, usage: step } }));
  const sent = [...frames.flatMap((f) => n.push(f)), ...n.flush()].map((e): unknown => JSON.parse(JSON.stringify(e)));
  const taken = sent.flatMap((e) => {
    const r = AgEvent.safeParse(e);
    return r.success ? [r.data] : [];
  });
  const fold = new Reducer();
  for (const e of taken) fold.push(e);
  const usage = taken.flatMap((e) => (e.type === "message.end" || e.type === "turn.done" || e.type === "turn.error" ? [AgUsage.parse(e.usage)] : []));
  return { refused: sent.length - taken.length, reports: taken.filter((e) => e.type === "error").length, turns: fold.result().turns, step: usage[0], whole: usage[1] };
}
const GOOD = received({});

describe("a usage number that isn't a real number", () => {
  it("the control: real numbers all arrive", () => {
    expect(GOOD).toMatchObject({
      refused: 0,
      step: { inputTokens: 16, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2 },
      whole: {
        inputTokens: 16, outputTokens: 7, costUsd: 0.5, costScope: "query",
        byModel: { m: { inputTokens: 16, outputTokens: 7, reasoningTokens: 5, costUsd: 0.5, serverToolRequests: 4 } },
      },
    });
  });

  /** What one bad counter takes out; a bad cache count also leaves the input total without it. */
  const GONE: { readonly [name: string]: (u: AgUsage) => AgUsage } = {
    input: ({ inputTokens: _, ...u }) => u,
    output: ({ outputTokens: _, ...u }) => u,
    cacheRead: ({ cacheReadTokens: _, ...u }) => ({ ...u, inputTokens: 13 }),
    cacheWrite: ({ cacheWriteTokens: _, ...u }) => ({ ...u, inputTokens: 14 }),
    thinking: ({ reasoningTokens: _, ...u }) => u,
    cost: ({ costUsd: _, costScope: _scope, ...u }) => u,
    search: ({ serverToolRequests: _, ...u }) => u,
  };
  const turnNames = [["input_tokens", "input"], ["output_tokens", "output"], ["cache_read_input_tokens", "cacheRead"], ["cache_creation_input_tokens", "cacheWrite"]] as const;
  const modelNames = [["inputTokens", "input"], ["outputTokens", "output"], ["cacheReadInputTokens", "cacheRead"], ["cacheCreationInputTokens", "cacheWrite"], ["thinkingTokens", "thinking"], ["costUSD", "cost"], ["webSearchRequests", "search"]] as const;
  const gone = (name: string, u: AgUsage | undefined): AgUsage => GONE[name]?.(u ?? {}) ?? {};

  for (const bad of NOT_REAL) {
    for (const subtype of ["success", "error_max_turns"]) {
      it(`${String(bad)} (${typeof bad}), ${subtype}: it is left out, the other numbers arrive and the turn closes`, () => {
        const good = received({ subtype });
        const check = (run: Run, whole: AgUsage) => {
          const got = received({ ...run, subtype });
          expect(got).toMatchObject({ refused: 0, reports: 0 });
          expect(got.whole).toEqual(whole);
          expect(got.turns).toEqual([expect.objectContaining({ outcome: expect.objectContaining({ type: subtype === "success" ? "success" : "error" }) })]);
        };
        for (const [member, name] of turnNames) check({ turn: { ...TOKENS, [member]: bad } }, gone(name, good.whole));
        for (const [member, name] of modelNames) check({ model: { ...MODEL, [member]: bad } }, { ...good.whole, byModel: { m: gone(name, good.whole?.byModel?.["m"]) } });
        check({ cost: bad }, gone("cost", good.whole));
        for (const [member] of turnNames) check({ step: { ...TOKENS, [member]: bad } }, good.whole ?? {});
      });
    }
  }

  it("zero is a real number and stays", () => {
    const zero = received({ turn: { ...TOKENS, output_tokens: 0 }, model: { ...MODEL, costUSD: 0 }, cost: 0 });
    expect(zero.whole).toMatchObject({ outputTokens: 0, costUsd: 0, byModel: { m: { costUsd: 0 } } });
  });

  it("two real numbers whose sum is too large for one leave the sum out", () => {
    const big = received({ turn: { ...TOKENS, input_tokens: Number.MAX_VALUE, cache_read_input_tokens: Number.MAX_VALUE } });
    expect(big).toMatchObject({ refused: 0, whole: { outputTokens: 7, cacheReadTokens: Number.MAX_VALUE } });
    expect(big.whole).not.toHaveProperty("inputTokens");
  });
});
