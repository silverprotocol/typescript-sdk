/**
 * Runs the approval example of the AI SDK package's README, as printed, on the real
 * `streamText` with the SDK's mock model: several open requests, saved and restored as JSON,
 * then an answer, then the user's next message.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { experimental_createSteering, isStepCount, Output, streamText, tool, wrapLanguageModel, type ModelMessage, type TextStreamPart, type ToolCallPart, type ToolModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { AgEvent, inputStanding, reduce, Reducer, type AgPausedAsk } from "@silverprotocol/core";
import { createVercelInput, createVercelNormalizer, stepLimit, VERCEL_HOST_ERROR } from "@silverprotocol/vercel-ai";

const readme = readFileSync(new URL("../../vercel-ai/README.md", import.meta.url), "utf8");
const example = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((code) => code.includes("const answers = "));
const code = example[0]!.split("streamText(")[0]!.replaceAll(" as const", "");
const makeAnswers = new Function("storedMessages", "asks", "decisions", `${code}\nreturn answers;`) as (storedMessages: ModelMessage[], asks: Array<Pick<AgPausedAsk, "askId" | "metadata">>, decisions: Record<string, boolean>) => ModelMessage;
/** What the README says to keep of a run with ai 7. */
const kept = /`(await result\.\w+)` with ai 7/.exec(readme)![1]!;
const keep = new Function("result", `return (async () => ${kept})();`) as (result: unknown) => Promise<ModelMessage[]>;

type Prompt = Array<{ role: string; content: Array<{ type: string; toolCallId?: string; output?: { type: string } }> }>;
const FINISH = (unified: string) => ({ type: "finish", finishReason: { unified, raw: unified }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } });
const TEXT = [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", delta: "ok" }, { type: "text-end", id: "0" }, FINISH("stop")];
const LOOK = [{ type: "tool-call", toolCallId: "c0", toolName: "look", input: "{}" }, FINISH("tool-calls")];
const CALLS = [1, 2, 3].map((n) => ({ type: "tool-call", toolCallId: `c${n}`, toolName: "pay", input: JSON.stringify({ n }) }));

function app() {
  const paid: number[] = [];
  let looks = 0;
  const tools = { look: tool({ inputSchema: z.object({}), execute: async () => (looks++, "seen") }), pay: tool({ inputSchema: z.object({ n: z.number() }), needsApproval: true, execute: async ({ n }) => (paid.push(n), `paid ${n}`) }) };
  const fold = new Reducer();
  let stored = "[]", runs = 0;
  let prompt: Prompt | undefined;
  const run = async (add: ModelMessage, ...replies: unknown[][]) => {
    const messages = [...(JSON.parse(stored) as ModelMessage[]), add];
    const model = new MockLanguageModelV4({ doStream: async (options) => ((prompt = options.prompt as unknown as Prompt), { stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...(replies.shift() ?? TEXT)]) c.enqueue(p); c.close(); } }) as never }) });
    const errors: unknown[] = [];
    const result = streamText({ model, tools, messages, stopWhen: isStepCount(5), onError: ({ error }) => void errors.push(error) });
    const n = createVercelNormalizer({ invokeId: `run${++runs}`, threadId: "t" });
    for await (const part of result.fullStream) for (const e of n.push(part)) fold.push(e);
    for (const e of n.flush()) fold.push(e);
    expect(errors).toEqual([]);
    stored = JSON.stringify([...messages, ...(await keep(result))]);
  };
  const asks = () => fold.result().turns.flatMap((t) => (t.outcome?.type === "paused" ? t.outcome.asks : []));
  const results = () => prompt!.filter((m) => m.role === "tool").flatMap((m) => m.content).filter((c) => c.type === "tool-result").map((c) => `${c.toolCallId} ${c.output!.type}`).sort();
  const calls = () => prompt!.filter((m) => m.role === "assistant").flatMap((m) => m.content).filter((c) => c.type === "tool-call").map((c) => c.toolCallId);
  return { run, asks, results, calls, paid, fold, looked: () => looks, stored: () => JSON.parse(stored) as ModelMessage[] };
}

