// Contract cases of two rules about questions that a host reports: the end of a question that can't be read, and, for
// Claude, a question of the main agent between two runs.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, HOST_ASK, HOST_ASK_END, HOST_CANCELLED, HOST_COMPLETE, HOST_ERROR, type JsonValue, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Raw = Record<string, unknown>;
interface Normalizer {
  push(native: never): AgEvent[];
  flush(): AgEvent[];
}

const native = (path: string): JsonValue[] => {
  const read = JSON.parse(readFileSync(new URL(`../fixtures/${path}.native.json`, import.meta.url), "utf8")) as JsonValue[] | { events: JsonValue[] };
  return Array.isArray(read) ? read : read.events;
};
const drive = (normalizer: Normalizer, natives: readonly unknown[], flush = true): AgEvent[] => [
  ...natives.flatMap((one) => normalizer.push(one as never)),
  ...(flush ? normalizer.flush() : []),
];
const fold = (events: AgEvent[], reader = new Reducer()): Reducer => {
  for (const event of events) reader.push(event);
  return reader;
};
const of = (events: AgEvent[], type: string): Raw[] => (events as unknown as Raw[]).filter((event) => event["type"] === type);
const terminals = (events: AgEvent[]): Raw[] => (events as unknown as Raw[]).filter((event) => ["turn.done", "turn.error", "turn.abort"].includes(String(event["type"])));
const pausedAsks = (terminal: Raw | undefined): Raw[] => {
  const outcome = terminal?.["outcome"] as { type?: string; asks?: Raw[] } | undefined;
  return outcome?.type === "paused" ? (outcome.asks ?? []) : [];
};

describe("the end of a question that can't be read", () => {
  const done = { type: HOST_COMPLETE };
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const pi = (content: Raw[]): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 1 });
  const claude = (type: string, more: Raw): Raw => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
  const spoken = [{ type: "text", text: "Hello." }];
  const counted = { input_tokens: 1, output_tokens: 1 };
  /** What the run gives before its end, and what says that it has ended. */
  const packages: [string, () => Normalizer, unknown[], unknown[]][] = [
    ["claude-agent-sdk", () => createClaudeNormalizer({ invokeId: "i1" }),
      [claude("assistant", { message: { id: "m1", type: "message", role: "assistant", model: "m", content: spoken, stop_reason: null, usage: counted } })],
      [claude("result", { subtype: "success", is_error: false, result: "Hello.", stop_reason: "end_turn", usage: counted, modelUsage: {}, total_cost_usd: 0, permission_denials: [] })]],
    ["google-adk", () => createAdkNormalizer({ invokeId: "i1", hostCompletion: true }),
      [{ invocationId: "inv", author: "agent", id: "e1", content: { role: "model", parts: spoken.map(({ text }) => ({ text })) }, partial: true },
        { invocationId: "inv", author: "agent", id: "e1", content: { role: "model", parts: spoken.map(({ text }) => ({ text })) }, finishReason: "STOP" }], [done]],
    ["openai-agents", () => createOpenaiNormalizer({ invokeId: "i1", hostCompletion: true }), native("openai-one-turn/0.25.0/text"), [done]],
    ["pi", () => createPiNormalizer({ invokeId: "i1" }),
      [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: pi([]) }, { type: "message_end", message: pi(spoken) }],
      [{ type: "turn_end", message: pi(spoken), toolResults: [] }, { type: "agent_end", messages: [] }, done]],
    ["vercel-ai", () => createVercelNormalizer({ invokeId: "i1" }),
      [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", text: "Hello." }, { type: "text-end", id: "t" }],
      [{ type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, response: { id: "r", modelId: "m", timestamp: "2026-01-01T00:00:00.000Z" } },
        { type: "finish", finishReason: "stop", rawFinishReason: "stop", totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }]],
  ];
  const question = (askId: string, more: Raw = {}): Raw => ({ type: HOST_ASK, ask: { askId, kind: "form", message: "WORDS of a question?", ...more } });
  const ended = (askId: string): Raw => ({ type: HOST_ASK_END, askId });
  /** The top-level turns of a stream: what was asked in each, and how it closed. */
  const turnsOf = (events: AgEvent[]): Raw[] => {
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
    expect(fold(events).needsResync).toBe(false);
    const raw = events as unknown as Raw[];
    return raw.filter((event) => event["type"] === "turn.start" && event["parentTurnId"] === undefined).map(({ turnId }) => {
      const close = raw.filter((event) => ["turn.done", "turn.error", "turn.abort"].includes(String(event["type"])) && event["turnId"] === turnId);
      expect(close).toHaveLength(1);
      return {
        asked: raw.filter((event) => event["type"] === "hitl.ask" && event["turnId"] === turnId).map((event) => event["askId"]),
        close: (close[0]?.["outcome"] as Raw | undefined)?.["type"] ?? close[0]?.["type"], named: pausedAsks(close[0]).map((one) => one["askId"]), counted: close[0]?.["usage"] !== undefined,
      };
    });
  };
  /** The signs of a stream, each checked: what it is for, and that nothing of the question is in it. */
  const signsOf = (events: AgEvent[], without: AgEvent[]): Raw[] => {
    const signs = (events as unknown as Raw[]).filter((event) => /^ext\..+\.unparsed$/.test(String(event["type"])));
    expect(JSON.stringify(signs)).not.toContain("WORDS");
    expect(of(events, "error")).toEqual(of(without, "error")); // no error of the report's own
    return signs.map(({ unit }) => ({ unit }));
  };
  for (const [name, make, open, end] of packages) {
    const before = [...open, question("q1")];
    it(`${name}: it leaves one sign that holds nothing of it, and the question stays open`, () => {
      const throws = Object.defineProperty({ type: HOST_ASK_END }, "askId", { enumerable: true, get: () => { throw new Error("WORDS"); } });
      const without = drive(make(), [...before, ...end]);
      for (const odd of [{ type: HOST_ASK_END }, { type: HOST_ASK_END, askId: 4711, more: "WORDS" }, { type: HOST_ASK_END, askId: null }, { type: HOST_ASK_END, askId: { a: "WORDS" } }, throws]) {
        const events = drive(make(), [...before, odd, ...end]);
        expect(turnsOf(events)).toEqual(turnsOf(without));
        expect(signsOf(events, without)).toEqual([{ unit: "event" }]);
        const [sign] = (events as unknown as Raw[]).filter((event) => /^ext\..+\.unparsed$/.test(String(event["type"])));
        expect(sign).toMatchObject({ reason: "malformed" });
        expect([undefined, HOST_ASK_END]).toContain(sign?.["name"]);
        expect(JSON.stringify(sign)).not.toContain("4711");
      }
    });
    it(`${name}: one that can be read and names no open question gives nothing`, () => {
      const without = drive(make(), [...before, ...end]);
      for (const askId of ["q9", ""]) expect(drive(make(), [...before, ended(askId), ...end])).toEqual(without);
    });
  }
});

