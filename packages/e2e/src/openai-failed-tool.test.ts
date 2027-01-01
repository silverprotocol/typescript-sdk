/**
 * The README of the OpenAI package says that `outcome: "ok"` doesn't mean that a function
 * tool or a local MCP tool succeeded. This runs each failure that it names on the real
 * `@openai/agents` runner. If the SDK marks a failure one day, or the package reads such a
 * mark, a case here changes and the README has to follow.
 */
import { describe, expect, it } from "vitest";
import { Agent, Runner, shellTool, tool, type MCPServer, type Model } from "@openai/agents";
import { z } from "zod";
import { toJsonValue, type AgEvent } from "@silverprotocol/core";
import { clientTool, createOpenaiInput, createOpenaiNormalizer, editable, markFailures, markServerFailures, type OpenaiGiven } from "@silverprotocol/openai-agents";

type NativeEvent = ReturnType<Model["getStreamedResponse"]> extends AsyncIterable<infer E> ? E : never;
type Output = Extract<NativeEvent, { type: "response_done" }>["response"]["output"];
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const done: Output = [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done" }] }];
const call = (args = '{"n":1}'): Output => [{ type: "function_call", callId: "c1", name: "t", arguments: args, status: "completed" }];
const shell: Output = [{ type: "shell_call", callId: "c1", status: "completed", action: { commands: ["ls"] } }];

function scripted(...replies: Output[]): Model {
  let n = 0;
  return {
    getResponse: () => Promise.reject(new Error("not used")),
    async *getStreamedResponse() {
      yield { type: "response_started" };
      yield { type: "response_done", response: { id: `r${++n}`, usage, output: replies.shift() ?? done } };
    },
  };
}
async function all(first: Output, setup: Partial<ConstructorParameters<typeof Agent>[0]>): Promise<AgEvent[]> {
  const stream = await new Runner({ tracingDisabled: true }).run(new Agent({ ...setup, name: "A", model: scripted(first) }), "x", { stream: true });
  const normalizer = createOpenaiNormalizer({ invokeId: "i", threadId: "t" });
  const events: AgEvent[] = [];
  for await (const event of stream) events.push(...normalizer.push(toJsonValue(event)));
  return [...events, ...normalizer.flush()];
}
async function result(first: Output, setup: Partial<ConstructorParameters<typeof Agent>[0]>): Promise<{ outcome?: string | undefined; content?: unknown }> {
  const events = await all(first, setup);
  const found = events.flatMap((e) => (e.type === "tool.done" ? [e] : []));
  expect(found).toHaveLength(1);
  return z.object({ outcome: z.string().optional(), content: z.unknown() }).parse(found[0]);
}
const parameters = z.object({ n: z.number() });
const own = (execute: () => Promise<string>, more: { timeoutMs?: number } = {}) => ({ tools: [tool({ name: "t", description: "d", parameters, execute, ...more })] });
const mcp = (callTool: MCPServer["callTool"]) => ({
  mcpServers: [
    {
      name: "s",
      cacheToolsList: false,
      connect: async () => {},
      close: async () => {},
      invalidateToolsCache: async () => {},
      listTools: async () => [{ name: "t", description: "d", inputSchema: { type: "object" as const, properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false } }],
      callTool,
    } satisfies MCPServer,
  ],
});
const fail = (): Promise<never> => Promise.reject(new Error("failed"));

describe("a tool that fails, on the OpenAI Agents SDK", () => {
  describe("made with `markFailures()`", () => {
    const markedTool = markFailures(tool);
    const SDK_SAYS = "An error occurred while running the tool.";
    const marked = (execute: () => Promise<string>, more: object = {}) => ({ tools: [markedTool({ name: "t", description: "d", parameters, execute, ...more })] });
    const guard = { name: "g", run: () => Promise.resolve({ behavior: { type: "rejectContent" as const, message: "No." } }) };
    it.each([
      ["works", call(), marked(async () => "R"), "ok", "R"],
      ["throws", call(), marked(fail), "error", SDK_SAYS],
      ["runs into its time limit", call(), marked(() => new Promise((ready) => setTimeout(() => ready("R"), 200)), { timeoutMs: 10 }), "error", undefined],
      ["gets input that doesn't fit", call('{"n":"x"}'), marked(async () => "R"), "error", SDK_SAYS],
      ["returns the SDK's own sentence", call(), marked(async () => SDK_SAYS), "ok", SDK_SAYS],
      ["is refused by its input guardrail", call(), marked(async () => "R", { inputGuardrails: [{ ...guard, type: "tool_input" }] }), "error", "No."],
      ["is refused by its output guardrail", call(), marked(async () => "R", { outputGuardrails: [{ ...guard, type: "tool_output" }] }), "ok", "No."],
      ["gets arguments that are no JSON", call('{"n":'), marked(async () => "R"), "ok", undefined],
      ["throws, with words of the app's own", call(), marked(fail, { errorFunction: () => "MINE" }), "error", "MINE"],
    ])("%s", async (_, first, setup, outcome, text) => {
      const event = await result(first, setup);
      expect(event.outcome).toBe(outcome);
      if (text !== undefined) expect(event.content).toEqual([{ type: "text", text }]);
    });

    it("of two calls only the one that failed is marked, and the app's own data stays", async () => {
      const two: Output = [1, 2].map((n) => ({ type: "function_call", callId: `c${n}`, name: "t", arguments: `{"n":${n}}`, status: "completed" }));
      const t = markedTool({ name: "t", description: "d", parameters, execute: ({ n }) => (n === 1 ? fail() : Promise.resolve("R")), customDataExtractor: () => ({ structuredContent: { mine: 1 } }) });
      const dones = (await all(two, { tools: [t] })).flatMap((e) => (e.type === "tool.done" ? [[e.toolCallId, e.outcome, e.structuredContent]] : []));
      expect(dones).toEqual([["c1", "error", { mine: 1 }], ["c2", "ok", { mine: 1 }]]);
    });

    it("a marked tool that calls another one: each has marks of its own", async () => {
      const inner = markedTool({ name: "inner", description: "d", parameters, execute: async () => "R" });
      const outer = (more: (context: never, details: never) => Promise<unknown>) =>
        markedTool({ name: "t", description: "d", parameters, execute: async (_, context, details) => { await more(context as never, details as never); return fail(); } });
      const t = outer((context, details) => inner.invoke(context, '{"n":1}', details));
      const unnamed = outer((context) => inner.invoke(context, '{"n":1}'));
      for (const one of [t, unnamed]) expect((await result(call(), { tools: [one] })).outcome).toBe("error");
    });

    it("a person's no stays a no, and what a client gave for the call stays its result", async () => {
      const convert = createOpenaiInput();
      const settled = async (wrap: (one: ReturnType<typeof tool>) => ReturnType<typeof tool>, how: object) => {
        const agent = new Agent({ name: "A", model: scripted(call()), tools: [wrap(markedTool({ name: "t", description: "d", parameters, needsApproval: true, execute: async () => "R" }))] });
        const runner = new Runner({ tracingDisabled: true });
        const paused = await runner.run(agent, "x", { stream: true });
        for await (const _ of paused);
        const [open] = convert.openAsks(paused.state);
        const { native, report } = convert.answers(paused.state, [{ forInputId: "in", ...("status" in how ? { answers: [{ askId: open?.ask.askId, ...how }] } : { results: [{ toolCallId: "c1", ...how }] }) }] as OpenaiGiven[], { inputIds: ["in"], started: [] });
        const n = createOpenaiNormalizer({ invokeId: "i" });
        const events = report.flatMap((e) => n.push(e));
        for await (const e of await runner.run(agent, native, { stream: true })) events.push(...n.push(toJsonValue(e)));
        return events.flatMap((e) => (e.type === "tool.done" ? [[e.outcome, JSON.stringify(e.content).includes("Turin")]] : []));
      };
      const same = (one: ReturnType<typeof tool>) => one;
      expect(await settled(same, { status: "declined" })).toEqual([["denied", false]]);
      expect(await settled(same, { status: "declined", reason: "Not now" })).toEqual([["denied", false]]);
      expect(await settled(same, { status: "resolved" })).toEqual([["ok", false]]);
      expect(await settled(clientTool, { content: [{ type: "text", text: "Turin" }] })).toEqual([["ok", true]]);
      expect(await settled((one) => editable(one, () => true), { status: "resolved", reply: { n: 2 } })).toEqual([["ok", false]]);
    });

    it("an end that comes after the time limit changes nothing, also for a later call with the same id", async () => {
      let options: { execute: (...args: unknown[]) => Promise<unknown>; customDataExtractor: (context: object) => Promise<unknown> } | undefined;
      let finish = (_: string): void => {};
      const make = markFailures((one: object) => void (options = one as typeof options));
      const calls = [new Promise<string>((ready) => (finish = ready)), fail()];
      calls[1]?.catch(() => {});
      make({ execute: () => calls.shift() });
      const runContext = {};
      const about = { toolCall: { callId: "c" } };
      const late = options!.execute({}, runContext, about);
      expect(await options!.customDataExtractor({ runContext, ...about })).toEqual({ isError: true });
      finish("late");
      await late;
      await options!.execute({}, runContext, about).catch(() => {});
      expect(await options!.customDataExtractor({ runContext, ...about })).toEqual({ isError: true });
      // A tool that isn't told its call: nothing can be said of it, so nothing is.
      make({ execute: async () => "R" });
      const other = {};
      await options!.execute({}, other);
      expect(await options!.customDataExtractor({ runContext: other, ...about })).toBeUndefined();
    });
  });

  describe("of an MCP server that goes through `markServerFailures()`", () => {
    const server = (gives: () => Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>, more: object = {}) => {
      const [one] = mcp(async () => (await gives()).content).mcpServers;
      return { ...one!, callToolResult: gives, ...more };
    };
    it.each([
      ["works", async () => ({ content: [{ type: "text" as const, text: "R" }] }), {}, "ok", "R"],
      ["says `isError`", async () => ({ content: [{ type: "text" as const, text: "bad" }], isError: true }), {}, "error", "bad"],
      ["throws", fail, {}, "error", "An error occurred while running the tool."],
      ["throws, and the server has words of its own", fail, { errorFunction: () => "MINE" }, "ok", "MINE"],
    ])("%s", async (_, gives, more, outcome, text) => {
      for (const times of [1, 2]) {
        const given = server(gives, more);
        const before = { ...given };
        const wrapped = times === 1 ? markServerFailures(given) : markServerFailures(markServerFailures(given));
        const event = await result(call(), { mcpServers: [wrapped as unknown as MCPServer] });
        expect([event.outcome, JSON.stringify(event.content).includes(JSON.stringify(text))]).toEqual([outcome, true]);
        expect(given).toEqual(before);
      }
    });
    it("a member with a setter can be written, on the server itself", () => {
      class Own {
        #level = 1;
        get level() { return this.#level; }
        set level(n: number) { this.#level = n; }
      }
      const given = new Own();
      const wrapped = markServerFailures(given);
      wrapped.level = 5;
      expect([given.level, wrapped.level]).toEqual([5, 5]);
    });
  });

  it.each([
    ["works", call(), own(async () => "R")],
    ["throws", call(), own(fail)],
    ["runs into its time limit", call(), own(() => new Promise((ready) => setTimeout(() => ready("R"), 200)), { timeoutMs: 10 })],
    ["gets input that doesn't fit", call('{"n":"x"}'), own(async () => "R")],
    ["is a local MCP tool that throws", call(), mcp(fail)],
    ["is a local MCP tool with isError", call(), mcp(async () => Object.assign([{ type: "text" as const, text: "bad" }], { isError: true }))],
  ])("%s: the result reads ok", async (name, first, setup) => {
    const event = await result(first, setup);
    expect(event.outcome).toBe("ok");
    expect(JSON.stringify(event.content).includes('"R"')).toBe(name === "works");
  });

  it("control: a shell command that throws is marked by the SDK, and reads error", async () => {
    const event = await result(shell, { tools: [shellTool({ shell: { run: fail } })] });
    expect(event.outcome).toBe("error");
  });
});
