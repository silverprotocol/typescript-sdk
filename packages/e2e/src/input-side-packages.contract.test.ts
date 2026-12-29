// Contract cases of the input side that bind a package and not a host: what a normalizer emits for a question that the
// host reports, and for an ADK call that waits for a person.
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { askedAgain, type AgPendingAsk, HOST_ASK_END, HOST_ASK, HOST_COMPLETE, type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

describe("a question that the host reports", () => {
  const ask = { type: HOST_ASK, ask: { askId: "q1", kind: "form", message: "Which size?" } };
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
  /** What a stream says of the question: how often it is asked, how each top-level turn closes, and which close names it. */
  const said = (events: AgEvent[]) => {
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
    expect(fold(events).needsResync).toBe(false);
    return { asked: of(events, "hitl.ask").map((one) => one["askId"]), closes: terminals(events).map((one) => (one["outcome"] as Raw | undefined)?.["type"] ?? one["type"]), named: terminals(events).map((one) => pausedAsks(one).map((each) => each["askId"])) };
  };
  /** The events that a stream has and the one without the odd report has not. */
  const signs = (events: AgEvent[], without: readonly unknown[], make: () => Normalizer): number => events.length - drive(make(), without).length;
  const ofCall = { type: HOST_ASK, ask: { askId: "q1", kind: "approval", toolCallId: "c1", message: "The server stopped, and by its record this call did not run. Run it now?" } };
  // What a reader of the whole stream sees. With no turn open it does not matter which call of the package says it.
  const inTurn = { asked: ["q1"], closes: ["paused"], named: [["q1"]] };
  const ofItsOwn = { asked: ["q1"], closes: ["success", "paused"], named: [[], ["q1"]] };
  for (const [name, make, open, end] of packages) {
    it(`${name}: reported before the run's end it is asked once, and the paused close names it`, () => {
      expect(said(drive(make(), [...open, ask, ...end]))).toEqual(inTurn);
    });
    it(`${name}: reported after the run's end it gets a turn of its own, which closes as paused`, () => {
      expect(said(drive(make(), [...open, ...end, ask]))).toEqual(ofItsOwn);
    });
    it(`${name}: reported without any run, as after a restart, it gets a turn of its own, and a reload keeps it`, () => {
      const events = drive(make(), [ask]);
      expect(said(events)).toEqual(inTurn);
      const stored = JSON.parse(JSON.stringify(fold(events).result())) as { turns: { outcome?: { asks?: Raw[] } }[] };
      expect(stored.turns.flatMap((turn) => turn.outcome?.asks ?? []).map((one) => one["askId"])).toEqual(["q1"]);
    });
    it(`${name}: one that names a call nobody has seen gets a turn of its own too, after the run's end and without any run`, () => {
      expect(said(drive(make(), [...open, ...end, ofCall]))).toEqual(ofItsOwn);
      const events = drive(make(), [ofCall]);
      expect(said(events)).toEqual(inTurn);
      expect(terminals(events).flatMap(pausedAsks).map((one) => one["toolCallId"])).toEqual(["c1"]);
      // Nothing ran, so the turn says nothing that a run would say.
      expect((events as unknown as Raw[]).filter((event) => /^(text|reasoning|step)\./.test(String(event["type"])) || event["usage"] !== undefined)).toEqual([]);
    });
    it(`${name}: one that names a call nobody has seen, reported in an open turn, is asked at once and not held back`, () => {
      const normalizer = make();
      const before = open.flatMap((one) => normalizer.push(one as never));
      const at = normalizer.push(ofCall as never);
      expect(of(at, "hitl.ask").map((one) => [one["askId"], one["toolCallId"], one["turnId"]])).toEqual([["q1", "c1", of(before, "turn.start").at(-1)?.["turnId"]]]);
      expect(said([...before, ...at, ...drive(normalizer, end)])).toEqual(inTurn);
    });
    it(`${name}: one that the host reports as answered is over, and the turn closes without it`, () => {
      const events = drive(make(), [...open, ask, { type: HOST_ASK_END, askId: "q1" }, ...end]);
      expect(said(events)).toEqual({ asked: ["q1"], closes: ["success"], named: [[]] });
    });
    it(`${name}: the same question reported twice in one turn is asked once, and the second report leaves one sign`, () => {
      const events = drive(make(), [...open, ask, ask, ...end]);
      expect(said(events)).toEqual(inTurn);
      expect(signs(events, [...open, ask, ...end], make)).toBe(1);
    });
    it(`${name}: a different second question under one id in the same turn is not asked, the first one stands, and the report leaves one sign`, () => {
      const other = { type: HOST_ASK, ask: { ...ask.ask, message: "Which colour?" } };
      const events = drive(make(), [...open, ask, other, ...end]);
      expect(said(events)).toEqual(inTurn);
      expect([...of(events, "hitl.ask"), ...terminals(events).flatMap(pausedAsks)].map((one) => one["message"])).toEqual([ask.ask.message, ask.ask.message]);
      expect(signs(events, [...open, ask, ...end], make)).toBe(1);
    });
    it(`${name}: the same after its answer in that turn, and with no run at all`, () => {
      const other = { type: HOST_ASK, ask: { ...ask.ask, message: "Which colour?" } };
      const answered = { type: HOST_ASK_END, askId: "q1" };
      for (const [before, after] of [[[...open, ask, answered], end], [[ask], []]] as [unknown[], unknown[]][]) {
        const events = drive(make(), [...before, other, ...after]);
        expect(of(events, "hitl.ask").map((one) => one["message"])).toEqual([ask.ask.message]);
        expect(terminals(events).flatMap(pausedAsks).map((one) => one["message"])).toEqual(before.includes(answered) ? [] : [ask.ask.message]);
        expect(signs(events, [...before, ...after], make)).toBe(1);
      }
    });
    it(`${name}: reported after the stream broke off and was flushed, it is never put into the turn that is closed`, () => {
      const n = make();
      const before = [...open.flatMap((native) => n.push(native as never)), ...n.flush()];
      const closed = terminals(before).map((one) => one["turnId"]);
      expect(closed).toHaveLength(1);
      const after = [...n.push(ask as never), ...n.flush()];
      // Whether it is asked at all isn't said here.
      expect(of(after, "hitl.ask").filter((one) => closed.includes(one["turnId"]))).toEqual([]);
      expect(fold([...before, ...after]).needsResync).toBe(false);
    });
    it(`${name}: the same question reported again in that turn, after its answer, is not asked again, and the report leaves one sign`, () => {
      const answered = { type: HOST_ASK_END, askId: "q1" };
      const events = drive(make(), [...open, ask, answered, ask, ...end]);
      expect(said(events)).toEqual({ asked: ["q1"], closes: ["success"], named: [[]] });
      expect(signs(events, [...open, ask, answered, ...end], make)).toBe(1);
    });
    it(`${name}: a report that is no question asks nothing, leaves one sign, and the run goes on`, () => {
      const broken = { type: HOST_ASK, ask: { askId: 7, note: "PLANTED" } };
      const events = drive(make(), [...open, broken, ...end]);
      expect(said(events)).toEqual({ asked: [], closes: ["success"], named: [[]] });
      expect(signs(events, [...open, ...end], make)).toBe(1);
    });
    it(`${name}: reported after the stream broke off and was flushed, it is not asked at all, and the report leaves one sign`, () => {
      const run = (more: unknown[]): AgEvent[] => {
        const n = make();
        return [...open.flatMap((one) => n.push(one as never)), ...n.flush(), ...more.flatMap((one) => n.push(one as never)), ...n.flush()];
      };
      const [without, events] = [run([]), run([ask])];
      expect(of(events, "hitl.ask")).toEqual([]);
      expect(events.length - without.length).toBe(1);
      expect(fold(events).needsResync).toBe(false);
    });
    it(`${name}: an answer for a question that nobody asked, or that is over, adds nothing to the stream`, () => {
      const answered = { type: HOST_ASK_END, askId: "q1" };
      for (const before of [[], [ask, answered]] as unknown[][]) {
        expect(drive(make(), [...open, ...before, answered, ...end])).toEqual(drive(make(), [...open, ...before, ...end]));
      }
      // While the question is open, the same report does change the stream: the close no longer names it.
      expect(drive(make(), [...open, ask, answered, ...end])).not.toEqual(drive(make(), [...open, ask, ...end]));
    });
    it(`${name} | finds a package that leaves out a question with no turn open`, () => {
      // The run alone: what such a package sends when the question comes too late, or with no run.
      expect(said(drive(make(), [...open, ...end]))).not.toEqual(ofItsOwn);
      expect(said(drive(make(), []))).not.toEqual(inTurn);
    });
  }
});

describe("a person's words that the framework repeats on its stream", () => {
  const done = { type: HOST_COMPLETE };
  const WORDS = "PLANTED words of a person";
  const parts = [{ type: "text", text: WORDS }];
  const person = { role: "user", content: parts, timestamp: 1 };
  const reply = [{ type: "text", text: "Hello." }];
  const counted = { input_tokens: 1, output_tokens: 1 };
  const adk = (author: string, role: string, text: string, more: Raw = {}): Raw => ({ invocationId: "inv", author, id: `e-${author}`, content: { role, parts: [{ text }] }, ...more });
  // The repeated message, and a run around it: what comes before it and what comes after.
  const packages: [string, () => Normalizer, unknown[], unknown[], unknown[]][] = [
    ["claude-agent-sdk", () => createClaudeNormalizer({ invokeId: "i1" }), [{ type: "user", uuid: "u-user", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: parts } }], [],
      [{ type: "assistant", uuid: "u-a", session_id: "s1", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: reply, stop_reason: null, usage: counted } },
        { type: "result", uuid: "u-r", session_id: "s1", parent_tool_use_id: null, subtype: "success", is_error: false, result: "Hello.", stop_reason: "end_turn", usage: counted, modelUsage: {}, total_cost_usd: 0, permission_denials: [] }]],
    ["google-adk", () => createAdkNormalizer({ invokeId: "i1", hostCompletion: true }), [adk("user", "user", WORDS)], [], [adk("agent", "model", "Hello.", { finishReason: "STOP" }), done]],
    ["pi", () => createPiNormalizer({ invokeId: "i1" }), [{ type: "message_start", message: person }, { type: "message_end", message: person }], [{ type: "agent_start" }, { type: "turn_start" }], [{ type: "agent_end", messages: [] }, done]],
  ];
  /** The events without the framework's own frames, and without their places in the stream. */
  const rest = (events: AgEvent[]): Raw[] => events.filter((one) => !one.type.startsWith("ext.")).map((one) => { const { seq: _seq, ...more } = one as unknown as Raw; return more; });
  it.each(packages)("%s: alone it opens no turn and closes none, also with the flush", (_name, make, words) => {
    expect(rest(drive(make(), words))).toEqual([]);
  });
  it.each(packages)("%s: in a run it changes nothing else, and its words stand in no other event", (_name, make, words, before, after) => {
    const events = rest(drive(make(), [...before, ...words, ...after]));
    expect(JSON.stringify(events)).not.toContain(WORDS);
    expect(events).toEqual(rest(drive(make(), [...before, ...after])));
  });
  // Two streams have no form for one, so there is nothing to feed. A recording that holds one makes these red.
  it.each(["openai", "vercel"])("%s: no recorded stream repeats a person's message", (name) => {
    const corpus = new URL("../corpus/", import.meta.url);
    const files = readdirSync(corpus).map((dir) => new URL(`${dir}/${name}.native.json`, corpus)).filter((file) => existsSync(file));
    expect(files.length).toBeGreaterThan(0);
    const holdsOne = (value: unknown): boolean => value !== null && typeof value === "object" && ((value as Raw)["role"] === "user" || (value as Raw)["author"] === "user" || Object.values(value).some(holdsOne));
    expect(holdsOne([{ message: person }])).toBe(true);
    for (const file of files) expect(holdsOne(JSON.parse(readFileSync(file, "utf8"))), file.pathname).toBe(false);
  });
});