describe("the approval example in the AI SDK README", () => {
  it("is there once", () => expect(example).toHaveLength(1));

  it.each([true, false])("an answer for a tool that the provider runs reaches it: %s", async (approved) => {
    const stored: ModelMessage[] = [{ role: "user", content: "go" }, { role: "assistant", content: [{ type: "tool-call", toolCallId: "m", toolName: "mcp.pay", input: {}, providerExecuted: true }, { type: "tool-approval-request", approvalId: "r", toolCallId: "m" }] }];
    let prompt: Prompt = [];
    const model = new MockLanguageModelV4({ doStream: async (options) => ((prompt = options.prompt as unknown as Prompt), { stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...TEXT]) c.enqueue(p); c.close(); } }) as never }) });
    const answers = makeAnswers(stored, [{ askId: "r", metadata: { "vercel/providerExecuted": true } }], { r: approved });
    await streamText({ model, messages: [...stored, answers] }).consumeStream();
    expect(prompt.at(-1)!.content).toMatchObject([{ type: "tool-approval-response", approvalId: "r", approved }]);
  });

  it.each([
    ["all approved", [true, true, true], [1, 2, 3]],
    ["one refused", [true, false, true], [1, 3]],
    ["only the first decided", [true], [1]],
    ["none decided", [], []],
  ] as Array<[string, boolean[], number[]]>)("%s: only what got a yes runs, and the next message still has every result", async (_, yes, runs) => {
    const a = app();
    await a.run({ role: "user", content: "go" }, LOOK, [...CALLS, FINISH("tool-calls")]); // first a tool that needs no approval
    const asks = JSON.parse(JSON.stringify(a.asks())) as AgPausedAsk[];
    expect(asks.map((q) => q.toolCallId)).toEqual(["c1", "c2", "c3"]);
    await a.run(makeAnswers(a.stored(), asks, Object.fromEntries(asks.slice(0, yes.length).map((q, i) => [q.askId, yes[i]!]))), TEXT);
    expect([...a.paid].sort()).toEqual(runs);
    await a.run({ role: "user", content: "and now?" }, TEXT);
    expect(a.results()).toEqual(["c0 text", ...[1, 2, 3].map((n) => `c${n} ${runs.includes(n) ? "text" : "execution-denied"}`)]);
    expect([...a.paid].sort()).toEqual(runs);
    expect(a.fold.needsResync).toBe(false);
  });

  it.each([
    ["the first call asks", ["pay", "look"], ["x", "x"], false],
    ["the second call asks", ["look", "pay"], ["x", "x"], false],
    ["both ask", ["pay", "pay"], ["x", "x"], false],
    ["both ids empty", ["pay", "pay"], ["", ""], false],
    ["one call, its id empty", ["pay"], [""], false],
    ["control: two ids", ["pay", "pay"], ["x", "y"], true],
  ] as Array<[string, string[], string[], boolean]>)("an id twice in one reply, or an empty one, gets a no although the user says yes (%s)", async (_, names, ids, runs) => {
    const a = app();
    await a.run({ role: "user", content: "go" }, [...names.map((toolName, n) => ({ type: "tool-call", toolCallId: ids[n], toolName, input: JSON.stringify(toolName === "pay" ? { n } : {}) })), FINISH("tool-calls")]);
    const parts = a.stored().flatMap((m) => (m.role === "assistant" && Array.isArray(m.content) ? m.content : []));
    const asks = parts.flatMap((c) => (c.type === "tool-approval-request" ? [{ askId: c.approvalId }] : []));
    expect(asks).toHaveLength(names.filter((name) => name === "pay").length);
    const looked = a.looked();
    await a.run(makeAnswers(a.stored(), asks, Object.fromEntries(asks.map((q) => [q.askId, true]))), TEXT);
    await a.run({ role: "user", content: "and now?" }, TEXT);
    expect(a.paid).toEqual(runs ? [0, 1] : []);
    expect(a.looked()).toBe(looked);
  });

  it.each([
    ["one that is clear", ["x", "y"], true],
    ["one that is not", ["x", "x"], false],
    ["one that is no longer stored", undefined, false],
  ] as Array<[string, string[] | undefined, boolean]>)("the reply that asked decides, also when it isn't the last one: %s", (_, ids, yes) => {
    const reply: ModelMessage[] = ids === undefined ? [] : [{ role: "assistant", content: [...ids.map((toolCallId): ToolCallPart => ({ type: "tool-call", toolCallId, toolName: "pay", input: {} })), { type: "tool-approval-request", approvalId: "a", toolCallId: ids[0]! }] }];
    for (const later of [[], [{ role: "assistant", content: "Anything else?" }], [{ role: "assistant", content: [{ type: "text", text: "Anything else?" }] }]] as ModelMessage[][])
      expect(makeAnswers([{ role: "user", content: "go" }, ...reply, ...later], [{ askId: "a" }], { a: true })).toMatchObject({ role: "tool", content: [{ approvalId: "a", approved: yes }] });
  });

  it("an id of an earlier reply that comes again doesn't refuse the new request", () => {
    const pay = (approvalId: string): ModelMessage => ({ role: "assistant", content: [{ type: "tool-call", toolCallId: "x", toolName: "pay", input: {} }, { type: "tool-approval-request", approvalId, toolCallId: "x" }] });
    expect(makeAnswers([pay("a"), pay("b")], [{ askId: "b" }], { b: true })).toMatchObject({ content: [{ approvalId: "b", approved: true }] });
  });

  it("a run of two steps without an approval: the next message has its call and its result", async () => {
    const a = app();
    await a.run({ role: "user", content: "go" }, LOOK, TEXT);
    await a.run({ role: "user", content: "and now?" }, TEXT);
    expect(a.results()).toEqual(["c0 text"]);
    expect(a.calls()).toEqual(["c0"]);
  });
});

