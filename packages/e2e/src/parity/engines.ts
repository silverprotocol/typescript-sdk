/**
 * The five real engines, each set up as an app would: streaming on, one tool,
 * and the approval the framework itself offers. Only the model is scripted
 * (model.ts). Each engine takes a conversation and gives the AgJSON events of
 * every run of it, made by our package's normalizer as its README says.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createSdkMcpServer, query, tool as claudeTool, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { Agent as OpenAiAgent, OpenAIProvider, Runner, setTracingDisabled, tool as openAiTool } from "@openai/agents";
import { FunctionTool, InMemoryRunner, LlmAgent, StreamingMode, type Event as AdkEvent } from "@google/adk";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createMCPClient } from "@ai-sdk/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { stepCountIs, streamText, tool as vercelTool, type ModelMessage } from "ai";
import { Agent as PiAgent, type StreamFn } from "@earendil-works/pi-agent-core";
import { getModels } from "@earendil-works/pi-ai/compat";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createVercelNormalizer, VERCEL_HOST_ERROR } from "@silverprotocol/vercel-ai";
import { createPiNormalizer, PI_HOST_ASK, PI_HOST_DENIED } from "@silverprotocol/pi";
import type { AgEvent } from "@silverprotocol/core";
import { HELPER_INSTRUCTIONS } from "./model.js";

/** What the user does: a message, then an answer to the approval that the run asked for, if it asked. */
export interface Conversation {
  message: string;
  /** The tool's work. It throws for the failing tool. */
  weather(city: string): string;
  /** Set when the tool needs a person's yes; the run stops, and a second run carries the answer. */
  approval?: "approve" | "deny";
  /** The model thinks, so the engine asks it to show that. */
  thinks?: true;
  /** The tool returns a picture beside its text. */
  picture?: true;
  /** A second agent, "helper", has the tool, and the first one gives it the work. */
  helper?: true;
  /** The user stops the run as soon as text appears. */
  cancels?: true;
}

/** Each run's events. */
export type Engine = (modelUrl: string, c: Conversation) => Promise<AgEvent[][]>;

/** Calls `stop` once, when the first text of the answer has arrived. */
function onFirstText(c: Conversation, stop: () => void): (events: readonly AgEvent[]) => void {
  let stopped = false;
  return (events) => {
    if (c.cancels !== true || stopped || !events.some((e) => e.type === "text.delta")) return;
    stopped = true;
    stop();
  };
}

const TOOL = "weather";
const DESCRIPTION = "The weather in a city.";
const INSTRUCTIONS = "You answer questions about the weather.";
const KEY = "scripted";
/** One red pixel. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
/** A tool result in MCP's form, which is how MCP tools of ADK return pictures too. */
const mcpContent = (c: Conversation, city: string) => [{ type: "text" as const, text: c.weather(city) }, ...(c.picture === true ? [{ type: "image" as const, data: PNG, mimeType: "image/png" }] : [])];
const CLAUDE_MODEL = "claude-haiku-5-5";

