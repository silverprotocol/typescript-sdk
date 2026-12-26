/**
 * The five real engines, each set up as an app would: streaming on, one tool,
 * and the approval the framework itself offers. Only the model is scripted
 * (model.ts). Each engine takes a conversation and gives the AgJSON events of
 * every run of it, made by our package's normalizer as its README says.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createSdkMcpServer, query, tool as claudeTool, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { Agent as OpenAiAgent, OpenAIProvider, Runner, setTracingDisabled, tool as openAiTool } from "@openai/agents";
import { FunctionTool, InMemoryRunner, LlmAgent, StreamingMode, type Event as AdkEvent } from "@google/adk";
import { createAnthropic } from "@ai-sdk/anthropic";
import { stepCountIs, streamText, tool as vercelTool, type ModelMessage } from "ai";
import { Agent as PiAgent, type StreamFn } from "@earendil-works/pi-agent-core";
import { getModels } from "@earendil-works/pi-ai/compat";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { createPiNormalizer, PI_HOST_ASK } from "@silverprotocol/pi";
import type { AgEvent } from "@silverprotocol/core";

/** What the user does: a message, then an answer to the approval that the run asked for, if it asked. */
export interface Conversation {
  message: string;
  /** The tool's work. It throws for the failing tool. */
  weather(city: string): string;
  /** Set when the tool needs a person's yes; the run stops, and a second run carries the answer. */
  approval?: "approve";
}

/** Each run's events. */
export type Engine = (modelUrl: string, c: Conversation) => Promise<AgEvent[][]>;

const TOOL = "weather";
const DESCRIPTION = "The weather in a city.";
const INSTRUCTIONS = "You answer questions about the weather.";
const KEY = "scripted";
const CLAUDE_MODEL = "claude-haiku-5-5";

const claude: Engine = async (modelUrl, c) => {
  const home = mkdtempSync(join(tmpdir(), "sp-parity-"));
  try {
    const runs: AgEvent[][] = [];
    let session: string | undefined;
    const run = async (decision: "defer" | "allow" | undefined) => {
      const server = createSdkMcpServer({
        name: "app",
        tools: [claudeTool(TOOL, DESCRIPTION, { city: z.string() }, async ({ city }) => ({ content: [{ type: "text" as const, text: c.weather(city) }] }))],
      });
      const decide: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...(decision !== undefined ? { permissionDecision: decision } : {}) } });
      const n = createClaudeNormalizer({ invokeId: `run${runs.length + 1}` });
      const events: AgEvent[] = [];
      for await (const m of query({
        prompt: session === undefined ? c.message : "",
        options: {
          model: CLAUDE_MODEL,
          systemPrompt: INSTRUCTIONS,
          mcpServers: { app: server },
          tools: [],
          allowedTools: [`mcp__app__${TOOL}`],
          settingSources: [],
          includePartialMessages: true,
          maxTurns: 6,
          ...(decision !== undefined ? { hooks: { PreToolUse: [{ hooks: [decide] }] } } : {}),
          ...(session !== undefined ? { resume: session } : {}),
          env: { PATH: process.env["PATH"], HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
        },
      })) {
        if ("session_id" in m && typeof m.session_id === "string") session = m.session_id;
        events.push(...n.push(m));
      }
      runs.push([...events, ...n.flush()]);
    };
    await run(c.approval === undefined ? undefined : "defer");
    if (c.approval !== undefined) await run("allow");
    return runs;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const openai: Engine = async (modelUrl, c) => {
  setTracingDisabled(true);
  const runner = new Runner({ modelProvider: new OpenAIProvider({ apiKey: KEY, baseURL: modelUrl, useResponses: true }) });
  const agent = new OpenAiAgent({
    name: "assistant",
    instructions: INSTRUCTIONS,
    model: "gpt-6.1-terra",
    tools: [openAiTool({ name: TOOL, description: DESCRIPTION, parameters: z.object({ city: z.string() }), needsApproval: c.approval !== undefined, execute: async ({ city }) => c.weather(city) })],
  });
  const runs: AgEvent[][] = [];
  const read = async (stream: AsyncIterable<unknown> & { completed: Promise<unknown> }) => {
    const n = createOpenaiNormalizer({ invokeId: `run${runs.length + 1}` });
    const events: AgEvent[] = [];
    for await (const e of stream) events.push(...n.push(e as never));
    await stream.completed;
    runs.push([...events, ...n.flush()]);
  };
  const first = await runner.run(agent, c.message, { stream: true });
  await read(first);
  if (c.approval !== undefined) {
    for (const i of first.interruptions) first.state.approve(i);
    await read(await runner.run(agent, first.state, { stream: true }));
  }
  return runs;
};

