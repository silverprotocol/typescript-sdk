// Contract cases of §10 item 132: a report about inputs that the host feeds while the invoke runs. It goes out where every
// turn has closed, alone and as it was fed; anywhere else it leaves one sign that holds nothing of it.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { type AgEvent, HOST_ASK, HOST_ASK_END, HOST_COMPLETE, HOST_INPUT_REPORT, type JsonValue, Reducer } from "@silverprotocol/core";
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
const terminals = (events: AgEvent[]): Raw[] => (events as unknown as Raw[]).filter((event) => ["turn.done", "turn.error", "turn.abort"].includes(String(event["type"])));

describe("a report about inputs that the host feeds", () => {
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
  const entry = (inputId: string, reportNumber: number, more: Raw = {}): Raw => ({ inputId, reportNumber, turnIds: ["t-9"], asks: [], running: [], ...more });
  const report = (...inputs: unknown[]): Raw => ({ type: HOST_INPUT_REPORT, inputs });
  const raw = (events: AgEvent[]): Raw[] => JSON.parse(JSON.stringify(events)) as Raw[];
  /** The natives of a second run: the same ones under ids of their own. */
  const next = (natives: readonly unknown[]): unknown[] => JSON.parse(JSON.stringify(natives).replace(/"(m1|e1|inv|u-[a-z]+|(?:resp|msg)_\w+)"/g, '"$1-2"')) as unknown[];
  const updates = (events: readonly Raw[]): Raw[] => events.filter(({ type }) => type === "input.update");
  const signs = (events: readonly Raw[]): Raw[] => events.filter(({ type }) => /^ext\..+\.unparsed$/.test(String(type)));
  /** A stream without what a report gave, numbered anew: the report has to change nothing else. */
  const rest = (events: readonly Raw[]): Raw[] => events.filter((event) => !updates([event]).length && !signs([event]).length).map((event, seq) => ({ ...event, seq }));
  const folded = (events: readonly Raw[]): Reducer => {
    expect(events.map(({ seq }) => seq)).toEqual(events.map((_, index) => index));
    const reader = fold(events as unknown as AgEvent[]);
    expect(reader.needsResync).toBe(false);
    return reader;
  };
  for (const [name, make, open, end] of packages) {
    const run = [...open, ...end];
    /** The events before a native, of its own push, and after it. */
    const around = (before: readonly unknown[], one: unknown, after: readonly unknown[] = []): { own: Raw[]; whole: Raw[] } => {
      const normalizer = make();
      const [first, own] = [raw(before.flatMap((each) => normalizer.push(each as never))), raw(normalizer.push(one as never))];
      return { own, whole: [...first, ...own, ...raw([...after.flatMap((each) => normalizer.push(each as never)), ...normalizer.flush()])] };
    };
    const isRefused = ({ own, whole }: { own: Raw[]; whole: Raw[] }, reason: string, without: readonly unknown[]): void => {
      expect(updates(whole)).toEqual([]);
      expect(own.filter((event) => signs([event]).length > 0)).toMatchObject([{ unit: "event", reason }]);
      expect(signs(whole)).toHaveLength(signs(raw(drive(make(), without))).length + 1);
      expect(JSON.stringify(signs(whole))).not.toContain("WORDS");
      expect(whole.filter(({ type }) => type === "error")).toEqual([]);
      expect(rest(whole)).toEqual(rest(raw(drive(make(), without))));
    };
    describe(name, () => {
      it("after the run's close it goes out at once, alone, as it was fed, and changes nothing else", () => {
        const fed = [entry("WORDS-1", 7), entry("WORDS-2", 3, { running: [{ id: "w9", toolCallId: "c9" }] })];
        const { own, whole } = around(run, report(...fed));
        expect(own).toHaveLength(1);
        expect(own[0]).toMatchObject({ type: "input.update", inputs: fed });
        expect(own[0]).not.toHaveProperty("turnId");
        expect(own[0]?.["threadId"]).toBe(raw(drive(make(), run)).find(({ type }) => type === "turn.start")?.["threadId"]);
        expect(rest(whole)).toEqual(raw(drive(make(), run)));
        folded(whole);
      });
      it("two of them go out in the order in which they came, whatever their numbers", () => {
        const events = raw(drive(make(), [...run, report(entry("a", 9)), report(entry("a", 2))]));
        expect(updates(events).map((one) => (one["inputs"] as Raw[])[0]?.["reportNumber"])).toEqual([9, 2]);
        folded(events);
      });
      it("between two runs it changes neither of them", () => {
        const events = raw(drive(make(), [...run, report(entry("a", 1)), ...next(run)]));
        expect(updates(events)).toHaveLength(1);
        expect(rest(events)).toEqual(raw(drive(make(), [...run, ...next(run)])));
        folded(events);
      });
      it("before any run, and while a run's turn is open, it is refused and never sent later", () => {
        isRefused(around([], report(entry("WORDS", 1)), run), "unplaced", run);
        isRefused(around(open, report(entry("WORDS", 1)), end), "unplaced", run);
      });
      it("in the turn of a run that waits in a question it is refused, and the turn stays as it is", () => {
        const waits = question("q1", during);
        isRefused(around([waits], report(entry("WORDS", 1)), run), "unplaced", [waits, ...run]);
      });
      it("one that is no report is refused as malformed", () => {
        for (const odd of ["WORDS", [{ inputId: "WORDS" }], [entry("WORDS", 1), 7]]) isRefused(around(run, { type: HOST_INPUT_REPORT, inputs: odd }), "malformed", run);
      });
      it("after a question of its own it closes that question's turn first", () => {
        for (const more of [{}, during]) {
          const { whole } = around([...run, question("q1", more)], report(entry("a", 1)));
          const types = whole.map(({ type }) => type);
          expect(terminals(whole as unknown as AgEvent[]).at(-1)).toMatchObject({ outcome: { type: "paused", asks: [{ askId: "q1" }] } });
          expect(types.indexOf("input.update")).toBe(types.lastIndexOf("turn.done") + 1);
          folded(whole);
        }
      });
      it("after a question of its own that has ended, that turn closes well and counts nothing", () => {
        // A package may close the turn of such a question at once, after a run also where it waits for one before.
        const isClosedAtOnce = terminals(drive(make(), [...run, question("q1")], false)).length > terminals(drive(make(), run, false)).length;
        const { whole } = around([...run, question("q1"), ended("q1")], report(entry("a", 1)));
        const last = terminals(whole as unknown as AgEvent[]).at(-1);
        expect((last?.["outcome"] as Raw)["type"]).toBe(isClosedAtOnce ? "paused" : "success");
        expect(last).not.toHaveProperty("usage");
        expect(updates(whole)).toHaveLength(1);
      });
      it("members that nobody knows are left out, and one sign names no more than the first of them", () => {
        const unknown = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`zzNew${index}`, "WORDS"]));
        const { own } = around(run, report(entry("a", 1, { running: [{ id: "w9", toolCallId: "c9", ...unknown }], ...unknown })));
        expect(updates(own).map((one) => one["inputs"])).toEqual([[entry("a", 1, { running: [{ id: "w9", toolCallId: "c9" }] })]]);
        expect(signs(own)).toMatchObject([{ unit: "member", reason: "unknown" }]);
        expect(JSON.stringify(own)).not.toContain("WORDS");
      });
      it("control: a stream without a report holds none", () => {
        const normalizer = make();
        const events = raw(run.flatMap((one) => normalizer.push(one as never)));
        expect(updates([...events, ...raw(normalizer.flush())])).toEqual([]);
      });
    });
  }
});
