/**
 * Runs the README's example of an MCP server that asks a person during a call, as printed: a real MCP server in this process,
 * the AI SDK's own MCP client, the real `streamText` with the SDK's mock model. No key, no network.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createMCPClient, ElicitationRequestSchema, type MCPTransport } from "@ai-sdk/mcp";
import { type AgEvent, Reducer } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isStepCount, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

const readme = readFileSync(new URL("../../vercel-ai/README.md", import.meta.url), "utf8");
const examples = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((code) => code.includes("onElicitationRequest"));
const code = stripTypeScriptTypes(examples[0]!).replace(/^import .*$/gm, "");
type Answer = { action: "accept" | "decline" | "cancel"; content?: { [k: string]: unknown } };
type Client = Awaited<ReturnType<typeof createMCPClient>>;
const connect = new Function("createMCPClient", "ElicitationRequestSchema", `${code}\nreturn connect;`)(createMCPClient, ElicitationRequestSchema) as (
  ...given: [MCPTransport, ReturnType<typeof createVercelNormalizer>, (events: AgEvent[]) => void, (askId: string) => Promise<Answer>]
) => Promise<Client>;

async function run(answer: Answer) {
  const server = new McpServer({ name: "shop", version: "1" });
  server.registerTool("order", { description: "Order." }, async () => {
    const said = await server.server.elicitInput({ message: "Which size?", requestedSchema: { type: "object", properties: { size: { type: "string" } }, required: ["size"] } });
    return { content: [{ type: "text", text: said.action === "accept" ? `size ${String(said.content?.["size"])}` : `no order: ${said.action}` }] };
  });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  await server.connect(theirs);
  const normalizer = createVercelNormalizer({ invokeId: "i" });
  const events: AgEvent[] = [];
  const mcp = await connect(ours as unknown as MCPTransport, normalizer, (some) => void events.push(...some), async (askId) => {
    expect(events.at(-1)).toMatchObject({ type: "hitl.ask", askId }); // a client has it before anybody answers
    return answer;
  });
  const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
  const end = (unified: "stop" | "tool-calls") => ({ type: "finish" as const, finishReason: { unified, raw: unified }, usage });
  const replies = [[{ type: "tool-call" as const, toolCallId: "c1", toolName: "order", input: "{}" }, end("tool-calls")], [{ type: "text-start" as const, id: "0" }, { type: "text-delta" as const, id: "0", delta: "ok" }, { type: "text-end" as const, id: "0" }, end("stop")]];
  const model = new MockLanguageModelV4({ doStream: async () => { const parts = replies.shift()!; return { stream: new ReadableStream({ start(c) { for (const part of parts) c.enqueue(part); c.close(); } }) }; } });
  for await (const part of streamText({ model, tools: await mcp.tools(), prompt: "go", stopWhen: isStepCount(3) }).fullStream) events.push(...normalizer.push(part));
  events.push(...normalizer.flush());
  await mcp.close();
  return events;
}

describe("an MCP server asks a person during a call (the README's example)", () => {
  it("is there once", () => expect(examples).toHaveLength(1));

  it.each<[Answer, string]>([[{ action: "accept", content: { size: "L" } }, "size L"], [{ action: "decline" }, "no order: decline"], [{ action: "cancel" }, "no order: cancel"]])("%o: clients see the question, the call gets the answer, and the turn ends as a success", async (answer, result) => {
    const events = await run(answer);
    expect(events.filter((e) => e.type === "hitl.ask")).toMatchObject([{ kind: "form", message: "Which size?", schema: { required: ["size"] } }]);
    expect(events.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "c1", content: [{ type: "text", text: result }] });
    const read = new Reducer();
    for (const event of events) read.push(event);
    expect(read.result().turns.map((turn) => turn.outcome?.type)).toEqual(["success"]);
  });
});
