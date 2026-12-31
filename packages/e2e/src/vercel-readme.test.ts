/**
 * Runs the approval example of the AI SDK package's README, as printed, on the real
 * `streamText` with the SDK's mock model: several open requests, saved and restored as JSON,
 * then an answer, then the user's next message.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { isStepCount, streamText, tool, type ModelMessage, type TextStreamPart, type ToolCallPart, type ToolModelMessage, type ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { Reducer, type AgPausedAsk } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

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