const closing = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((c) => c.includes("function closeCalls("));
type Ask = { askId: string; toolCallId?: string };
type Close = (seen?: TextStreamPart<ToolSet>[], answers?: ToolModelMessage) => ToolModelMessage[];
const closeCallsOf = (asks: Ask[], calls: ToolCallPart[], storedMessages: ModelMessage[] = []) => (new Function("asks", "calls", "storedMessages", `${stripTypeScriptTypes(closing[0]!)}\nreturn closeCalls;`) as (asks: Ask[], calls: ToolCallPart[], storedMessages: ModelMessage[]) => Close)(asks, calls, storedMessages);

/** An app whose model calls `look`, which needs no approval, whenever it gets a turn. */
function stoppable() {
  const ran: string[] = [];
  let turns = 0;
  const input = z.object({ n: z.number() });
  const tools = {
    look: tool({ inputSchema: input, execute: async ({ n }) => (ran.push(`look ${n}`), "seen") }),
    pay: tool({ inputSchema: input, needsApproval: true, execute: async ({ n }) => { ran.push(`pay ${n}`); if (n === 3) throw new Error("no money"); return `PAID ${n}`; } }),
  };
  const run = async (messages: ModelMessage[], replies: unknown[][], fail = false) => {
    const seen: TextStreamPart<ToolSet>[] = [];
    let prompt = "";
    const model = new MockLanguageModelV4({ doStream: async (o) => { turns++; prompt ||= JSON.stringify(o.prompt); if (fail) throw new Error("down"); return { stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...(replies.shift() ?? TEXT)]) c.enqueue(p); c.close(); } }) as never }; } });
    const errors: unknown[] = [];
    const result = streamText({ model, tools, messages, maxRetries: 0, stopWhen: isStepCount(3), onError: ({ error }) => void errors.push(error) });
    for await (const p of result.fullStream) seen.push(p as TextStreamPart<ToolSet>);
    const messagesOf = await keep(result).catch(() => []);
    return { seen, kept: JSON.parse(JSON.stringify(messagesOf)) as ModelMessage[], errors, prompt };
  };
  const ask = async (reply: unknown[]) => {
    const one = await run([{ role: "user", content: "go" }], [[...reply, FINISH("tool-calls")]]);
    const stored: ModelMessage[] = [{ role: "user", content: "go" }, ...one.kept];
    const last = stored.filter((m) => m.role === "assistant").at(-1)!.content;
    const calls = (Array.isArray(last) ? last : []).filter((p): p is ToolCallPart => p.type === "tool-call");
    const asks = one.seen.flatMap((p) => (p.type === "tool-approval-request" ? [{ askId: p.approvalId, toolCallId: p.toolCall.toolCallId }] : []));
    ran.length = 0; turns = 0;
    return { stored, calls, asks };
  };
  return { run, ask, ran, tools, turns: () => turns };
}
const PAY = (n: number) => ({ type: "tool-call", toolCallId: `p${n}`, toolName: "pay", input: JSON.stringify({ n }) });
const FREE = [{ type: "tool-call", toolCallId: "free", toolName: "look", input: '{"n":50}' }, FINISH("tool-calls")];

