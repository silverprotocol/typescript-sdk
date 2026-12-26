/**
 * The same tool in each framework, in the form that brings its client the most.
 * `share` is what createShareFile returns.
 */
import { z } from "zod";
import { tool as claudeTool } from "@anthropic-ai/claude-agent-sdk";
import { tool as openAiTool } from "@openai/agents";
import { FunctionTool } from "@google/adk";
import { tool as vercelTool } from "ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";

type Share = (path: string) => Promise<{ url: string; name: string; mediaType: string }>;

const name = "share_file";
const description = "Gives the user a link to a file in your folder. Put the link into your answer.";
const parameters = { path: z.string().describe("The file's path, inside your folder.") };
const line = (f: { url: string; name: string }) => `${f.name}: ${f.url}`;

/** An MCP result with a line of text and a link. */
const mcp = async (share: Share, path: string) => {
  const f = await share(path);
  return { content: [{ type: "text" as const, text: line(f) }, { type: "resource_link" as const, uri: f.url, name: f.name, mimeType: f.mediaType }] };
};

// The SDK writes the link into the text by itself, so the tool returns the link alone.
export const claude = (share: Share) => claudeTool(name, description, parameters, async ({ path }) => ({ content: (await mcp(share, path)).content.slice(1) }));

// Text, and not the SDK's file or image output with a URL: OpenAI's servers download such a URL themselves, the
// app's route asks them to sign in, and the run fails.
export const openai = (share: Share) => openAiTool({ name, description, parameters: z.object(parameters), execute: async ({ path }) => line(await share(path)) });

export const adk = (share: Share) => new FunctionTool({ name, description, parameters: z.object(parameters), execute: async ({ path }) => mcp(share, path) });

export const vercel = (share: Share) => vercelTool({ description, inputSchema: z.object(parameters), execute: async ({ path }) => share(path) });

export const pi = (share: Share): AgentTool => ({
  name,
  label: "Share a file",
  description,
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  execute: async (_id, p) => ({ content: [{ type: "text", text: line(await share((p as { path: string }).path)) }], details: undefined }),
});
