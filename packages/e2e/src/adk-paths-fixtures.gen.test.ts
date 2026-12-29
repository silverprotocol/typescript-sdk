/**
 * adk-paths-fixtures.gen.test.ts — generator for ADK runs on paths that no other recording reaches.
 *
 * NOT part of the CI gate: runs only with GEN_ADK_PATHS=1. It drives the REAL @google/adk engine (the e2e pin)
 * with a scripted model: no key, and no network beyond a tool server on this machine. What the normalizer is given
 * is written as it is (a JSON round-trip) to fixtures/adk-paths/.
 *
 *  - restart-finished, restart-unknown: a person says yes to `pay`, and the server stops while the tool runs. A new
 *    server loads the session, and the app says what became of the call: it has the result, or nobody knows.
 *    `.invoke1` is the run that asks. `.invoke2` is what the app gives the normalizer after the stop: the entries
 *    that createAdkInput().answers() reports, then the events of the run that goes on.
 *    What a client should see. Finished: the call closes once, `ok`, with the app's result, then the answer.
 *    Unknown: it closes once, as an error that says nobody knows whether it ran, then the answer. No tool runs.
 *  - embedded-resource: a tool of an MCP server returns a text and two embedded resources, one of text and one of
 *    bytes. What a client should see: one result, `ok`, with a text block and two `resource` blocks.
 *  - empty-reply.sse, empty-reply.none: a reply that ends at its token limit, with nothing but thinking behind it.
 *    What a client should see: a turn without a text, whose usage counts the call's tokens once, also in SSE, where
 *    ADK reports them twice.
 *
 *   GEN_ADK_PATHS=1 npx vitest run --config ../../vitest.config.ts src/adk-paths-fixtures.gen.test.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { BaseLlm, type BaseLlmConnection, createEvent, FunctionTool, Gemini, InMemorySessionService, LlmAgent, type LlmRequest, type LlmResponse, MCPToolset, Runner, StreamingMode } from "@google/adk";
import { GenerateContentResponse } from "@google/genai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AgHostWord, JsonValue } from "@silverprotocol/core";
import { createAdkInput } from "@silverprotocol/google-adk";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const DIR = join(import.meta.dirname, "..", "fixtures", "adk-paths");
const plain = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;
const write = (name: string, events: JsonValue[]): void => {
  expect(events.length, name).toBeGreaterThan(0);
  mkdirSync(DIR, { recursive: true });
  writeFileSync(join(DIR, `${name}.native.json`), JSON.stringify(events, null, 2) + "\n");
};

/** Calls the tool once, and answers when the conversation holds the call. */
class Scripted extends BaseLlm {
  constructor(readonly call: { id: string; name: string; args: Record<string, unknown> }) {
    super({ model: "stub" });
  }
  override async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
    const called = JSON.stringify(request.contents).includes('"functionCall"');
    yield { content: { role: "model", parts: [called ? { text: "Done." } : { functionCall: this.call }] }, turnComplete: true };
  }
  override connect(): Promise<BaseLlmConnection> {
    throw new Error("not a live model");
  }
}

type RunArgs = Pick<Parameters<Runner["runAsync"]>[0], "newMessage" | "invocationId" | "runConfig">;
const go: RunArgs = { newMessage: { role: "user", parts: [{ text: "Go." }] } };

async function app(agent: () => LlmAgent) {
  const sessionService = new InMemorySessionService();
  const { id: sessionId } = await sessionService.createSession({ appName: "app", userId: "user-1" });
  const load = async () => (await sessionService.getSession({ appName: "app", userId: "user-1", sessionId }))!;
  return {
    load,
    put: async (event: Parameters<typeof createEvent>[0]) => sessionService.appendEvent({ session: await load(), event: createEvent(event) }),
    run: async (args: RunArgs): Promise<JsonValue[]> => {
      const events: JsonValue[] = [];
      for await (const event of new Runner({ appName: "app", sessionService, agent: agent() }).runAsync({ userId: "user-1", sessionId, ...args })) events.push(plain(event));
      return events;
    },
  };
}

