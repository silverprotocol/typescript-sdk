/**
 * Pi capture agent for the E2E conformance harness (`@earendil-works/pi-agent-core`).
 *
 * Runs a real `Agent` and yields one `{ event, aborted }` line per event its
 * listener receives (see ../../pi-record.ts). Each event is copied INSIDE the
 * listener: Pi's update objects are live and keep changing after it returns.
 *
 * Pi has no MCP client, so the scenario's mock servers are read through the MCP
 * SDK's own client and each of their tools becomes an `AgentTool`. Names are the
 * bare MCP tool names, as on every framework but claude.
 *
 * The model id picks the provider, and with it Pi's api module and the key:
 * claude-* anthropic, gemini-* google, everything else openai. The key is
 * passed per call; process.env is not written. Retries are off, so one capture
 * is one attempt.
 *
 * maxTurns: Pi has no step limit of its own. The run is aborted when a turn past
 * the limit starts, and the capture then throws.
 *
 * OPERATOR-GATED: needs that provider's key when the caller starts iterating.
 */
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { getModels } from "@earendil-works/pi-ai/compat";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { toJsonValue, type JsonValue } from "@silverprotocol/core";
import type { CaptureRunInput } from "../types.js";

const PROVIDERS = {
  anthropic: { keyEnvVar: "ANTHROPIC_API_KEY", api: () => import("@earendil-works/pi-ai/api/anthropic-messages") },
  google: { keyEnvVar: "GOOGLE_API_KEY", api: () => import("@earendil-works/pi-ai/api/google-generative-ai") },
  openai: { keyEnvVar: "OPENAI_API_KEY", api: () => import("@earendil-works/pi-ai/api/openai-responses") },
} as const;

/** The provider a model id belongs to. */
export function piProviderOf(model: string): keyof typeof PROVIDERS {
  return model.startsWith("claude-") ? "anthropic" : model.startsWith("gemini-") ? "google" : "openai";
}

/** The environment variable that holds the key for a model id. */
export const piKeyEnvVar = (model: string): string => PROVIDERS[piProviderOf(model)].keyEnvVar;

type ToolContent = Awaited<ReturnType<AgentTool["execute"]>>["content"];

/** The text and image blocks of an MCP result, the only two kinds Pi's tool results hold. */
function toolContent(blocks: unknown): Exclude<ToolContent, string> {
  const out: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
  for (const b of Array.isArray(blocks) ? (blocks as Array<{ type?: string; text?: string; data?: string; mimeType?: string }>) : []) {
    if (b.type === "text") out.push({ type: "text", text: b.text ?? "" });
    if (b.type === "image") out.push({ type: "image", data: b.data ?? "", mimeType: b.mimeType ?? "" });
  }
  return out;
}

async function mcpTools(client: Client): Promise<AgentTool[]> {
  const { tools } = await client.listTools();
  return tools.map((t): AgentTool => ({
    name: t.name,
    label: t.title ?? t.name,
    description: t.description ?? "",
    parameters: t.inputSchema,
    execute: async (_id, params, signal) => {
      const r = await client.callTool({ name: t.name, arguments: params as { [k: string]: unknown } }, undefined, signal === undefined ? {} : { signal });
      const content = toolContent(r.content);
      if (r.isError === true) throw new Error(content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n"));
      return { content, details: undefined, ...(r.structuredContent !== undefined ? { structuredContent: toJsonValue(r.structuredContent) } : {}) };
    },
  }));
}

/** The tools a run starts with: all of them, less the one the scenario's `piLateTool` holds back (also the knob
 *  guard's proof export). */
export function withoutLateTool(tools: AgentTool[], late: string | undefined): AgentTool[] {
  if (late !== undefined && !tools.some((t) => t.name === late)) throw new Error(`piLateTool names no MCP tool: ${JSON.stringify(late)}`);
  return tools.filter((t) => t.name !== late);
}

export async function* runPiCapture(input: CaptureRunInput): AsyncIterable<JsonValue> {
  const id = input.model ?? "gpt-6.1-terra";
  const provider = piProviderOf(id);
  const { keyEnvVar, api } = PROVIDERS[provider];
  const apiKey = input.apiKey ?? process.env[keyEnvVar];
  if (!apiKey) throw new Error(`${keyEnvVar} is required: set it via CaptureRunInput.apiKey or the ${keyEnvVar} environment variable`);
  const model = getModels(provider).find((m) => m.id === id);
  if (model === undefined) throw new Error(`Pi has no ${provider} model ${JSON.stringify(id)}`);
  const { streamSimple } = await api();

  const clients: Client[] = [];
  try {
    const tools: AgentTool[] = [];
    for (const cfg of Object.values(input.mcpServers)) {
      const client = new Client({ name: "silverprotocol-capture", version: "0.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: { Authorization: `Bearer ${cfg.bearer}` } } }));
      clients.push(client);
      tools.push(...(await mcpTools(client)));
    }

    const streamFn = ((m, context, options) =>
      (streamSimple as StreamFn)(m, context, { ...options, apiKey, maxRetries: 0, ...(input.thinkingLevel !== undefined ? { reasoning: input.thinkingLevel } : {}) })) as StreamFn;
    const agent = new Agent({
      initialState: { model, systemPrompt: input.systemPrompt ?? "You are a helpful assistant.", tools: withoutLateTool(tools, input.lateTool) },
      streamFn,
      ...(input.lateTool !== undefined ? { prepareNextTurnWithContext: ({ context }) => ({ context: { ...context, tools } }) } : {}),
    });

    const lines: JsonValue[] = [];
    const limit = input.maxTurns ?? 8;
    let turns = 0;
    let wake: () => void = () => {};
    agent.subscribe((event, signal) => {
      lines.push(toJsonValue(structuredClone({ event, aborted: signal.aborted })));
      if (event.type === "turn_start" && ++turns > limit) agent.abort();
      wake();
    });
    input.abortSignal?.addEventListener("abort", () => agent.abort(), { once: true });

    let done = false;
    let failure: unknown;
    void agent.prompt(input.prompt).catch((e: unknown) => { failure = e; }).finally(() => { done = true; wake(); });
    for (;;) {
      while (lines.length > 0) yield lines.shift()!;
      if (done) break;
      await new Promise<void>((resolve) => { wake = resolve; if (done || lines.length > 0) resolve(); });
    }
    if (failure !== undefined) throw failure;
    if (turns > limit) throw new Error(`Pi run passed the ${limit}-turn limit`);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
  }
}