describe("closeCalls() in the AI SDK README", () => {
  it("is there once", () => expect(closing).toHaveLength(1));

  it("after a stop it asks no model and runs no tool, and the next message works", async () => {
    const a = stoppable();
    const { stored, calls, asks } = await a.ask([{ type: "tool-call", toolCallId: "l", toolName: "look", input: '{"n":7}' }, PAY(1), PAY(2)]);
    stored.push(...closeCallsOf(asks, calls)());
    expect([a.turns(), a.ran]).toEqual([0, []]);
    const next = await a.run([...stored, { role: "user", content: "and now?" }], [TEXT]);
    expect(next.errors).toEqual([]);
    expect(next.prompt.match(/execution-denied/g)).toHaveLength(2);
    expect(a.ran).toEqual([]);
  });

  it("control: a no sent as a run gives the model a turn, and a tool without approval runs", async () => {
    const a = stoppable();
    const { stored, asks } = await a.ask([PAY(1)]);
    await a.run([...stored, makeAnswers(stored, asks as AgPausedAsk[], {})], [FREE, TEXT]);
    expect([a.turns(), a.ran]).toEqual([2, ["look 50"]]);
  });

  it("when the answering run fails, the model still learns what ran, what failed and what was refused", async () => {
    const a = stoppable();
    const { stored, calls, asks } = await a.ask([PAY(1), PAY(2), PAY(3)]);
    const answers = makeAnswers(stored, asks as AgPausedAsk[], { [asks[0]!.askId]: true, [asks[2]!.askId]: true }) as ToolModelMessage;
    const failed = await a.run([...stored, answers], [], true);
    expect([failed.kept, a.ran]).toEqual([[], ["pay 1", "pay 3"]]);
    const next = await a.run([...stored, answers, ...closeCallsOf(asks, calls)(failed.seen, answers), { role: "user", content: "and now?" }], [TEXT]);
    expect(next.errors).toEqual([]);
    for (const text of ["PAID 1", "execution-denied", "The tool failed."]) expect(next.prompt).toContain(text);
    expect(a.ran).toEqual(["pay 1", "pay 3"]);
    expect(JSON.stringify(closeCallsOf(asks, calls)([], answers))).toContain("this may have run");
  });

  it("the finished steps of a run that was stopped or broke, as printed: the next request has each call once, with its result", async () => {
    const code = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((c) => c.includes("const finished"));
    expect(code).toHaveLength(1);
    for (const how of ["stop", "break"]) {
      const a = stoppable();
      const { stored, calls, asks } = await a.ask([PAY(1)]);
      const answers = makeAnswers(stored, asks as AgPausedAsk[], { [asks[0]!.askId]: true }) as ToolModelMessage;
      const stop = new AbortController();
      let step = 0;
      const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) {
        for (const p of [{ type: "stream-start", warnings: [] }, ...(step++ === 0 ? FREE : [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "half" }])]) c.enqueue(p);
        if (step === 1) return c.close();
        if (how === "stop") stop.abort();
        c.error(how === "stop" ? new DOMException("stopped", "AbortError") : new Error("cut"));
      } }) as never }) });
      const start = (options: Parameters<typeof streamText>[0]) => streamText({ ...options, maxRetries: 0, stopWhen: isStepCount(3), abortSignal: stop.signal, onError: () => {} });
      const { finished, result } = (new Function("streamText", "model", "tools", "storedMessages", `${stripTypeScriptTypes(code[0]!.replace(/^import .*$/m, ""))}\nreturn { finished, result };`) as (...args: unknown[]) => { finished: ModelMessage[]; result: ReturnType<typeof streamText> })(start, model, a.tools, [...stored, answers]);
      const seen: TextStreamPart<ToolSet>[] = [];
      try { for await (const p of result.stream) seen.push(p as TextStreamPart<ToolSet>); } catch { /* the broken one */ }
      await expect(Promise.resolve(result.responseMessages)).rejects.toThrow();
      expect(a.ran).toEqual(["pay 1", "look 50"]);
      const next = await a.run([...stored, answers, ...closeCallsOf(asks, calls)(seen, answers), ...finished, { role: "user", content: "and now?" }], [TEXT]);
      expect(next.errors).toEqual([]);
      for (const text of ["PAID 1", '"seen"']) expect(next.prompt.split(text), `${how} ${text}`).toHaveLength(2);
      expect(a.ran).toEqual(["pay 1", "look 50"]);
    }
  });

  it("names the calls that waited, each once, when several have one id", () => {
    const call = (toolName: string): ToolCallPart => ({ type: "tool-call", toolCallId: "x", toolName, input: {} });
    const seen: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: "x", toolName: "look", output: { type: "text", value: "seen" } }] };
    const [message] = closeCallsOf([{ askId: "a", toolCallId: "x" }, { askId: "b", toolCallId: "x" }], [call("look"), call("pay"), call("send")], [seen])();
    expect(message!.content).toMatchObject([{ toolName: "pay", output: { type: "execution-denied" } }, { toolName: "send", output: { type: "execution-denied" } }]);
    const old: ModelMessage = { role: "tool", content: [{ type: "tool-result", toolCallId: "x", toolName: "pay", output: { type: "text", value: "of an earlier reply" } }] };
    expect(closeCallsOf([{ askId: "a", toolCallId: "x" }], [call("pay")], [old])()[0]!.content).toMatchObject([{ toolName: "pay", output: { type: "execution-denied" } }]);
  });

  it("leaves out a call that the provider runs", () => {
    const call: ToolCallPart = { type: "tool-call", toolCallId: "h", toolName: "mcp.pay", input: {}, providerExecuted: true };
    expect(closeCallsOf([{ askId: "a", toolCallId: "h" }], [call])()).toEqual([]);
  });
});