const claude = (streaming: boolean): Engine => async (modelUrl, c) => {
  const home = mkdtempSync(join(tmpdir(), "sp-parity-"));
  try {
    const runs: AgEvent[][] = [];
    let session: string | undefined;
    const run = async (decision: "defer" | "allow" | "deny" | undefined) => {
      const server = createSdkMcpServer({
        name: "app",
        tools: [claudeTool(TOOL, DESCRIPTION, { city: z.string() }, async ({ city }) => ({ content: mcpContent(c, city) }))],
      });
      const decide: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...(decision !== undefined ? { permissionDecision: decision } : {}) } });
      const n = createClaudeNormalizer({ carryErrorText: true, invokeId: `run${runs.length + 1}` });
      const events: AgEvent[] = [];
      // A stop is a control request, and those need streaming input that is still open.
      let end: () => void = () => {};
      const ended = new Promise<void>((resolve) => (end = resolve));
      const open = async function* () {
        yield { type: "user" as const, message: { role: "user" as const, content: c.message }, parent_tool_use_id: null };
        await ended;
      };
      const q = query({
        prompt: c.cancels === true ? open() : session === undefined ? c.message : "",
        options: {
          model: CLAUDE_MODEL,
          systemPrompt: INSTRUCTIONS,
          mcpServers: { app: server },
          tools: c.helper === true ? ["Agent"] : [],
          ...(c.helper === true ? { agents: { helper: { description: "Looks up the weather.", prompt: HELPER_INSTRUCTIONS } }, forwardSubagentText: true } : {}),
          allowedTools: [`mcp__app__${TOOL}`, ...(c.helper === true ? ["Agent"] : [])],
          settingSources: [],
          includePartialMessages: streaming,
          ...(c.thinks === true ? { thinking: { type: "adaptive" as const, display: "summarized" as const } } : {}),
          maxTurns: 6,
          ...(decision !== undefined ? { hooks: { PreToolUse: [{ hooks: [decide] }] } } : {}),
          ...(session !== undefined ? { resume: session } : {}),
          env: { PATH: process.env["PATH"], HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: modelUrl, ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
        },
      });
      const watch = onFirstText(c, () => void q.interrupt());
      try {
        for await (const m of q) {
          if ("session_id" in m && typeof m.session_id === "string") session = m.session_id;
          if (m.type === "result") end();
          const out = n.push(m);
          events.push(...out);
          watch(out);
        }
      } catch (e) {
        // After an error result the SDK also throws; the result has already closed the turn.
        if (!events.some((x) => x.type === "turn.error" || x.type === "turn.abort")) throw e;
      }
      runs.push([...events, ...n.flush()]);
    };
    await run(c.approval === undefined ? undefined : "defer");
    if (c.approval !== undefined) await run(c.approval === "approve" ? "allow" : "deny");
    return runs;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const openai: Engine = async (modelUrl, c) => {
  setTracingDisabled(true);
  const runner = new Runner({ modelProvider: new OpenAIProvider({ apiKey: KEY, baseURL: modelUrl, useResponses: true }) });
  const tools = [openAiTool({ name: TOOL, description: DESCRIPTION, parameters: z.object({ city: z.string() }), needsApproval: c.approval !== undefined, execute: async ({ city }) => (c.picture === true ? [{ type: "text" as const, text: c.weather(city) }, { type: "image" as const, image: { data: PNG, mediaType: "image/png" } }] : c.weather(city)) })];
  const agent = new OpenAiAgent({
    name: "assistant",
    instructions: INSTRUCTIONS,
    model: "gpt-6.1-terra",
    ...(c.helper === true ? { handoffs: [new OpenAiAgent({ name: "helper", instructions: HELPER_INSTRUCTIONS, model: "gpt-6.1-terra", tools })] } : { tools }),
  });
  const runs: AgEvent[][] = [];
  const read = async (stream: AsyncIterable<unknown> & { completed: Promise<unknown>; cancelled: boolean }) => {
    const n = createOpenaiNormalizer({ invokeId: `run${runs.length + 1}` });
    const events: AgEvent[] = [];
    const watch = onFirstText(c, () => controller.abort());
    try {
      for await (const e of stream) {
        const out = n.push(e as never);
        events.push(...out);
        watch(out);
      }
      await stream.completed;
    } catch (e) {
      if (!controller.signal.aborted) events.push(...n.push({ type: "__host_error__", code: "model_error", message: (e as Error).message } as never));
    }
    if (stream.cancelled) events.push(...n.push({ type: "__host_cancelled__" } as never));
    runs.push([...events, ...n.flush()]);
  };
  const controller = new AbortController();
  const first = await runner.run(agent, c.message, { stream: true, signal: controller.signal });
  await read(first);
  if (c.approval !== undefined) {
    for (const i of first.interruptions) c.approval === "approve" ? first.state.approve(i) : first.state.reject(i);
    await read(await runner.run(agent, first.state, { stream: true }));
  }
  return runs;
};

