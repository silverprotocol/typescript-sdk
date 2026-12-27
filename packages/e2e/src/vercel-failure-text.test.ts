/** Failures of the real AI SDK and its real providers, with a server and a tool server of this test's own: what a client is told. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createMCPClient } from "@ai-sdk/mcp";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, type LanguageModel, type ToolSet } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REQUEST_FAILED, Reducer, TOOL_FAILED, type AgEvent } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

const KEY = "sk-proj-Fake0Fake1Fake2Fake3", PASSWORD = "Fake-pass-9";
const [REQUEST, TOOL] = [REQUEST_FAILED, TOOL_FAILED];
type Answer = (request: IncomingMessage, response: ServerResponse, body: string) => void;
let answer: Answer;
let host = "";
const server = createServer((q, s) => {
  let body = "";
  q.on("data", (d) => (body += String(d))).on("end", () => answer(q, s, body));
});
beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

type Settings = { baseURL: string; apiKey: string };
const MODELS: { [name: string]: (s: Settings) => LanguageModel } = {
  "OpenAI Responses": (s) => createOpenAI(s).responses("m"),
  "OpenAI Chat Completions": (s) => createOpenAI(s).chat("m"),
  Anthropic: (s) => createAnthropic(s)("claude-x"),
  Google: (s) => createGoogle(s)("gemini-x"),
};
/** A run as clients get it, by default and with the reasons, and the reason the SDK gave. */
async function failed(model: LanguageModel, tools: ToolSet = {}) {
  const reasons: string[] = [];
  const parts: { type: string; error?: unknown }[] = [];
  for await (const part of streamText({ model, tools, prompt: "q", maxRetries: 0, onError: () => {} }).fullStream) {
    parts.push(part);
    if (part.type === "error" || part.type === "tool-error") reasons.push(String((part.error as { message?: unknown }).message));
  }
  const read = (carryErrorText: boolean) => {
    const n = createVercelNormalizer({ invokeId: "f", carryErrorText });
    const events: AgEvent[] = [...parts.flatMap((p) => n.push(p)), ...n.flush()];
    const fold = new Reducer();
    for (const e of events) fold.push(e);
    return { events, all: JSON.stringify([events, fold.result()]) };
  };
  return { reasons: reasons.join("\n"), off: read(false), on: read(true) };
}

describe.each(Object.keys(MODELS))("%s", (name) => {
  const model = (s: Partial<Settings>) => MODELS[name]!({ baseURL: `http://${host}/v1`, apiKey: KEY, ...s });

  it.each<[string, () => Partial<Settings>, string]>([
    ["the runtime refuses to send it, one way", () => ({ apiKey: `${KEY}\nx` }), KEY],
    ["the runtime refuses to send it, another way", () => ({ baseURL: `http://user:${PASSWORD}@${host}/v1` }), PASSWORD],
    ["the server refuses it", () => ({}), KEY],
  ])("a request that fails: %s", async (_how, settings, secret) => {
    answer = (q, s) => {
      const said = q.headers.authorization ?? q.headers["x-api-key"] ?? q.headers["x-goog-api-key"];
      s.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { message: `not valid: ${String(said)}`, type: "auth", code: 401, status: "UNAUTHENTICATED" } }));
    };
    const { reasons, off, on } = await failed(model(settings()));
    expect(reasons, "the SDK's reason holds it, or this test shows nothing").toContain(secret);
    expect(off.events.at(-1)).toMatchObject({ type: "turn.error", message: REQUEST });
    for (const { all } of [off, on]) expect(all).not.toContain(secret);
    expect((on.events.at(-1) as { message?: string }).message).not.toBe(REQUEST);
  });
});

it("a tool server that refuses a call", async () => {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "c", content: [], stop_reason: null, usage } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tu", name: "look", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  answer = (q, s, body) => {
    if (q.method !== "POST") return void s.writeHead(405).end();
    if (q.url!.startsWith("/v1")) return void s.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    const m = JSON.parse(body) as { id?: number; method: string; params: { protocolVersion: string } };
    const ok = (result: object) => void s.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
    if (m.method === "initialize") return ok({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } });
    if (m.id === undefined) return void s.writeHead(202).end();
    if (m.method === "tools/list") return ok({ tools: [{ name: "look", inputSchema: { type: "object", properties: {} } }] });
    s.writeHead(401).end(`denied: ${String(q.headers.authorization)}`);
  };
  const client = await createMCPClient({ transport: { type: "http", url: `http://${host}/mcp`, headers: { Authorization: `Bearer ${KEY}` } } });
  const { reasons, off, on } = await failed(createAnthropic({ baseURL: `http://${host}/v1`, apiKey: "k" })("claude-x"), await client.tools());
  await client.close();
  expect(reasons).toContain(KEY);
  expect(off.events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "error", errorText: TOOL });
  for (const { all } of [off, on]) expect(all).not.toContain(KEY);
  expect(on.all).toContain("denied: Bearer [removed]");
});