async function restart(word: (key: string) => AgHostWord): Promise<[JsonValue[], JsonValue[]]> {
  let [ran, stops] = [0, true];
  const pay = () =>
    new FunctionTool({
      name: "pay",
      description: "Pay.",
      parameters: z.object({ amount: z.number() }),
      requireConfirmation: true,
      execute: async () => {
        ran++;
        if (stops) await new Promise(() => {}); // The server stops while the tool runs.
        return { paid: true };
      },
    });
  const a = await app(() => new LlmAgent({ name: "agent", model: new Scripted({ id: "call-pay", name: "pay", args: { amount: 5 } }), tools: [pay()] }));
  const first = await a.run(go);
  const input = createAdkInput();
  const [asked] = input.openAsks(await a.load());
  const yes = input.answers(await a.load(), [{ answers: [{ askId: asked!.ask.askId, status: "resolved" }] }], { started: [] });
  void a.run(yes.native.run);
  await expect.poll(() => ran).toBe(1);
  [ran, stops] = [0, false];
  const [open, ...more] = input.openAsks(await a.load());
  expect([open?.mayHaveRun, more.length]).toEqual([true, 0]);
  const { native, report } = input.answers(await a.load(), [], word(open!.key));
  for (const event of native.append) await a.put(event);
  const second = [...report, ...(await a.run(native.run))];
  expect(ran, "no tool runs after the stop").toBe(0);
  return [first, second];
}

async function embeddedResource(): Promise<JsonValue[]> {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") return void res.writeHead(405, { Allow: "POST" }).end();
    const mcp = new McpServer({ name: "files", version: "0.0.0" });
    mcp.registerTool("read_files", { description: "Read the files." }, async () => ({
      content: [
        { type: "text", text: "Two files." },
        { type: "resource", resource: { uri: "file:///notes.txt", mimeType: "text/plain", text: "Buy milk." } },
        { type: "resource", resource: { uri: "file:///dot.bin", mimeType: "application/octet-stream", blob: "AAEC" } },
      ],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => void Promise.all([transport.close(), mcp.close()]).catch(() => undefined));
    void mcp.connect(transport).then(() => transport.handleRequest(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tools = new MCPToolset({ type: "StreamableHTTPConnectionParams", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` });
  try {
    const a = await app(() => new LlmAgent({ name: "agent", model: new Scripted({ id: "call-files", name: "read_files", args: {} }), tools: [tools] }));
    return await a.run(go);
  } finally {
    await tools.close();
    server.closeAllConnections();
    server.close();
  }
}

/** ADK's own Gemini class with its transport replaced: the one reply spends its budget on thinking. */
class EmptyReply extends Gemini {
  constructor() {
    super({ model: "gemini-stub", apiKey: "stub-not-a-key" });
    const reply = Object.assign(new GenerateContentResponse(), {
      candidates: [{ finishReason: "MAX_TOKENS" }],
      usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 100, totalTokenCount: 110 },
    });
    const models = {
      generateContent: async () => reply,
      generateContentStream: async () =>
        (async function* () {
          yield reply;
        })(),
    };
    Object.defineProperty(this, "_apiClient", { value: { models } });
  }
}

describe.runIf(process.env["GEN_ADK_PATHS"] === "1")("ADK runs on paths that no other recording reaches (real @google/adk, scripted model)", () => {
  it("writes fixtures/adk-paths/*.native.json", async () => {
    const words: [string, (key: string) => AgHostWord][] = [
      ["finished", (key) => ({ started: [], finished: [{ key, outcome: { receipt: 7 } }] })],
      ["unknown", (key) => ({ started: [key] })],
    ];
    for (const [name, word] of words) {
      const [first, second] = await restart(word);
      write(`restart-${name}.invoke1`, first);
      write(`restart-${name}.invoke2`, second);
    }
    write("embedded-resource", await embeddedResource());
    for (const [name, streamingMode] of [["sse", StreamingMode.SSE], ["none", StreamingMode.NONE]] as const) {
      const a = await app(() => new LlmAgent({ name: "agent", model: new EmptyReply() }));
      write(`empty-reply.${name}`, await a.run({ ...go, runConfig: { streamingMode, maxLlmCalls: 3 } }));
    }
  }, 120_000);
});
