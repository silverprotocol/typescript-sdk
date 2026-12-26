/**
 * The example on the five real engines, with a scripted model: what a client gets
 * in AgJSON when the tool returns a link. SHARE_OUT=<file> writes the events.
 */
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSdkMcpServer, query } from "@anthropic-ai/claude-agent-sdk";
import { Agent as OpenAiAgent, OpenAIProvider, Runner, setTracingDisabled } from "@openai/agents";
import { InMemoryRunner, LlmAgent, StreamingMode } from "@google/adk";
import { createAnthropic } from "@ai-sdk/anthropic";
import { stepCountIs, streamText } from "ai";
import { Agent as PiAgent, type StreamFn } from "@earendil-works/pi-agent-core";
import { getModels } from "@earendil-works/pi-ai/compat";
import { Reducer, type AgBlock, type AgEvent } from "@silverprotocol/core";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { createPiNormalizer } from "@silverprotocol/pi";
import { serveModel } from "../parity/model.js";
import { createShareFile } from "./share-file.js";
import * as tools from "./tools.js";

type Share = ReturnType<typeof createShareFile>;
const PROMPT = "Give me the report.";
const KEY = "scripted";
const CLAUDE_MODEL = "claude-haiku-5-5";

const ENGINES: Record<string, (share: Share, url: string, home: string) => Promise<AgEvent[]>> = {
  "claude-agent-sdk": async (share, url, home) => {
    const n = createClaudeNormalizer();
    const out: AgEvent[] = [];
    const env = { PATH: process.env["PATH"], HOME: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
    const options = { model: CLAUDE_MODEL, mcpServers: { app: createSdkMcpServer({ name: "app", tools: [tools.claude(share)] }) }, tools: [], allowedTools: ["mcp__app__share_file"], settingSources: [], includePartialMessages: true, env };
    for await (const m of query({ prompt: PROMPT, options })) out.push(...n.push(m));
    return [...out, ...n.flush()];
  },
  "openai-agents": async (share, url) => {
    setTracingDisabled(true);
    const runner = new Runner({ modelProvider: new OpenAIProvider({ apiKey: KEY, baseURL: url, useResponses: true }) });
    const stream = await runner.run(new OpenAiAgent({ name: "assistant", model: "gpt-6.1-terra", tools: [tools.openai(share)] }), PROMPT, { stream: true });
    const n = createOpenaiNormalizer();
    const out: AgEvent[] = [];
    for await (const e of stream) out.push(...n.push(e as never));
    await stream.completed;
    return [...out, ...n.flush()];
  },
  "google-adk": async (share, url) => {
    process.env["GOOGLE_GEMINI_BASE_URL"] = url;
    process.env["GOOGLE_API_KEY"] = KEY;
    const runner = new InMemoryRunner({ agent: new LlmAgent({ name: "assistant", model: "gemini-3.8-flash", instruction: "Help.", tools: [tools.adk(share)] }), appName: "share" });
    const session = await runner.sessionService.createSession({ appName: "share", userId: "user" });
    const n = createAdkNormalizer({ hostCompletion: true });
    const out: AgEvent[] = [];
    for await (const e of runner.runAsync({ userId: "user", sessionId: session.id, newMessage: { role: "user", parts: [{ text: PROMPT }] }, runConfig: { streamingMode: StreamingMode.SSE } })) out.push(...n.push(e as never));
    return [...out, ...n.push({ type: "__host_complete__" } as never), ...n.flush()];
  },
  "vercel-ai": async (share, url) => {
    const n = createVercelNormalizer();
    const out: AgEvent[] = [];
    const model = createAnthropic({ apiKey: KEY, baseURL: `${url}/v1` })(CLAUDE_MODEL);
    for await (const p of streamText({ model, prompt: PROMPT, tools: { share_file: tools.vercel(share) }, stopWhen: stepCountIs(4) }).fullStream) out.push(...n.push(p as never));
    return [...out, ...n.flush()];
  },
  pi: async (share, url) => {
    const listed = getModels("anthropic").find((m) => m.id === CLAUDE_MODEL);
    if (listed === undefined) throw new Error(`Pi does not list ${CLAUDE_MODEL}`);
    const { streamSimple } = await import("@earendil-works/pi-ai/api/anthropic-messages");
    const agent = new PiAgent({ initialState: { model: { ...listed, baseUrl: url }, systemPrompt: "Help.", tools: [tools.pi(share)] }, streamFn: ((m, context, options) => (streamSimple as StreamFn)(m, context, { ...options, apiKey: KEY })) as StreamFn });
    const n = createPiNormalizer();
    const out: AgEvent[] = [];
    agent.subscribe((e, signal) => void out.push(...n.push(e as never, signal)));
    await agent.prompt(PROMPT);
    return [...out, ...n.flush()];
  },
};

/** The blocks of the tool's result that a client gets, with the link shortened. */
async function run(framework: string): Promise<{ url: string; blocks: AgBlock[]; result: Record<string, unknown>; events: AgEvent[] }> {
  const home = await mkdtemp(join(tmpdir(), "sp-share-"));
  const model = await serveModel([{ calls: [{ name: "share_file", args: { path: "report.pdf" } }] }, { text: "Here it is." }]);
  try {
    // The tool gets a folder of its own, never the agent's home: that holds the agent's sign-in and settings.
    const folder = join(home, "for-the-user");
    await mkdir(folder);
    await writeFile(join(folder, "report.pdf"), "the report");
    let url = "";
    const make = createShareFile({ folder, conversationId: "chat-1", publicUrl: "https://app.example", storage: { put: async () => {}, link: async () => "" }, files: { add: async (f) => void (url = `https://app.example/files/${f.id}`), get: async () => undefined } });
    const events = (await ENGINES[framework]?.(make, model.url, home)) ?? [];
    const reducer = new Reducer();
    for (const e of events) reducer.push(e);
    const block = reducer.result().messages.flatMap((m) => m.content).find((b) => b.type === "tool-result");
    if (block?.type !== "tool-result") throw new Error("no tool result");
    if (process.env["SHARE_OUT"] !== undefined) appendFileSync(process.env["SHARE_OUT"], `${framework} ${JSON.stringify(events.find((e) => e.type === "tool.done"))}\n`);
    return { url, blocks: block.content, result: block, events };
  } finally {
    await model.close();
    await rm(home, { recursive: true, force: true });
  }
}

describe("what a client gets from the share_file tool", () => {
  const link = (url: string) => ({ url, name: "report.pdf", mediaType: "application/pdf" });

  it("google-adk: a line of text and a link block", async () => {
    const { url, blocks } = await run("google-adk");
    expect(blocks).toEqual([{ type: "text", text: `report.pdf: ${url}` }, { type: "resource-link", uri: url, name: "report.pdf", mimeType: "application/pdf" }]);
  }, 60_000);

  it("claude-agent-sdk: a line of text that the SDK writes, and the link in _meta", async () => {
    const { url, blocks, result } = await run("claude-agent-sdk");
    expect(blocks).toEqual([{ type: "text", text: `[Resource link: report.pdf] ${url}` }]);
    expect((result["_meta"] as Record<string, unknown>)["anthropic/resourceLinks"]).toEqual([{ uri: url, name: "report.pdf", mimeType: "application/pdf" }]);
  }, 60_000);

  it("vercel-ai: the tool's object in structuredContent, and as JSON text", async () => {
    const { url, blocks, result } = await run("vercel-ai");
    expect(result["structuredContent"]).toEqual(link(url));
    expect(blocks).toEqual([{ type: "text", text: JSON.stringify(link(url)) }]);
  }, 60_000);

  it.each(["openai-agents", "pi"])("%s: only a line of text", async (framework) => {
    const { url, blocks, result } = await run(framework);
    expect(blocks).toEqual([{ type: "text", text: `report.pdf: ${url}` }]);
    expect(result["structuredContent"]).toBeUndefined();
  }, 60_000);

  it.each(Object.keys(ENGINES))("%s: the link arrives unchanged, and no event names a path of the server", async (framework) => {
    const { url, events } = await run(framework);
    expect(JSON.stringify(events)).toContain(url);
    expect(JSON.stringify(events)).not.toContain("sp-share-");
  }, 60_000);
});