/** The host's word that the question is the main agent's, beside the question in its event. */
const MAIN_AGENT = { ofMainAgent: true };

describe("claude: a question between two runs of one session", () => {
  const make = (): Normalizer => createClaudeNormalizer({ invokeId: "i1" });
  const frame = (type: string, uuid: string, more: Raw): Raw => ({ type, uuid, session_id: "s1", parent_tool_use_id: null, ...more });
  const usage = { input_tokens: 1, output_tokens: 1 };
  const says = (id: string): Raw => frame("assistant", `u-${id}`, { message: { id, type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "Hello." }], stop_reason: null, usage } });
  const over = (uuid: string, more: Raw = {}): Raw => frame("result", uuid, { subtype: "success", is_error: false, result: "Hello.", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], ...more });
  const failed = [says("m1"), over("r1", { subtype: "error_during_execution", is_error: true, result: undefined, errors: ["Down."] })];
  const stoppedAt = [says("m1"), { type: HOST_CANCELLED }];
  const stopped = [...stoppedAt, over("r1", { subtype: "error_during_execution", is_error: true, result: undefined, errors: [], terminal_reason: "aborted_streaming" })];
  const second = [says("m2"), over("r2")];
  const asks = (askId: string, more: Raw = {}): Raw => ({ type: HOST_ASK, ask: { askId, kind: "approval", toolCallId: `c-${askId}`, message: "WORDS", duringRun: true }, ...more });
  const signs = (events: AgEvent[]): number => events.filter(({ type }) => /^ext\..+\.unparsed$/.test(type)).length;
  const turns = (events: AgEvent[]): [unknown[], unknown][] => {
    expect(fold(events).needsResync).toBe(false);
    const raw = events as unknown as Raw[];
    return raw.filter(({ type }) => type === "turn.start").map(({ turnId }) => [raw.filter((one) => one["type"] === "hitl.ask" && one["turnId"] === turnId).map((one) => one["askId"]), terminals(raw.filter((one) => one["turnId"] === turnId) as unknown as AgEvent[]).map((one) => (one["outcome"] as Raw | undefined)?.["type"] ?? one["type"])[0]]);
  };
  const ASKED: [string, Raw[]][] = [["failed", failed], ["was stopped, and has said its end", stopped], ["ended well", [says("m1"), over("r1")]]];
  it.each(ASKED)("after a run that %s, the main agent's question is asked, in the turn of the run that starts", (_how, first) => {
    const events = drive(make(), [...first, asks("q1", MAIN_AGENT), ...second]);
    expect(turns(events)).toEqual([turns(drive(make(), first))[0], [["q1"], "paused"]]);
    expect(signs(events)).toBe(signs(drive(make(), first)));
    expect(JSON.stringify(events)).not.toContain(Object.keys(MAIN_AGENT)[0]);
  });
  const REFUSED: [string, Raw[], Raw][] = [["without the host's word", failed, {}], ["before the stopped run has said its end", stoppedAt, MAIN_AGENT], ["after the host's own word of a failure", [says("m1"), { type: HOST_ERROR, code: "E1", message: "Down." }], MAIN_AGENT]];
  it.each(REFUSED)("%s it is refused, with one sign", (_when, first, more) => {
    const [without, events] = [drive(make(), first), drive(make(), [...first, asks("q1", more)])];
    expect(events.filter(({ type }) => type === "hitl.ask")).toEqual([]);
    expect(signs(events)).toBe(signs(without) + 1);
  });
  it("after a paused run a new question is asked, and one under a used id is not", () => {
    const paused = [says("m1"), { type: HOST_ASK, ask: { askId: "p1", kind: "form", message: "WORDS" } }, over("r1")];
    expect(turns(drive(make(), [...paused, asks("q1", MAIN_AGENT), ...second]))).toEqual([[["p1"], "paused"], [["q1"], "paused"]]);
    const again = drive(make(), [...paused, asks("p1", MAIN_AGENT), ...second]);
    expect(turns(again)).toEqual([[["p1"], "paused"], [[], "success"]]);
    expect(signs(again)).toBe(1);
  });
});