const adk = (streaming: boolean): Engine => async (modelUrl, c) => {
  process.env["GOOGLE_GEMINI_BASE_URL"] = modelUrl;
  process.env["GOOGLE_API_KEY"] = KEY;
  const tools = [new FunctionTool({ name: TOOL, description: DESCRIPTION, parameters: z.object({ city: z.string() }), requireConfirmation: c.approval !== undefined, execute: async ({ city }) => (c.picture === true ? { content: mcpContent(c, city) } : c.weather(city)) })];
  const agent = new LlmAgent({
    name: "assistant",
    model: "gemini-3.8-flash",
    instruction: INSTRUCTIONS,
    ...(c.thinks === true ? { generateContentConfig: { thinkingConfig: { includeThoughts: true } } } : {}),
    ...(c.helper === true ? { subAgents: [new LlmAgent({ name: "helper", description: "Looks up the weather.", model: "gemini-3.8-flash", instruction: HELPER_INSTRUCTIONS, tools })] } : { tools }),
  });
  const runner = new InMemoryRunner({ agent, appName: "parity" });
  const session = await runner.sessionService.createSession({ appName: "parity", userId: "user" });
  const runs: AgEvent[][] = [];
  let asked: string | undefined;
  const run = async (parts: Array<Record<string, unknown>>) => {
    const n = createAdkNormalizer({ hostCompletion: true, carryErrorText: true });
    const events: AgEvent[] = [];
    const controller = new AbortController();
    const watch = onFirstText(c, () => controller.abort());
    try {
      for await (const e of runner.runAsync({ userId: "user", sessionId: session.id, newMessage: { role: "user", parts }, runConfig: { streamingMode: streaming ? StreamingMode.SSE : StreamingMode.NONE }, abortSignal: controller.signal })) {
        asked = (e as AdkEvent).content?.parts?.find((p) => p.functionCall?.name === "adk_request_confirmation")?.functionCall?.id ?? asked;
        const out = n.push(e as never);
        events.push(...out);
        watch(out);
      }
    } catch (e) {
      if (controller.signal.aborted) {
        // ADK 2.7.0 can throw on a stop and only store its closing event; the app hands that event over.
        const stored = (await runner.sessionService.getSession({ appName: "parity", userId: "user", sessionId: session.id }))?.events.at(-1);
        if (stored?.errorCode === "INVOCATION_ABORTED") events.push(...n.push(stored as never));
      } else events.push(...n.push({ type: "__host_error__", code: "run_failed", message: (e as Error).message } as never));
    }
    runs.push([...events, ...(controller.signal.aborted ? [] : n.push({ type: "__host_complete__" } as never)), ...n.flush()]);
  };
  await run([{ text: c.message }]);
  if (c.approval !== undefined) await run([{ functionResponse: { id: asked, name: "adk_request_confirmation", response: { confirmed: c.approval === "approve" } } }]);
  return runs;
};

