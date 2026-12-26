/**
 * Runs the approval example of the AI SDK package's README, as printed, on the real
 * `streamText` with the SDK's mock model: several open requests, saved and restored as JSON,
 * then an answer, then the user's next message.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isStepCount, streamText, tool, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { Reducer, type AgPausedAsk } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

const readme = readFileSync(new URL("../../vercel-ai/README.md", import.meta.url), "utf8");
const example = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((code) => code.includes("const answers = "));
const code = example[0]!.split("streamText(")[0]!.replaceAll(" as const", "");
const makeAnswers = new Function("storedMessages", "asks", "decisions", `${code}\nreturn answers;`) as (storedMessages: ModelMessage[], asks: Array<Pick<AgPausedAsk, "askId">>, decisions: Record<string, boolean>) => ModelMessage;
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
    const model = new MockLanguageModelV4({ doStream: async (options) => ((prompt = options.prompt as unknown as Prompt), { stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...replies.shift()!]) c.enqueue(p); c.close(); } }) as never }) });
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

  it("a run of two steps without an approval: the next message has its call and its result", async () => {
    const a = app();
    await a.run({ role: "user", content: "go" }, LOOK, TEXT);
    await a.run({ role: "user", content: "and now?" }, TEXT);
    expect(a.results()).toEqual(["c0 text"]);
    expect(a.calls()).toEqual(["c0"]);
  });
});
