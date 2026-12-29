/**
 * The five real engines, each set up as an app would: streaming on, one tool,
 * and the approval the framework itself offers. Only the model is scripted
 * (model.ts). Each engine takes a conversation and gives the AgJSON events of
 * every run of it, made by our package's normalizer as its README says.
 */
import { CARRY_ALL } from "../carry-all.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createSdkMcpServer, query, tool as claudeTool, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { Agent as OpenAiAgent, imageGenerationTool, OpenAIProvider, Runner, setTracingDisabled, tool as openAiTool } from "@openai/agents";
import { FunctionTool, InMemoryRunner, LlmAgent, LongRunningFunctionTool, requestInputTool, StreamingMode, type Event as AdkEvent } from "@google/adk";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createMCPClient } from "@ai-sdk/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { experimental_createSteering as createSteering, streamText, tool as vercelTool, type ModelMessage, type ToolSet } from "ai";
import { Agent as PiAgent, type StreamFn } from "@earendil-works/pi-agent-core";
import { getModels } from "@earendil-works/pi-ai/compat";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiInput, createOpenaiNormalizer, editable } from "@silverprotocol/openai-agents";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createVercelInput, createVercelNormalizer, stepLimit, VERCEL_HOST_ERROR } from "@silverprotocol/vercel-ai";
import { createPiNormalizer, PI_HOST_ASK, PI_HOST_DENIED, PI_HOST_PROVIDER_EVENT } from "@silverprotocol/pi";
import type { AgEvent, AgGiven, JsonValue } from "@silverprotocol/core";
import { HELPER_INSTRUCTIONS, PICTURE } from "./model.js";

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
  /** The agent can ask the user a question. The run stops for it, and a second run carries the answer. */
  answers?: { question: string; answer: string };
  /** The second agent works in the background. */
  background?: true;
  /** The tool's `weather` only says that the work has started. This is its result, which the app hands in with a second run. */
  late?: string;
  /** The user says yes to the tool, but for this city. */
  edit?: string;
  /** The app gives the package the framework's events and no word of its own. */
  silent?: true;
  /** The model makes a picture, so the engine offers what its provider has for that. */
  draws?: true;
  /** The most times the app lets the model be asked in one run. */
  steps?: number;
  /** A second message, after the first run has ended. */
  then?: string;
  /** A message that the user sends while the tool works, into the same run. */
  meanwhile?: string;
  /** A document that goes with the message, for the model to cite. */
  document?: string;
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

/** While the tool works, the user's next message goes into the run. The tool then gives the engine a moment to take it. */
async function interject(c: Conversation, send: () => unknown): Promise<void> {
  if (c.meanwhile === undefined) return;
  send();
  await new Promise((resolve) => setTimeout(resolve, 300));
}

const TOOL = "weather";
const DESCRIPTION = "The weather in a city.";
const INSTRUCTIONS = "You answer questions about the weather.";
const KEY = "scripted";
/** A tool result in MCP's form, which is how MCP tools of ADK return pictures too. */
const mcpContent = (c: Conversation, city: string) => [{ type: "text" as const, text: c.weather(city) }, ...(c.picture === true ? [{ type: "image" as const, data: PICTURE, mimeType: "image/png" }] : [])];
const CLAUDE_MODEL = "claude-haiku-5-5";

