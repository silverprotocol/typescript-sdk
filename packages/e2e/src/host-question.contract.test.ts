// Contract cases of §10 item 121: a question that the host reports while no turn is open, after a turn that failed, and
// beside a run that fails.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, HOST_ASK, HOST_ASK_END, HOST_COMPLETE, type JsonValue, Reducer } from "@silverprotocol/core";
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

describe("a question that the host reports with no turn open", () => {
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
  const during = { duringRun: true };
  const ended = (askId: string): Raw => ({ type: HOST_ASK_END, askId });
  const failure = { type: "__host_error__", code: "E1", message: "Down." };
  const replyFailed = ["created", "failed"].map((step) => ({
    type: "raw_model_stream_event",
    data: { type: "model", event: { type: `response.${step}`, response: { id: "resp_0", status: step === "failed" ? "failed" : "in_progress", model: "m", output: [], ...(step === "failed" ? { error: { code: "server_error", message: "Down." } } : {}) } } },
  }));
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
  /** The natives of a second run: the same ones under ids of their own. */
  const next = (natives: readonly unknown[]): unknown[] => JSON.parse(JSON.stringify(natives).replace(/"(m1|e1|inv|u-[a-z]+|(?:resp|msg)_\w+)"/g, '"$1-2"')) as unknown[];
  const runOf = (asked: string[] = [], close = "success", named: string[] = []): Raw => ({ asked, close, named, counted: true });
  const alone = (asked: string[], close = "paused", named = asked): Raw => ({ asked, close, named, counted: false });
  /** The signs of a stream, each checked: what it is for, and that nothing of the question is in it. */
  const signsOf = (events: AgEvent[], without: AgEvent[]): Raw[] => {
    const signs = (events as unknown as Raw[]).filter((event) => /^ext\..+\.unparsed$/.test(String(event["type"])));
    expect(JSON.stringify(signs)).not.toContain("WORDS");
    expect(of(events, "error")).toEqual(of(without, "error")); // no error of the report's own
    return signs.map(({ unit }) => ({ unit }));
  };
  for (const [name, make, open, end] of packages) {
    const run = [...open, ...end];
    const plain = (): Raw => turnsOf(drive(make(), run))[0] as Raw;
    describe(name, () => {
      it("a question of a run that comes before it is asked in the run's turn", () => {
        const own = plain();
        expect(turnsOf(drive(make(), [question("q1", during), ...run]))).toEqual([{ ...own, asked: ["q1"], close: "paused", named: ["q1"] }]);
        // In either order the reader sees the same.
        expect(turnsOf(drive(make(), [...open, question("q1", during), ...end]))).toEqual([{ ...own, asked: ["q1"], close: "paused", named: ["q1"] }]);
      });
      it("a question of a run that never comes gets one turn, which closes as paused at the end", () => {
        const normalizer = make();
        const first = normalizer.push(question("q1", during) as never);
        expect(terminals(first)).toEqual([]);
        expect(turnsOf([...first, ...normalizer.flush()])).toEqual([alone(["q1"])]);
      });
      it("a question of a run that has ended before the run's first event is named by no close", () => {
        expect(turnsOf(drive(make(), [question("q1", during), ended("q1"), ...run]))).toEqual([{ ...plain(), asked: ["q1"] }]);
      });
      it("a question of its own before a run has a turn of its own, and the run says what it says without it", () => {
        const events = drive(make(), [question("q1"), ...run]);
        expect(turnsOf(events)).toEqual([alone(["q1"]), plain()]);
        const bare = (list: AgEvent[]): unknown[] => list.map(({ seq: _seq, ...event }) => event);
        const from = events.map((event) => event.type).lastIndexOf("turn.start");
        expect(bare(events.slice(from))).toEqual(bare(drive(make(), run)));
      });
      it("a question of its own that has ended before the run leaves a turn that closes well and counts nothing", () => {
        // A package may close the turn of such a question at once. Then it was still being asked, and the end comes too late.
        const isClosedAtOnce = terminals(make().push(question("q1") as never)).length > 0;
        expect(turnsOf(drive(make(), [question("q1"), ended("q1"), ...run]))).toEqual([isClosedAtOnce ? alone(["q1"]) : alone(["q1"], "success", []), plain()]);
      });
      it("a question of its own, then one of the run: the first stands alone, the second is the run's", () => {
        expect(turnsOf(drive(make(), [question("q1"), question("q2", during), ...run]))).toEqual([alone(["q1"]), { ...plain(), asked: ["q2"], close: "paused", named: ["q2"] }]);
      });
      it("after a run that failed the question is not asked, and leaves one sign without its words", () => {
        const before = drive(make(), [...open, failure]);
        for (const more of [{}, during]) {
          const events = drive(make(), [...open, failure, question("q1", more)]);
          expect(of(events, "hitl.ask")).toEqual([]);
          expect(turnsOf(events)).toEqual(turnsOf(before));
          expect(signsOf(events, before)).toEqual([{ unit: "event" }]);
        }
      });
      it("what is no question, and a second one under a used id, leave one sign each", () => {
        const before = drive(make(), [...open, question("q1"), ...end]);
        for (const odd of [{ type: HOST_ASK, ask: "WORDS" }, { type: HOST_ASK, ask: { askId: "q9", message: "WORDS" } }, question("q1", { message: "WORDS, others" })]) {
          const events = drive(make(), [...open, question("q1"), odd, ...end]);
          expect(turnsOf(events)).toEqual(turnsOf(before));
          expect(signsOf(events, before)).toEqual([{ unit: "event" }]);
        }
      });
      it("a used id stays used after its turn has closed", () => {
        const events = drive(make(), [question("q1"), ...run, question("q1", { message: "WORDS, others" })]);
        expect(of(events, "hitl.ask")).toHaveLength(1);
        expect(signsOf(events, [])).toEqual([{ unit: "event" }]);
      });
      it("between two runs a question has a turn of its own, and the second run keeps its close", () => {
        const events = turnsOf(drive(make(), [...run, question("q1", during), ...next(run)]));
        expect(events).toEqual([plain(), alone(["q1"]), plain()]);
      });
      it("after a run that failed, a question in the next run's turn is asked there, with no sign", () => {
        const failed = name === "openai-agents" ? replyFailed : [...open, failure]; // its host's word is about the whole instance
        const events = drive(make(), [...failed, ...next(open), question("q1"), ...next(end)]);
        expect(turnsOf(events)).toMatchObject([{ asked: [], close: "turn.error" }, { asked: ["q1"], close: "paused", named: ["q1"] }]);
        expect(signsOf(events, drive(make(), failed))).toEqual([]);
      });
      it("a run that the host says has failed closes its one turn as failed, whatever is being asked in it", () => {
        for (const asked of [[question("q1", during), ...open], [...open, question("q1", during)], [...open, question("q1")]]) {
          expect(turnsOf(drive(make(), [...asked, failure]))).toMatchObject([{ asked: ["q1"], close: "turn.error", named: [] }]);
        }
      });
      it("a failure that the host reports after a question of its own, with no run between, has a turn of its own", () => {
        const failed = { asked: [], close: "turn.error", named: [] };
        expect(turnsOf(drive(make(), [question("q1"), failure]))).toMatchObject([alone(["q1"]), failed]);
        const isClosedAtOnce = terminals(make().push(question("q1") as never)).length > 0;
        expect(turnsOf(drive(make(), [question("q1"), ended("q1"), failure]))).toMatchObject([isClosedAtOnce ? alone(["q1"]) : alone(["q1"], "success", []), failed]);
      });
    });
  }
});
