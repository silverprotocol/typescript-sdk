/** A capture asks only the address that it names: every client that runs in this process, against a server that sends it elsewhere. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { GoogleGenAI } from "@google/genai";
import { Agent, OpenAIProvider, Runner, setTracingDisabled } from "@openai/agents";
import { generateText } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCaptureCli } from "./capture-cli.js";
import { refuseRedirects } from "./no-redirects.js";

const port = (server: Server): number => (server.address() as AddressInfo).port;
const listen = (server: Server): Promise<void> => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const reached: string[] = [];
let asked = 0;
const other = createServer((req, res) => { reached.push(req.url ?? ""); res.writeHead(400); res.end("{}"); });
const named = createServer((req, res) => { req.resume(); asked++; res.writeHead(307, { location: `http://localhost:${port(other)}/other` }); res.end(); });
beforeAll(() => Promise.all([listen(other), listen(named)]));
afterAll(() => { for (const one of [other, named]) { one.closeAllConnections(); one.close(); } });

const apiKey = "made-up";
const pi = async (api: string, baseUrl: string): Promise<void> => {
  const model = { id: "m", name: "m", api, provider: api.split("-")[0]!, baseUrl, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000, maxTokens: 100 };
  const { errorMessage } = await streamSimple(model as never, { messages: [{ role: "user", content: "a", timestamp: 1 }] }, { apiKey, maxRetries: 0 }).result();
  if (errorMessage !== undefined) throw new Error(errorMessage);
};
const ask = (model: Parameters<typeof generateText>[0]["model"]): Promise<unknown> => generateText({ model, prompt: "a", maxRetries: 0 });
const CLIENTS: { [name: string]: (baseURL: string) => Promise<unknown> } = {
  "@ai-sdk/openai": (baseURL) => ask(createOpenAI({ apiKey, baseURL })("m")),
  "@ai-sdk/anthropic": (baseURL) => ask(createAnthropic({ apiKey, baseURL })("m")),
  "@ai-sdk/google": (baseURL) => ask(createGoogle({ apiKey, baseURL })("m")),
  "@openai/agents": (baseURL) => {
    setTracingDisabled(true);
    return new Runner({ modelProvider: new OpenAIProvider({ apiKey, baseURL }), tracingDisabled: true }).run(new Agent({ name: "a", model: "m" }), "a");
  },
  "@google/genai": (baseUrl) => new GoogleGenAI({ apiKey, httpOptions: { baseUrl } }).models.generateContent({ model: "m", contents: "a" }),
  "pi, anthropic": (baseUrl) => pi("anthropic-messages", baseUrl),
  "pi, openai": (baseUrl) => pi("openai-responses", baseUrl),
  "pi, google": (baseUrl) => pi("google-generative-ai", baseUrl),
};

describe("a capture asks only the address that it names", () => {
  it.each(Object.entries(CLIENTS))("%s", async (_, use) => {
    const before = asked;
    const restore = refuseRedirects();
    try {
      await expect(use(`http://127.0.0.1:${port(named)}`)).rejects.toThrow();
    } finally {
      restore();
    }
    expect(asked).toBeGreaterThan(before);
    expect(reached).toEqual([]);
  }, 60_000);

  it("control: without it, the other address is reached", async () => {
    await (await fetch(`http://127.0.0.1:${port(named)}/a`)).text();
    expect(reached).toEqual(["/other"]);
  });

  it("the global fetch is back after a capture, also after one that failed", async () => {
    const saved = { ...process.env };
    const own = globalThis.fetch;
    try {
      process.env["ANTHROPIC_API_KEY"] = "made-up";
      delete process.env["CAPTURE_DOLLARS"];
      await expect(runCaptureCli("api-error-auth", "claude")).rejects.toThrow(/CAPTURE_DOLLARS is required/);
    } finally {
      process.env = saved;
    }
    expect(globalThis.fetch).toBe(own);
  });
});