describe("the README's example from a client's input to `streamText`", () => {
  const printed = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((block) => block.includes("function goOn("));
  const goOn = new Function("streamText", "createVercelInput", "createVercelNormalizer", `${stripTypeScriptTypes(printed[0]!).replace(/^import .*$/gm, "")}\nreturn goOn;`)(streamText, createVercelInput, createVercelNormalizer) as (
    ...given: [ModelMessage[], object[], { started: string[] }, (messages: ModelMessage[]) => Promise<boolean>, MockLanguageModelV4, ToolSet]
  ) => Promise<{ result: ReturnType<typeof streamText> } | undefined>;

  it("is there once", () => expect(printed).toHaveLength(1));

  it("the same yes comes twice, to two servers with the same stored pause: the tool runs once", async () => {
    let ran = 0;
    const tools = { pay: tool({ inputSchema: z.object({}), needsApproval: true, execute: async () => `paid ${++ran}` }) };
    const model = (...parts: unknown[]) => new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) { for (const part of [{ type: "stream-start", warnings: [] }, ...parts]) c.enqueue(part as never); c.close(); } }) }) });
    const ask = streamText({ model: model({ type: "tool-call", toolCallId: "c", toolName: "pay", input: "{}" }, FINISH("tool-calls")), tools, prompt: "go" });
    await ask.consumeStream();
    const pause: ModelMessage[] = [{ role: "user", content: "go" }, ...(await keep(ask))];
    const store = { now: JSON.stringify(pause) };
    const server = async (seen: string) => {
      const stored = JSON.parse(seen) as ModelMessage[];
      const askId = createVercelInput().openAsks({ messages: stored })[0]!.ask.askId;
      const replace = async (messages: ModelMessage[]) => (store.now === seen ? ((store.now = JSON.stringify(messages)), true) : false);
      const went = await goOn(stored, [{ answers: [{ askId, status: "resolved" }] }], { started: [] }, replace, model(...TEXT), tools);
      await went?.result.consumeStream();
      return went !== undefined;
    };
    const seen = store.now;
    expect(await Promise.all([server(seen), server(seen)])).toEqual([true, false]);
    expect(ran).toBe(1);
    // And a server that starts anew finds the yes in the store, not a question.
    expect(createVercelInput().openAsks({ messages: JSON.parse(store.now) as ModelMessage[] })).toMatchObject([{ mayHaveRun: true }]);
  });
});


