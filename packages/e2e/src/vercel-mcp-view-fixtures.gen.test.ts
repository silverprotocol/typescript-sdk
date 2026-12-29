/**
 * What the AI SDK gives a package of an MCP tool's view (MCP Apps). The standard lets a server name the view on the tool
 * alone; a result need not repeat it. The real `streamText` and the real MCP client run here against a real MCP server over
 * HTTP, all on this machine; only the model is scripted.
 *
 * GEN_VERCEL_MCP_VIEW=1 writes `fixtures/vercel-mcp-view/ai-<version>.json` for the installed version. Without it, the same
 * run is compared with the file; with a version that has none, nothing runs.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createMCPClient } from "@ai-sdk/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { type LanguageModel, stepCountIs, streamText } from "ai";
import { describe, expect, it } from "vitest";
import type { AgEvent } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

type Part = { type: string; [k: string]: unknown };
const VIEW = { ui: { resourceUri: "ui://weather/card.html" } };
/** Where the server names the view. */
const CASES = { "on the tool": [VIEW, undefined], "on the tool and the result": [VIEW, VIEW], "on the result": [undefined, VIEW], nowhere: [undefined, undefined] } as const;

async function run(onTool: typeof VIEW | undefined, onResult: typeof VIEW | undefined): Promise<Part[]> {
  const http = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const server = new McpServer({ name: "app", version: "1.0.0" });
      server.registerTool("weather", { description: "The weather in Turin.", ...(onTool !== undefined ? { _meta: onTool } : {}) }, async () => ({ content: [{ type: "text", text: "21 degrees" }], structuredContent: { degrees: 21 }, ...(onResult !== undefined ? { _meta: onResult } : {}) }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await server.connect(transport as never);
      await transport.handleRequest(req, res, body === "" ? undefined : JSON.parse(body));
    });
  });
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  const client = await createMCPClient({ name: "app", transport: { type: "http", url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp` } });
  const finish = (unified: string) => ({ type: "finish", finishReason: { unified, raw: unified }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } });
  const replies = [[{ type: "tool-call", toolCallId: "call_1", toolName: "weather", input: "{}" }, finish("tool-calls")], [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", delta: "It is warm." }, { type: "text-end", id: "0" }, finish("stop")]];
  const doStream = async () => ({ stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...(replies.shift() ?? [])]) c.enqueue(p); c.close(); } }) });
  const model = { specificationVersion: "v3", provider: "scripted", modelId: "scripted", supportedUrls: {}, doStream } as unknown as LanguageModel;
  try {
    const parts: Part[] = [];
    for await (const part of streamText({ model, tools: await client.tools(), prompt: "How is the weather in Turin?", stopWhen: stepCountIs(3) }).fullStream) {
      // Times, and ids that are new in each run.
      const { performance: _performance, response: _response, request: _request, ...rest } = part as Part;
      parts.push(JSON.parse(JSON.stringify(rest)) as Part);
    }
    return parts;
  } finally {
    await client.close();
    http.closeAllConnections();
    http.close();
  }
}

const { version } = JSON.parse(readFileSync(new URL("../node_modules/ai/package.json", import.meta.url), "utf8")) as { version: string };
const FILE = new URL(`../fixtures/vercel-mcp-view/ai-${version}.json`, import.meta.url);
const GEN = process.env["GEN_VERCEL_MCP_VIEW"] === "1";
const done = (parts: readonly Part[]): AgEvent | undefined => {
  const n = createVercelNormalizer({ invokeId: "vercel" });
  return parts.flatMap((p) => n.push(p)).find((e) => e.type === "tool.done");
};

describe.runIf(GEN || existsSync(FILE))("a view that an MCP server names for its tool", () => {
  it("the recording is what the SDK gives today", async () => {
    const now: { [name: string]: Part[] } = {};
    for (const [name, [onTool, onResult]] of Object.entries(CASES)) now[name] = await run(onTool, onResult);
    if (GEN) writeFileSync(FILE, `${JSON.stringify(now, null, 1)}\n`);
    expect(now).toEqual(JSON.parse(readFileSync(FILE, "utf8")));
  }, 60_000);

  const recorded = (existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {}) as { [name in keyof typeof CASES]: Part[] };
  const app = (part: Part | undefined) => (part?.["toolMetadata"] as { app?: { resourceUri?: string } } | undefined)?.app?.resourceUri;

  it("the SDK gives the view of the tool on the call and on the result; the result itself holds it only if the server put it there", () => {
    for (const [name, [onTool, onResult]] of Object.entries(CASES) as [keyof typeof CASES, readonly [unknown, unknown]][]) {
      const [call, result] = ["tool-call", "tool-result"].map((type) => recorded[name].find((p) => p.type === type));
      const uri = onTool === undefined ? undefined : "ui://weather/card.html";
      expect([app(call), app(result)], name).toEqual([uri, uri]);
      expect((result!["output"] as { _meta?: unknown })._meta, name).toEqual(onResult);
    }
  });

  it("this package names the view that stands on the tool, and only that one", () => {
    const view = (name: keyof typeof CASES) => (done(recorded[name]) as { toolMetadata?: { [k: string]: unknown } }).toolMetadata?.["agjson/view"];
    for (const [name, [onTool]] of Object.entries(CASES) as [keyof typeof CASES, readonly [unknown, unknown]][]) expect(view(name), name).toEqual(onTool === undefined ? undefined : { resourceUri: "ui://weather/card.html" });
  });

  it("the data for a view stands in one place, whether the tool or the result names the view", () => {
    const uiData = (name: keyof typeof CASES) => (done(recorded[name]) as { uiData?: unknown }).uiData;
    expect(uiData("on the tool and the result")).toEqual({ degrees: 21 });
    expect(uiData("on the result")).toEqual({ degrees: 21 });
    expect(uiData("on the tool")).toEqual({ degrees: 21 });
    expect(uiData("nowhere")).toBeUndefined();
  });
});