/** The tool as an app gets it from an MCP server over HTTP. */
async function overMcp(c: Conversation): Promise<{ tools: Record<string, never>; close: () => Promise<void> }> {
  const http = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const server = new McpServer({ name: "app", version: "1.0.0" });
      server.registerTool(TOOL, { description: DESCRIPTION, inputSchema: { city: z.string() } }, async ({ city }) => ({ content: mcpContent(c, city) }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport as never);
      await transport.handleRequest(req, res, body === "" ? undefined : JSON.parse(body));
    });
  });
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  const client = await createMCPClient({ transport: { type: "http", url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` } });
  return {
    tools: (await client.tools()) as Record<string, never>,
    close: async () => {
      await client.close();
      http.closeAllConnections();
      http.close();
    },
  };
}

const vercel: Engine = async (modelUrl, c) => {
  const model = createAnthropic({ apiKey: KEY, baseURL: `${modelUrl}/v1` })(CLAUDE_MODEL);
  // A plain tool of the AI SDK has no form for a picture, so that one comes from an MCP server.
  const mcp = c.picture === true ? await overMcp(c) : undefined;
  const tools = mcp?.tools ?? { [TOOL]: vercelTool({ description: DESCRIPTION, inputSchema: z.object({ city: z.string() }), needsApproval: c.approval !== undefined, execute: async ({ city }) => c.weather(city) }) };
  const messages: ModelMessage[] = [{ role: "user", content: c.message }];
  const runs: AgEvent[][] = [];
  const run = async (): Promise<string[]> => {
    const n = createVercelNormalizer({ invokeId: `run${runs.length + 1}`, carryErrorText: true });
    const controller = new AbortController();
    const result = streamText({ model, system: INSTRUCTIONS, tools, messages, stopWhen: stepCountIs(6), abortSignal: controller.signal, onError: () => {} });
    const events: AgEvent[] = [];
    const watch = onFirstText(c, () => controller.abort());
    const asks: string[] = [];
    try {
      for await (const part of result.fullStream) {
        if (part.type === "tool-approval-request") asks.push(part.approvalId);
        const out = n.push(part as never);
        events.push(...out);
        watch(out);
      }
    } catch {
      events.push(...n.push({ type: VERCEL_HOST_ERROR, message: "The stream failed." } as never));
    }
    if (c.approval !== undefined) messages.push(...(await result.response).messages);
    runs.push([...events, ...n.flush()]);
    return asks;
  };
  const asks = await run().finally(() => mcp?.close());
  if (c.approval !== undefined) {
    messages.push({ role: "tool", content: asks.map((approvalId) => ({ type: "tool-approval-response" as const, approvalId, approved: c.approval === "approve" })) });
    await run();
  }
  return runs;
};

const pi: Engine = async (modelUrl, c) => {
  const listed = getModels("anthropic").find((m) => m.id === CLAUDE_MODEL);
  if (listed === undefined) throw new Error(`Pi does not list ${CLAUDE_MODEL}`);
  const { streamSimple } = await import("@earendil-works/pi-ai/api/anthropic-messages");
  const execute = async (city: string) => ({ content: mcpContent(c, city), details: undefined });
  const runs: AgEvent[][] = [];
  let push: (e: unknown, signal?: AbortSignal) => void = () => {};
  let parked: { id: string; city: string } | undefined;
  const agent = new PiAgent({
    initialState: {
      model: { ...listed, baseUrl: modelUrl },
      systemPrompt: INSTRUCTIONS,
      ...(c.thinks === true ? { thinkingLevel: "low" as const } : {}),
      tools: [{ name: TOOL, label: TOOL, description: DESCRIPTION, parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }, execute: async (_id, p) => execute((p as { city: string }).city) }],
    },
    streamFn: ((m, context, options) => (streamSimple as StreamFn)(m, context, { ...options, apiKey: KEY, maxRetries: 0 })) as StreamFn,
    ...(c.approval !== undefined
      ? {
          beforeToolCall: async ({ toolCall, args }: { toolCall: { id: string }; args: unknown }) => {
            if (parked !== undefined) return undefined;
            parked = { id: toolCall.id, city: (args as { city: string }).city };
            push({ type: PI_HOST_ASK, ask: { askId: crypto.randomUUID(), kind: "approval", message: "Run this?", toolCallId: toolCall.id } });
            return { block: true, terminate: true, reason: "waiting for approval" };
          },
        }
      : {}),
  });
  agent.subscribe((event, signal) => push(event, signal));
  const run = async (start: () => Promise<void>) => {
    const n = createPiNormalizer({ invokeId: `run${runs.length + 1}`, carryErrorText: true });
    const events: AgEvent[] = [];
    const watch = onFirstText(c, () => agent.abort());
    push = (e, signal) => {
      const out = n.push(e as never, signal);
      events.push(...out);
      watch(out);
    };
    await start();
    runs.push([...events, ...n.flush()]);
  };
  await run(() => agent.prompt(c.message));
  if (c.approval !== undefined && parked !== undefined) {
    const { id, city } = parked;
    agent.state.messages = agent.state.messages.filter((m) => m.role !== "toolResult");
    const approved = c.approval === "approve";
    const content = approved ? (await execute(city)).content : [{ type: "text" as const, text: "The user said no." }];
    await run(() => {
      if (!approved) push({ type: PI_HOST_DENIED, toolCallId: id });
      return agent.prompt([{ role: "toolResult", toolCallId: id, toolName: TOOL, content, isError: !approved, timestamp: Date.now() }]);
    });
  }
  return runs;
};

export const ENGINES = {
  "claude-agent-sdk": claude(true),
  "claude-agent-sdk, not streaming": claude(false),
  "openai-agents": openai,
  "google-adk": adk(true),
  "google-adk, not streaming": adk(false),
  "vercel-ai": vercel,
  pi,
} as const satisfies Record<string, Engine>;
export type EngineName = keyof typeof ENGINES;