describe("a question that a tool asks the person, in the AI SDK README", () => {
  const printed = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((block) => block.includes("const questionTools"));
  const { newNormalizer, converter, answersOf } = new Function("createVercelInput", "createVercelNormalizer", `${stripTypeScriptTypes(printed[0]!).replace(/^import .*$/gm, "")}\nreturn { newNormalizer, converter, answersOf };`)(createVercelInput, createVercelNormalizer) as {
    newNormalizer: () => ReturnType<typeof createVercelNormalizer>; converter: ReturnType<typeof createVercelInput>; answersOf: ReturnType<typeof createVercelInput>["answers"];
  };

  it("is there once", () => expect(printed).toHaveLength(1));

  it("the question goes out beside an approval, one answer isn't enough, and the reply reaches the model as the tool's result", async () => {
    let ran = 0;
    let prompt: Prompt = [];
    const tools = { ask_user: tool({ inputSchema: z.object({ question: z.string() }) }), pay: tool({ inputSchema: z.object({}), needsApproval: true, execute: async () => `paid ${++ran}` }) };
    const run = async (messages: ModelMessage[], report: readonly unknown[], ...parts: unknown[]) => {
      const model = new MockLanguageModelV4({ doStream: async (options) => ((prompt = options.prompt as unknown as Prompt), { stream: new ReadableStream({ start(c) { for (const part of [{ type: "stream-start", warnings: [] }, ...parts]) c.enqueue(part as never); c.close(); } }) }) });
      const result = streamText({ model, tools, messages });
      const n = newNormalizer();
      const events = report.flatMap((one) => n.push(one as never));
      for await (const part of result.fullStream) events.push(...n.push(part));
      events.push(...n.flush());
      return { events, stored: JSON.stringify([...messages, ...(await keep(result))]) };
    };
    const first = await run([{ role: "user", content: "go" }], [], { type: "tool-call", toolCallId: "q", toolName: "ask_user", input: '{"question":"Which one?"}' }, { type: "tool-call", toolCallId: "p", toolName: "pay", input: "{}" }, FINISH("tool-calls"));
    const turn = reduce(first.events).result.turns[0]!;
    const asks = turn.outcome?.type === "paused" ? turn.outcome.asks : [];
    expect(asks).toMatchObject([{ kind: "approval", toolCallId: "p" }, { kind: "text", toolCallId: "q", message: "Which one?" }]);
    expect(turn.outcome).not.toHaveProperty("openCalls");
    const pause = { messages: JSON.parse(first.stored) as ModelMessage[] };
    expect(converter.openAsks(pause).map(({ ask }) => ask.askId).sort()).toEqual(asks.map(({ askId }) => askId).sort());
    const reply = { answers: [{ askId: asks[1]!.askId, status: "resolved" as const, reply: "the red one" }] };
    expect(converter.check(pause, [reply], { started: [] }).missing).toHaveLength(1);
    expect(() => answersOf(pause, [reply], { started: [] })).toThrow();
    const { native, report } = answersOf(pause, [reply, { answers: [{ askId: asks[0]!.askId, status: "resolved" }] }], { started: [] });
    const second = await run(JSON.parse(JSON.stringify(native.messages)) as ModelMessage[], report, ...TEXT);
    expect(ran).toBe(1);
    const results = prompt.filter((m) => m.role === "tool").flatMap((m) => m.content).filter((c) => c.type === "tool-result");
    expect(results.find((c) => c.toolCallId === "q")?.output).toMatchObject({ type: "text", value: "the red one" });
    expect(results).toHaveLength(2);
    expect(second.events.filter((e) => e.type === "tool.done" && e.toolCallId === "q")).toMatchObject([{ outcome: "ok", content: [{ type: "text", text: "the red one" }] }]);
    expect(second.events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });
});

describe("a file that was uploaded before, in the AI SDK README", () => {
  const printed = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((block) => block.includes("function converterFor("));
  const converterFor = new Function("createVercelInput", `${stripTypeScriptTypes(printed[0]!).replace(/^import .*$/gm, "")}\nreturn converterFor;`)(createVercelInput) as (userId: string, load: (userId: string) => Promise<ReadonlyMap<string, Record<string, string>>>) => Promise<ReturnType<typeof createVercelInput>>;

  it("is there once", () => expect(printed).toHaveLength(1));

  it("the model gets a person's own file, and never one of somebody else", async () => {
    const files: Record<string, ReadonlyMap<string, Record<string, string>>> = { ann: new Map([["a1", { "mock-provider": "file-ann" }]]), ben: new Map() };
    const reach = async (userId: string) => {
      const { native, notApplied } = (await converterFor(userId, async (id) => files[id]!)).messages([{ id: "m", role: "user", content: [{ type: "text", text: "read it" }, { type: "file", source: { type: "file", fileId: "a1", mediaType: "application/pdf" } }] }]);
      let prompt = "";
      const model = new MockLanguageModelV4({ doStream: async (options) => ((prompt = JSON.stringify(options.prompt)), { stream: new ReadableStream({ start(c) { for (const part of [{ type: "stream-start", warnings: [] }, ...TEXT]) c.enqueue(part as never); c.close(); } }) }) });
      await streamText({ model, messages: native as ModelMessage[] }).consumeStream();
      return { prompt, left: notApplied.length };
    };
    const [ann, ben] = [await reach("ann"), await reach("ben")];
    expect(ann.prompt).toContain('{"type":"reference","reference":{"mock-provider":"file-ann"}}');
    expect(ann.left).toBe(0);
    expect(ben.prompt).toContain("read it");
    expect(ben.prompt).not.toContain("file-ann");
    expect(ben.left).toBe(1);
    for (const { prompt } of [ann, ben]) expect(prompt).not.toContain("a1");
  });
});

describe("the step limit in the AI SDK README, as printed", () => {
  const printed = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((block) => block.includes("function runWithLimit("));
  const runWithLimit = new Function("streamText", "createVercelNormalizer", "stepLimit", `${stripTypeScriptTypes(printed[0]!).replace(/^import .*$/gm, "")}\nreturn runWithLimit;`)(streamText, createVercelNormalizer, stepLimit) as (options: object, maxSteps: number, send: (event: AgEvent) => void) => Promise<void>;
  const run = async (maxSteps: number, ...replies: unknown[][]) => {
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...(replies.shift() ?? TEXT)]) c.enqueue(p); c.close(); } }) as never }) });
    const tools = { look: tool({ inputSchema: z.object({}), execute: async () => "seen" }), pay: tool({ inputSchema: z.object({ n: z.number() }), needsApproval: true, execute: async () => "paid" }), pick: tool({ inputSchema: z.object({}) }) };
    const events: AgEvent[] = [];
    await runWithLimit({ model, tools, messages: [{ role: "user", content: "go" }], onError() {} }, maxSteps, (event) => void events.push(event));
    return { events, turn: reduce(events).result.turns[0]!, end: events.filter((e) => /^turn\.(done|error)$/.test(e.type)) };
  };
  const again = (n: number) => LOOK.map((p) => ("toolCallId" in p ? { ...p, toolCallId: `c${n}` } : p));

  it("stands there once", () => expect(printed).toHaveLength(1));

  it("a run that would go on closes with the shared code", async () => {
    const { end } = await run(2, again(1), again(2), again(3));
    expect(end).toMatchObject([{ type: "turn.error", code: "step_limit", message: "The agent reached its step limit.", usage: { totalTokens: expect.any(Number) } }]);
  });

  it("a run that ends, waits or fails at its last step doesn't", async () => {
    expect((await run(2, again(1), TEXT)).turn.outcome).toEqual({ type: "success" });
    expect((await run(2, again(1), [...TEXT.slice(0, -1), FINISH("length")])).turn.outcome).toEqual({ type: "success" }); // cut on the same step
    expect((await run(1, [{ type: "tool-call", toolCallId: "p", toolName: "pick", input: "{}" }, FINISH("tool-calls")])).turn.outcome).toMatchObject({ type: "paused", openCalls: [{ toolCallId: "p" }] });
    expect((await run(1, [CALLS[0]!, FINISH("tool-calls")])).turn.outcome).toMatchObject({ type: "paused", asks: [{ toolCallId: "c1" }] });
    expect((await run(1, [{ type: "error", error: new Error("no") }, FINISH("error")])).end).toMatchObject([{ type: "turn.error" }]);
    expect((await run(1, [{ type: "error", error: new Error("no") }, FINISH("error")])).events.some((e) => "code" in e && e["code"] === "step_limit")).toBe(false);
  });

  it("a client's tool closes as paused and is named, with the SDK's word for why; the server's report follows with the next `seq`", async () => {
    const { events, turn } = await run(5, [{ type: "tool-call", toolCallId: "p", toolName: "pick", input: "{}" }, FINISH("tool-calls")]);
    expect(turn.outcome).toEqual({ type: "paused", asks: [], openCalls: [{ toolCallId: "p" }] });
    expect(events.find((e) => e.type === "ext.vercel.stopped-by")).toMatchObject({ stoppedBy: "tool-without-execute" });
    const report = (reportNumber: number, running?: { id: string }[]) => ({ type: "input.update", threadId: turn.threadId, seq: events.length + reportNumber, inputs: [{ inputId: "i1", reportNumber, turnIds: [turn.turnId], ...(running !== undefined ? { running } : {}), asks: [] }] }) as AgEvent;
    const standing = (...more: AgEvent[]) => inputStanding(reduce([...events, ...more]).result, "i1");
    expect(standing(report(0, [{ id: "job" }]))).toMatchObject({ standing: "working" });
    expect(standing(report(0, [{ id: "job" }]), report(1, []))).toMatchObject({ standing: "ended" });
    expect(standing(report(0))).toMatchObject({ standing: "unknown" });
    const late = { type: "tool.late.result", threadId: turn.threadId, toolCallId: "p", status: "completed", seq: events.length } as AgEvent;
    expect(reduce([...events, late])).toMatchObject({ needsResync: false, result: { lateResults: [{ toolCallId: "p", status: "completed" }] } });
  });
});