const adk: Engine = async (modelUrl, c) => {
  process.env["GOOGLE_GEMINI_BASE_URL"] = modelUrl;
  process.env["GOOGLE_API_KEY"] = KEY;
  const agent = new LlmAgent({
    name: "assistant",
    model: "gemini-3.8-flash",
    instruction: INSTRUCTIONS,
    tools: [new FunctionTool({ name: TOOL, description: DESCRIPTION, parameters: z.object({ city: z.string() }), requireConfirmation: c.approval !== undefined, execute: async ({ city }) => c.weather(city) })],
  });
  const runner = new InMemoryRunner({ agent, appName: "parity" });
  const session = await runner.sessionService.createSession({ appName: "parity", userId: "user" });
  const runs: AgEvent[][] = [];
  let asked: string | undefined;
  const run = async (parts: Array<Record<string, unknown>>) => {
    const n = createAdkNormalizer({ hostCompletion: true });
    const events: AgEvent[] = [];
    for await (const e of runner.runAsync({ userId: "user", sessionId: session.id, newMessage: { role: "user", parts }, runConfig: { streamingMode: StreamingMode.SSE } })) {
      asked = (e as AdkEvent).content?.parts?.find((p) => p.functionCall?.name === "adk_request_confirmation")?.functionCall?.id ?? asked;
      events.push(...n.push(e as never));
    }
    runs.push([...events, ...n.push({ type: "__host_complete__" } as never), ...n.flush()]);
  };
  await run([{ text: c.message }]);
  if (c.approval !== undefined) await run([{ functionResponse: { id: asked, name: "adk_request_confirmation", response: { confirmed: true } } }]);
  return runs;
};

const vercel: Engine = async (modelUrl, c) => {
  const model = createAnthropic({ apiKey: KEY, baseURL: `${modelUrl}/v1` })(CLAUDE_MODEL);
  const tools = { [TOOL]: vercelTool({ description: DESCRIPTION, inputSchema: z.object({ city: z.string() }), needsApproval: c.approval !== undefined, execute: async ({ city }) => c.weather(city) }) };
  const messages: ModelMessage[] = [{ role: "user", content: c.message }];
  const runs: AgEvent[][] = [];
  const run = async (): Promise<string[]> => {
    const n = createVercelNormalizer({ invokeId: `run${runs.length + 1}` });
    const result = streamText({ model, system: INSTRUCTIONS, tools, messages, stopWhen: stepCountIs(6) });
    const events: AgEvent[] = [];
    const asks: string[] = [];
    for await (const part of result.fullStream) {
      if (part.type === "tool-approval-request") asks.push(part.approvalId);
      events.push(...n.push(part as never));
    }
    messages.push(...(await result.response).messages);
    runs.push([...events, ...n.flush()]);
    return asks;
  };
  const asks = await run();
  if (c.approval !== undefined) {
    messages.push({ role: "tool", content: asks.map((approvalId) => ({ type: "tool-approval-response" as const, approvalId, approved: true })) });
    await run();
  }
  return runs;
};

const pi: Engine = async (modelUrl, c) => {
  const listed = getModels("anthropic").find((m) => m.id === CLAUDE_MODEL);
  if (listed === undefined) throw new Error(`Pi does not list ${CLAUDE_MODEL}`);
  const { streamSimple } = await import("@earendil-works/pi-ai/api/anthropic-messages");
  const execute = async (city: string) => ({ content: [{ type: "text" as const, text: c.weather(city) }], details: undefined });
  const runs: AgEvent[][] = [];
  let push: (e: unknown, signal?: AbortSignal) => void = () => {};
  let parked: { id: string; city: string } | undefined;
  const agent = new PiAgent({
    initialState: {
      model: { ...listed, baseUrl: modelUrl },
      systemPrompt: INSTRUCTIONS,
      tools: [{ name: TOOL, label: TOOL, description: DESCRIPTION, parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }, execute: async (_id, p) => execute((p as { city: string }).city) }],
    },
    streamFn: ((m, context, options) => (streamSimple as StreamFn)(m, context, { ...options, apiKey: KEY, maxRetries: 0 })) as StreamFn,
    ...(c.approval !== undefined
      ? {
          beforeToolCall: async ({ toolCall, args }: { toolCall: { id: string }; args: unknown }) => {
            parked = { id: toolCall.id, city: (args as { city: string }).city };
            push({ type: PI_HOST_ASK, ask: { askId: `approve_${toolCall.id}`, kind: "approval", message: "Run this?", toolCallId: toolCall.id } });
            return { block: true, terminate: true, reason: "waiting for approval" };
          },
        }
      : {}),
  });
  agent.subscribe((event, signal) => push(event, signal));
  const run = async (start: () => Promise<void>) => {
    const n = createPiNormalizer({ invokeId: `run${runs.length + 1}` });
    const events: AgEvent[] = [];
    push = (e, signal) => events.push(...n.push(e as never, signal));
    await start();
    runs.push([...events, ...n.flush()]);
  };
  await run(() => agent.prompt(c.message));
  if (c.approval !== undefined && parked !== undefined) {
    const { id, city } = parked;
    agent.state.messages = agent.state.messages.filter((m) => m.role !== "toolResult");
    const result = await execute(city);
    await run(() => agent.prompt([{ role: "toolResult", toolCallId: id, toolName: TOOL, content: result.content, isError: false, timestamp: Date.now() }]));
  }
  return runs;
};

export const ENGINES = { "claude-agent-sdk": claude, "openai-agents": openai, "google-adk": adk, "vercel-ai": vercel, pi } as const satisfies Record<string, Engine>;
export type EngineName = keyof typeof ENGINES;