const claude = (streaming: boolean): Engine => async (modelUrl, c) => {
  const home = mkdtempSync(join(tmpdir(), "sp-parity-"));
  try {
    const runs: AgEvent[][] = [];
    let session: string | undefined;
    const inside = c.helper === true && c.approval !== undefined;
    const run = async (decision: "defer" | "allow" | "deny" | undefined, message = "") => {
      const server = createSdkMcpServer({
        name: "app",
        tools: [claudeTool(TOOL, DESCRIPTION, { city: z.string() }, async ({ city }) => { await interject(c, () => toolWorks()); return { content: mcpContent(c, city) }; })],
      });
      let toolWorks: () => void = () => {};
      const working = new Promise<void>((resolve) => (toolWorks = resolve));
      const decide: HookCallback = async (input) => {
        const { tool_name, tool_input } = input as { tool_name: string; tool_input: Record<string, unknown> };
        if (tool_name === "Agent") return {};
        const answered = c.answers !== undefined && decision === "allow" ? { updatedInput: { ...tool_input, answers: { [c.answers.question]: c.answers.answer } } } : c.edit !== undefined && decision === "allow" ? { updatedInput: { ...tool_input, city: c.edit } } : {};
        return { hookSpecificOutput: { hookEventName: "PreToolUse", ...(decision !== undefined ? { permissionDecision: decision } : {}), ...answered } };
      };
      const n = createClaudeNormalizer({ ...CARRY_ALL, invokeId: `run${runs.length + 1}` });
      const events: AgEvent[] = [];
      // A stop is a control request, and those need streaming input that is still open.
      let end: () => void = () => {};
      const ended = new Promise<void>((resolve) => (end = resolve));
      const open = async function* () {
        yield { type: "user" as const, message: { role: "user" as const, content: c.message }, parent_tool_use_id: null };
        await ended;
      };
      const withMeanwhile = async function* () {
        yield { type: "user" as const, message: { role: "user" as const, content: c.message }, parent_tool_use_id: null };
        await working;
        yield { type: "user" as const, message: { role: "user" as const, content: c.meanwhile! }, parent_tool_use_id: null };
        await ended;
      };
      const nothing = async function* (): AsyncGenerator<never> {
        await ended;
      };
      const q = query({
        // After an answered question Claude Code goes on by itself, and an empty message would bring a second answer.
        prompt: c.meanwhile !== undefined ? withMeanwhile() : c.cancels === true ? open() : session === undefined ? c.message : c.answers !== undefined ? nothing() : message,
        options: {
          model: CLAUDE_MODEL,
          systemPrompt: INSTRUCTIONS,
          mcpServers: { app: server },
          tools: c.helper === true ? ["Agent"] : c.answers !== undefined ? ["AskUserQuestion"] : [],
          ...(c.helper === true ? { agents: { helper: { description: "Looks up the weather.", prompt: HELPER_INSTRUCTIONS } }, forwardSubagentText: true } : {}),
          allowedTools: [...(inside ? [] : [`mcp__app__${TOOL}`]), ...(c.helper === true ? ["Agent"] : [])],
          settingSources: [],
          includePartialMessages: streaming,
          ...(c.thinks === true ? { thinking: { type: "adaptive" as const, display: "summarized" as const } } : {}),
          maxTurns: c.steps ?? 6,
          ...(decision !== undefined ? { hooks: { PreToolUse: [{ hooks: [decide] }] } } : {}),
          // Claude Code offers its question tool only to an app that can answer. A second agent's call can't be
          // put off for a later run, so there the app answers while the run waits.
          ...(c.answers !== undefined || inside ? { canUseTool: async (_name: string, input: Record<string, unknown>) => ({ behavior: "allow" as const, updatedInput: input }) } : {}),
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
    await run(inside || (c.approval === undefined && c.answers === undefined) ? undefined : "defer");
    if (!inside && (c.approval !== undefined || c.answers !== undefined)) await run(c.approval === "deny" ? "deny" : "allow");
    if (c.late !== undefined) await run(undefined, `The weather tool is done: ${c.late}`);
    if (c.then !== undefined) await run(undefined, c.then);
    return runs;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const openai: Engine = async (modelUrl, c) => {
  setTracingDisabled(true);
  const runner = new Runner({ modelProvider: new OpenAIProvider({ apiKey: KEY, baseURL: modelUrl, useResponses: true }) });
  let running: { addInput(input: string): unknown } | undefined;
  const weather = openAiTool({ name: TOOL, description: DESCRIPTION, parameters: z.object({ city: z.string() }), needsApproval: c.approval !== undefined, execute: async ({ city }) => (await interject(c, () => running?.addInput(c.meanwhile!)), c.picture === true ? [{ type: "text" as const, text: c.weather(city) }, { type: "image" as const, image: { data: PICTURE, mediaType: "image/png" } }] : c.weather(city)) });
  const tools = [c.edit === undefined ? weather : editable(weather, (args) => z.strictObject({ city: z.string() }).safeParse(args).success)];
  // The SDK has no question of its own. A tool that needs a yes stops the run, and the app's tool then returns the answer.
  const askUser = openAiTool({ name: "ask_user", description: "Asks the user a question.", parameters: z.object({ question: z.string() }), needsApproval: true, execute: async () => c.answers?.answer ?? "" });
  const agent = new OpenAiAgent({
    name: "assistant",
    instructions: INSTRUCTIONS,
    model: "gpt-6.1-terra",
    ...(c.thinks === true ? { modelSettings: { reasoning: { summary: "auto" as const } } } : {}),
    ...(c.helper === true ? { handoffs: [new OpenAiAgent({ name: "helper", instructions: HELPER_INSTRUCTIONS, model: "gpt-6.1-terra", tools })] } : { tools: c.answers !== undefined ? [askUser] : c.draws === true ? [imageGenerationTool()] : tools }),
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
  const first = await runner.run(agent, c.message, { stream: true, signal: controller.signal, ...(c.steps !== undefined ? { maxTurns: c.steps } : {}) });
  running = first.state;
  await read(first);
  if (c.approval !== undefined || c.answers !== undefined) {
    // The SDK approves a call as it is. Changed arguments go through the package's input side, and its wrapped tool takes them.
    if (c.edit !== undefined) {
      const input = createOpenaiInput();
      const answers = input.openAsks(first.state).map(({ ask }) => ({ askId: ask.askId, status: "resolved" as const, reply: { city: c.edit! } }));
      const { native, report } = input.answers(first.state, [{ forInputId: "in1", answers }], { started: [], inputIds: ["in1"] });
      if (report.length > 0) throw new Error("the app has something to report that this scenario doesn't expect");
      await read(await runner.run(agent, native, { stream: true }));
    } else {
      for (const i of first.interruptions) c.approval === "deny" ? first.state.reject(i) : first.state.approve(i);
      await read(await runner.run(agent, first.state, { stream: true }));
    }
  }
  if (c.late !== undefined) await read(await runner.run(agent, [...first.history, { role: "user", content: `The weather tool is done: ${c.late}` }], { stream: true }));
  if (c.then !== undefined) await read(await runner.run(agent, [...first.history, { role: "user", content: c.then }], { stream: true }));
  return runs;
};

const adk = (streaming: boolean): Engine => async (modelUrl, c) => {
  process.env["GOOGLE_GEMINI_BASE_URL"] = modelUrl;
  process.env["GOOGLE_API_KEY"] = KEY;
  const Tool = c.late === undefined ? FunctionTool : LongRunningFunctionTool;
  const tools = c.answers !== undefined ? [requestInputTool] : [new Tool({ name: TOOL, description: DESCRIPTION, parameters: z.object({ city: z.string() }), requireConfirmation: c.approval !== undefined, execute: async ({ city }) => (c.picture === true || c.late !== undefined ? { content: mcpContent(c, city) } : c.weather(city)) })];
  const agent = new LlmAgent({
    name: "assistant",
    model: "gemini-3.8-flash",
    instruction: INSTRUCTIONS,
    ...(c.thinks === true ? { generateContentConfig: { thinkingConfig: { includeThoughts: true } } } : {}),
    ...(c.helper === true ? { subAgents: [new LlmAgent({ name: "helper", description: "Looks up the weather.", model: "gemini-3.8-flash", instruction: HELPER_INSTRUCTIONS, tools })] } : { tools }),
    // ADK runs the call that it stored; the app changes its input on the way to the tool.
    ...(c.edit !== undefined ? { beforeToolCallback: ({ args }: { args: Record<string, unknown> }) => { if (edited !== undefined) args["city"] = edited; return undefined; } } : {}),
  });
  const runner = new InMemoryRunner({ agent, appName: "parity" });
  const session = await runner.sessionService.createSession({ appName: "parity", userId: "user" });
  const runs: AgEvent[][] = [];
  let asked: string | undefined;
  let edited: string | undefined;
  let called: string | undefined;
  const run = async (parts: Array<Record<string, unknown>>) => {
    const n = createAdkNormalizer({ ...(c.silent === true ? {} : { hostCompletion: true }), carryErrorText: true });
    const events: AgEvent[] = [];
    const controller = new AbortController();
    const watch = onFirstText(c, () => controller.abort());
    try {
      for await (const e of runner.runAsync({ userId: "user", sessionId: session.id, newMessage: { role: "user", parts }, runConfig: { streamingMode: streaming ? StreamingMode.SSE : StreamingMode.NONE, ...(c.steps !== undefined ? { maxLlmCalls: c.steps } : {}) }, abortSignal: controller.signal })) {
        asked = (e as AdkEvent).content?.parts?.find((p) => p.functionCall?.name === "adk_request_confirmation")?.functionCall?.id ?? asked;
        called = (e as AdkEvent).content?.parts?.find((p) => p.functionCall?.id !== undefined)?.functionCall?.id ?? called;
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
    runs.push([...events, ...(controller.signal.aborted || c.silent === true ? [] : n.push({ type: "__host_complete__" } as never)), ...n.flush()]);
  };
  await run([{ text: c.message }]);
  edited = c.edit;
  if (c.approval !== undefined) await run([{ functionResponse: { id: asked, name: "adk_request_confirmation", response: { confirmed: c.approval === "approve" } } }]);
  // As plain text: up to ADK 2.7.0 a plain agent's model never sees a function response to this tool, and asks again.
  if (c.answers !== undefined) await run([{ text: c.answers.answer }]);
  if (c.late !== undefined) await run([{ functionResponse: { id: called, name: TOOL, response: { content: [{ type: "text", text: c.late }] } } }]);
  if (c.then !== undefined) await run([{ text: c.then }]);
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
  // Anthropic's models make no pictures; Google's do.
  const model = c.draws === true ? createGoogleGenerativeAI({ apiKey: KEY, baseURL: `${modelUrl}/v1beta` })("gemini-3.8-flash") : createAnthropic({ apiKey: KEY, baseURL: `${modelUrl}/v1` })(CLAUDE_MODEL);
  // A plain tool of the AI SDK has no form for a picture, so that one comes from an MCP server.
  const mcp = c.picture === true ? await overMcp(c) : undefined;
  // A tool without `execute` is the SDK's way to ask: the app sends the tool's result.
  const askUser = vercelTool({ description: "Asks the user a question.", inputSchema: z.object({ question: z.string() }) });
  const steering = c.meanwhile !== undefined ? createSteering() : undefined;
  const tools: ToolSet = c.answers !== undefined ? { ask_user: askUser } : mcp?.tools ?? { [TOOL]: vercelTool({ description: DESCRIPTION, inputSchema: z.object({ city: z.string() }), needsApproval: c.approval !== undefined, execute: async ({ city }) => { await interject(c, () => steering?.steer(c.meanwhile!)); return c.weather(city); } }) };
  // Anthropic's models cite a document that comes with the message; no search of the web is needed.
  const document = (text: string) => ({ type: "file" as const, mediaType: "text/plain", filename: "document", data: Buffer.from(text).toString("base64"), providerOptions: { anthropic: { citations: { enabled: true } } } });
  const messages: ModelMessage[] = [{ role: "user", content: c.document === undefined ? c.message : [document(c.document), { type: "text", text: c.message }] }];
  const runs: AgEvent[][] = [];
  const run = async (report: readonly JsonValue[] = []): Promise<void> => {
    const limit = stepLimit(c.steps ?? 6);
    const n = createVercelNormalizer({ invokeId: `run${runs.length + 1}`, carryErrorText: true, stepLimit: limit, ...(typeof model === "string" ? {} : { modelId: model.modelId }) });
    const controller = new AbortController();
    const result = streamText({ model, system: INSTRUCTIONS, tools, messages, stopWhen: limit.stopWhen, ...(steering !== undefined ? { experimental_steering: steering } : {}), abortSignal: controller.signal, onError: () => {} });
    const events: AgEvent[] = report.flatMap((one) => n.push(one as never));
    const watch = onFirstText(c, () => controller.abort());
    try {
      for await (const part of result.fullStream) {
        const out = n.push(part as never);
        events.push(...out);
        watch(out);
      }
    } catch {
      events.push(...n.push({ type: VERCEL_HOST_ERROR, message: "The stream failed." } as never));
    }
    if (c.approval !== undefined || c.answers !== undefined || c.late !== undefined || c.then !== undefined) messages.push(...(await result.response).messages);
    runs.push([...events, ...n.flush()]);
  };
  await run().finally(() => mcp?.close());
  if (c.approval !== undefined || c.answers !== undefined) {
    const input = createVercelInput({ clientTools: ["ask_user"], checkEdit: (_tool, changed) => changed });
    const pause = { messages };
    const given = input.openAsks(pause).map(({ ask }): AgGiven =>
      c.answers !== undefined ? { results: [{ toolCallId: ask.toolCallId, content: [{ type: "text", text: c.answers.answer }] }] }
      : { answers: [{ askId: ask.askId, status: c.approval === "approve" ? "resolved" : "declined", ...(c.edit !== undefined ? { reply: { city: c.edit } } : {}) }] });
    const { native, report } = input.answers(pause, given, { started: [] });
    messages.splice(0, messages.length, ...native.messages);
    await run(report);
  }
  if (c.late !== undefined) {
    messages.push(...createVercelInput().messages([{ id: "late", role: "user", content: [{ type: "text", text: `The weather tool is done: ${c.late}` }] }]).native);
    await run();
  }
  if (c.then !== undefined) {
    messages.push({ role: "user", content: c.then });
    await run();
  }
  return runs;
};

const pi: Engine = async (modelUrl, c) => {
  const listed = getModels("anthropic").find((m) => m.id === CLAUDE_MODEL);
  if (listed === undefined) throw new Error(`Pi does not list ${CLAUDE_MODEL}`);
  const { streamSimple } = await import("@earendil-works/pi-ai/api/anthropic-messages");
  const execute = async (city: string) => {
    await interject(c, () => agent.steer({ role: "user", content: [{ type: "text", text: c.meanwhile! }], timestamp: Date.now() }));
    return { content: mcpContent(c, city), details: undefined };
  };
  const runs: AgEvent[][] = [];
  let push: (e: unknown, signal?: AbortSignal) => void = () => {};
  let parked: { id: string; city: string } | undefined;
  const agent = new PiAgent({
    initialState: {
      model: { ...listed, baseUrl: modelUrl },
      systemPrompt: INSTRUCTIONS,
      ...(c.thinks === true ? { thinkingLevel: "low" as const } : {}),
      tools: [{ name: TOOL, label: TOOL, description: DESCRIPTION, parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] }, execute: async (_id, p) => execute((p as { city: string }).city) }, ...(c.answers !== undefined ? [{ name: "ask_user", label: "ask_user", description: "Asks the user a question.", parameters: { type: "object", properties: { question: { type: "string" } }, required: ["question"] }, execute: async () => ({ content: [], details: undefined }) }] : [])],
    },
    streamFn: ((m, context, options) => (streamSimple as StreamFn)(m, context, { ...options, apiKey: KEY, maxRetries: 0 })) as StreamFn,
    ...(c.approval !== undefined || c.answers !== undefined
      ? {
          beforeToolCall: async ({ toolCall, args }: { toolCall: { id: string }; args: unknown }) => {
            if (parked !== undefined) return undefined;
            parked = { id: toolCall.id, city: (args as { city: string }).city };
            push({ type: PI_HOST_ASK, ask: { askId: crypto.randomUUID(), kind: c.answers !== undefined ? "text" : "approval", message: c.answers?.question ?? "Run this?", toolCallId: toolCall.id } });
            return { block: true, terminate: true, reason: "waiting for approval" };
          },
        }
      : {}),
  });
  agent.subscribe((event, signal) => push(event, signal));
  agent.onProviderStreamEvent = (data) => push({ type: PI_HOST_PROVIDER_EVENT, data });
  const run = async (start: () => Promise<void>) => {
    const n = createPiNormalizer({ invokeId: `run${runs.length + 1}`, carryErrorText: true, carryCost: true, carrySessionSettings: true, carryDiagnostics: true, carryOriginal: true });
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
  if (c.answers !== undefined && parked !== undefined) {
    const { id } = parked;
    const { answer } = c.answers;
    agent.state.messages = agent.state.messages.filter((m) => m.role !== "toolResult");
    await run(() => agent.prompt([{ role: "toolResult", toolCallId: id, toolName: "ask_user", content: [{ type: "text", text: answer }], isError: false, timestamp: Date.now() }]));
  }
  if (c.late !== undefined) await run(() => agent.prompt(`The weather tool is done: ${c.late}`));
  if (c.then !== undefined) await run(() => agent.prompt(c.then!));
  if (c.approval !== undefined && parked !== undefined) {
    const { id } = parked;
    const city = c.edit ?? parked.city;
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