describe("a message while the run goes on, in the AI SDK README", () => {
  const code = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((c) => c.includes("function startRun("));
  type Start = (options: object, send: (event: AgEvent) => void, wasRead: (inputId: string) => void) => { addMessages: (inputId: string, messages: object[]) => Promise<{ type: string }[]>; done: Promise<void> };
  const user = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] });
  const start = (...args: Parameters<Start>) => (new Function("experimental_createSteering", "streamText", "createVercelInput", "createVercelNormalizer", `${stripTypeScriptTypes(code[0]!.replace(/^import .*$/gm, ""))}\nreturn startRun;`) as (...a: unknown[]) => Start)(experimental_createSteering, streamText, createVercelInput, createVercelNormalizer)(...args);

  it("the run takes it at its next step, and the sender hears it only then", async () => {
    expect(code).toHaveLength(1);
    const read: string[] = [], events: AgEvent[] = [], prompts: Prompt[] = [];
    let added: Promise<{ type: string }[]> | undefined;
    const model = new MockLanguageModelV4({ doStream: async (o) => (prompts.push(o.prompt as unknown as Prompt), { stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...(prompts.length === 1 ? LOOK : TEXT)]) c.enqueue(p); c.close(); } }) as never }) });
    const tools = { look: tool({ inputSchema: z.object({}), execute: async () => { added = run.addMessages("i7", [user("m", "and in blue")]); expect(read).toEqual([]); return "seen"; } }) };
    const run = start({ model, tools, messages: [{ role: "user", content: "go" }], stopWhen: isStepCount(5) }, (e) => void events.push(e), (id) => void read.push(id));
    await run.done;
    expect(read).toEqual(["i7"]);
    expect(await added).toMatchObject([{ type: "delivered" }]);
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1])).toContain("and in blue");
    expect(reduce(events)).toMatchObject({ needsResync: false, result: { turns: [{ outcome: { type: "success" } }] } });
    expect(await run.addMessages("i8", [user("n", "too late")])).toMatchObject([{ type: "not-delivered" }]);
    expect(read).toEqual(["i7"]);
  });
});

