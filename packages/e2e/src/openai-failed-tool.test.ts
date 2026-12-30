/**
 * The README of the OpenAI package says that `outcome: "ok"` doesn't mean that a function
 * tool or a local MCP tool succeeded. This runs each failure that it names on the real
 * `@openai/agents` runner. If the SDK marks a failure one day, or the package reads such a
 * mark, a case here changes and the README has to follow.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Agent, Runner, shellTool, tool, type MCPServer, type Model } from "@openai/agents";
import { z } from "zod";
import { toJsonValue, type AgEvent } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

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
async function result(first: Output, setup: Partial<ConstructorParameters<typeof Agent>[0]>): Promise<{ outcome?: string | undefined; content?: unknown }> {
  const stream = await new Runner({ tracingDisabled: true }).run(new Agent({ ...setup, name: "A", model: scripted(first) }), "x", { stream: true });
  const normalizer = createOpenaiNormalizer({ invokeId: "i", threadId: "t" });
  const events: AgEvent[] = [];
  for await (const event of stream) events.push(...normalizer.push(toJsonValue(event)));
  events.push(...normalizer.flush());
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
  describe("with the README's way to show it", () => {
    const FAILED = "This tool call failed.";
    const showsFailure = {
      errorFunction: () => FAILED, // it threw, or its input didn't fit
      timeoutErrorFunction: () => FAILED,
      customDataExtractor: ({ output }: { output: unknown }) => (output === FAILED ? { isError: true } : undefined),
    };
    const shown = (execute: () => Promise<string>, more: { timeoutMs?: number } = {}) => ({ tools: [tool({ name: "t", description: "d", parameters, execute, ...more, ...showsFailure })] });
    it.each([
      ["works", call(), shown(async () => "R"), "ok", "R"],
      ["throws", call(), shown(fail), "error", FAILED],
      ["runs into its time limit", call(), shown(() => new Promise((ready) => setTimeout(() => ready("R"), 200)), { timeoutMs: 10 }), "error", FAILED],
      ["gets input that doesn't fit", call('{"n":"x"}'), shown(async () => "R"), "error", FAILED],
      // The two limits that the README names.
      ["returns the text itself", call(), shown(async () => FAILED), "error", FAILED],
      ["gets arguments that are no JSON", call('{"n":'), shown(async () => "R"), "ok", undefined],
    ])("%s", async (_, first, setup, outcome, text) => {
      const event = await result(first, setup);
      expect(event.outcome).toBe(outcome);
      if (text !== undefined) expect(event.content).toEqual([{ type: "text", text }]);
    });
    it("is what the README says", () => {
      const readme = readFileSync(new URL("../../openai-agents/README.md", import.meta.url), "utf8");
      for (const line of ["errorFunction: () => FAILED, //", "timeoutErrorFunction: () => FAILED,", "customDataExtractor: ({ output }: { output: unknown }) => (output === FAILED ? { isError: true } : undefined),"]) expect(readme).toContain(line);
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