describe("a question that the framework's own stream has shown", () => {
  const read = (path: string): unknown => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const shown: [string, () => Normalizer, unknown[]][] = [
    ["claude-agent-sdk", () => createClaudeNormalizer({ invokeId: "i" }), read("../corpus/defer-tool-sonnet5/claude.native.json") as unknown[]],
    ["openai-agents", () => createOpenaiNormalizer({ invokeId: "i" }), read("../corpus/approval-tool-gpt6sol/openai.native.json") as unknown[]],
    ["google-adk", () => createAdkNormalizer({ invokeId: "i" }), read("../corpus/workflow-pause-gemini38/adk.native.json") as unknown[]],
    ["vercel-ai", () => createVercelNormalizer({ invokeId: "i" }), (read("../fixtures/vercel-approval/ai-7.1.7.json") as { one: unknown[] }).one],
  ];
  it.each(shown)("%s: a host that reports it too, whenever it does, gets no second question and no second turn", (_name, make, recorded) => {
    const natives = recorded.filter((native) => !String((native as Raw)["type"]).startsWith("__host_"));
    const alone = drive(make(), natives);
    const [first, ...more] = terminals(alone).flatMap(pausedAsks);
    expect(first).toBeDefined();
    expect(more).toEqual([]);
    const report = { type: HOST_ASK, ask: first };
    const n = make();
    const late = [...natives.flatMap((native) => n.push(native as never)), ...n.flush(), ...n.push(report as never), ...n.flush()];
    for (const events of [drive(make(), [...natives, report]), late]) {
      expect(of(events, "hitl.ask").map((one) => one["askId"])).toEqual(of(alone, "hitl.ask").map((one) => one["askId"]));
      expect(terminals(events).map(pausedAsks)).toEqual([[first]]);
      expect(fold(events).needsResync).toBe(false);
    }
  });
});