describe("a reply that begins again, in the AI SDK README", () => {
  it("the broken piece goes, the new answer stays, and the SDK's own messages hold no sign of it", async () => {
    const code = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((c) => c.includes("function retrySigns("));
    expect(code).toHaveLength(1);
    let calls = 0;
    const HALF = [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", delta: "The answer is wro" }, { type: "error", error: Object.assign(new Error("overloaded"), { isRetryable: true }) }];
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...[LOOK, HALF, TEXT][calls++]!]) c.enqueue(p); c.close(); } }) as never }) });
    const tools = { look: tool({ inputSchema: z.object({}), execute: async () => "seen" }) };
    const start = (options: Parameters<typeof streamText>[0]) => streamText({ ...options, stopWhen: isStepCount(5), onError: () => {} });
    const result = (new Function("openai", "streamText", "wrapLanguageModel", "tools", "storedMessages", `${stripTypeScriptTypes(code[0]!.replace(/^import .*$/gm, ""))}\nreturn result;`) as (...args: unknown[]) => ReturnType<typeof streamText>)(() => model, start, wrapLanguageModel, tools, [{ role: "user", content: "go" }]);
    const n = createVercelNormalizer({ invokeId: "i" });
    const events: AgEvent[] = [];
    for await (const part of result.stream) events.push(...n.push(part));
    events.push(...n.flush());
    expect(calls).toBe(3);
    const { needsResync, result: fold } = reduce(events);
    expect(needsResync).toBe(false);
    expect(JSON.stringify(fold)).not.toContain("The answer is wro");
    expect(fold.messages.flatMap((m) => m.content.map((b) => b.type))).toEqual(["tool-call", "tool-result", "text"]);
    expect(events.filter((e) => e.type === "message.remove")).toHaveLength(1);
    expect(JSON.stringify(await result.responseMessages)).not.toMatch(/app\.again|answer is wro/);
  });
});

describe("a notice of the app beside the answer, in the AI SDK README", () => {
  it("follows the run's events, folds as a message of its own, and leaves the run's turn as it was", async () => {
    const code = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((c) => c.includes("function noticeOf("));
    expect(code).toHaveLength(1);
    const { noticeOf, weather } = (new Function(`${stripTypeScriptTypes(code[0]!.replace(/^import .*$/gm, ""))}\nreturn { noticeOf, weather };`) as () => { noticeOf: (threadId: string, lastSeq: number, content: object[]) => AgEvent[]; weather: AgEvent[] })();
    for (const event of weather) expect(AgEvent.safeParse(event).success, event.type).toBe(true);
    const n = createVercelNormalizer({ invokeId: "i", threadId: "t" });
    const events: AgEvent[] = [];
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...TEXT]) c.enqueue(p); c.close(); } }) as never }) });
    for await (const part of streamText({ model, prompt: "go" }).stream) events.push(...n.push(part));
    events.push(...n.flush());
    const before = reduce(events).result;
    const { needsResync, result } = reduce([...events, ...noticeOf("t", events.at(-1)!.seq, [{ type: "data", name: "weather", data: { celsius: 9 } }])]);
    expect(needsResync).toBe(false);
    expect(result.messages.slice(0, -1)).toEqual(before.messages);
    expect(result.turns[0]).toEqual(before.turns[0]);
    expect(result.messages.at(-1)).toMatchObject({ role: "notice", noticeSource: "host", threadId: "t", content: [{ type: "data", name: "weather", data: { celsius: 9 } }] });
    expect(result.turns).toHaveLength(2);
  });
});

describe("the structured answer, in the AI SDK README", () => {
  const code = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((c) => c.includes("await result.output"));
  const run = (new Function("VERCEL_HOST_ERROR", "createVercelNormalizer", `${stripTypeScriptTypes(code[0]!.replace(/^import .*$/gm, ""))}\nreturn run;`) as (...given: unknown[]) => (result: object, send: (event: AgEvent) => void) => Promise<void>)(VERCEL_HOST_ERROR, createVercelNormalizer);
  const text = (json: string) => [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: json }, { type: "text-end", id: "t" }];
  const end = (unified: string) => ({ type: "finish", finishReason: { unified, raw: unified }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } });
  const events = async (parts: object[]): Promise<AgEvent[]> => {
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...parts]) c.enqueue(p); c.close(); } }) as never }) });
    const tools = { pay: tool({ inputSchema: z.object({}), needsApproval: true, execute: async () => "paid" }) };
    const out: AgEvent[] = [];
    await run(streamText({ model, tools, prompt: "go", onError() {}, output: Output.object({ schema: z.object({ n: z.number() }) }) }), (event) => out.push(event));
    return out;
  };
  const says = (all: AgEvent[]) => all.filter((e) => ["error", "turn.done", "turn.error", "turn.abort"].includes(e.type)).map((e) => (e.type === "turn.done" ? `done ${(e as unknown as { outcome: { type: string } }).outcome.type}` : e.type));

  it("a good answer is stored with the turn, and one that doesn't fit the schema is an error", async () => {
    expect(code).toHaveLength(1);
    const good = await events([...text('{"n":1}'), end("stop")]);
    expect(good.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success", result: { n: 1 } } });
    const wrong = await events([...text('{"n":"x"}'), end("stop")]);
    expect(says(wrong)).toEqual(["error", "turn.error"]);
    expect(wrong.at(-1)).toMatchObject({ message: "The answer failed." });
  });

  it("a run that waits for an approval, or that failed in the stream, is not reported as an error once more", async () => {
    expect(says(await events([{ type: "tool-call", toolCallId: "c", toolName: "pay", input: "{}" }, end("tool-calls")]))).toEqual(["done paused"]);
    expect(says(await events([...text("{"), { type: "error", error: new Error("x") }, end("error")]))).toEqual(["error", "turn.error"]);
  });
});