describe("a question that core asks again after a stop", () => {
  const first: AgPendingAsk = { ask: { askId: "q1", kind: "approval", toolCallId: "c1", message: "Pay Bob?" }, key: "k1", mayHaveRun: true };
  const again = (one: AgPendingAsk) => askedAgain([one], ["k1"], () => true).get("k1");
  it("has an id of its own, so it is no second report under the old one", () => {
    const [one, other] = [again(first), again(first)];
    expect(new Set([first.ask.askId, one?.askId, other?.askId]).size).toBe(3);
    expect(one?.toolCallId).toBe("c1");
  });
  it("shown once more it is the same question, with the same id and the same words", () => {
    const one = again(first);
    if (one === undefined) throw new Error("it was not asked again");
    const { mayHaveRun: _, ...open } = first;
    expect(again({ ...open, ask: one })).toEqual(one);
  });
});

describe("an ADK call that waits for a person", () => {
  const events = (path: string, invokeId: string, done = true): AgEvent[] => drive(createAdkNormalizer({ invokeId, hostCompletion: done }), [...native(path), ...(done ? [{ type: HOST_COMPLETE }] : [])]);
  const pairs = [
    ["a sign-in", "adk-resume/credential-resume"],
    ["a sign-in beside a call that needs a yes", "adk-confirm-batch/credential-beside-gated"],
    ["a yes beside a call that needs none", "adk-confirm-batch/gated-beside-plain"],
  ] as const;
  for (const [name, path] of pairs) {
    for (const done of [true, false]) {
      it(`${name}: no call that the paused close asks about has a result in that turn${done ? "" : ", also without the host's report of the end"}`, () => {
        const first = events(`${path}.invoke1`, "i1", done);
        const last = terminals(first).at(-1);
        expect(pausedAsks(last).length).toBeGreaterThan(0);
        const waiting = waitingCalls(native(`${path}.invoke1`));
        expect(waiting.length).toBeGreaterThan(0);
        expect(of(first, "tool.done").filter((one) => waiting.includes(String(one["toolCallId"])))).toEqual([]);
        expect(fold(first).needsResync).toBe(false);
      });
    }
    it(`${name}: both runs in one fold hold one call and one result for it, and the result is in the second run's turn`, () => {
      const [first, second] = [events(`${path}.invoke1`, "i1"), events(`${path}.invoke2`, "i2")];
      const reader = fold(second, fold(first));
      expect(reader.needsResync).toBe(false);
      const later = of(second, "turn.start").map((one) => one["turnId"]);
      const waiting = waitingCalls(native(`${path}.invoke1`));
      for (const id of waiting) {
        const results = reader.result().messages.flatMap((message) => message.content.filter((block) => block.type === "tool-result" && block.toolCallId === id).map(() => message.turnId));
        expect([id, results.length, later.includes(results[0])]).toEqual([id, 1, true]);
      }
    });
  }
});

/** The calls that an event's own `actions` name as waiting for a sign-in or a yes. */
function waitingCalls(natives: JsonValue[]): string[] {
  const ids = (natives as unknown as { actions?: Record<string, Raw> }[]).flatMap(({ actions }) => [
    ...Object.keys(actions?.["requestedAuthConfigs"] ?? {}),
    ...Object.keys(actions?.["requestedToolConfirmations"] ?? {}),
  ]);
  return [...new Set(ids)];
}
