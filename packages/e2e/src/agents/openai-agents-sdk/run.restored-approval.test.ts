/**
 * Hosted MCP requests that stay open over saved runs, through the REAL `@openai/agents`
 * runner. A saved and restored run brings a request again without its own `id`. The model is
 * scripted by a local server; no key, no network, no recording.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, hostedMcpTool, OpenAIProvider, Runner, RunState } from "@openai/agents";
import { toJsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

const request = (id: string): object => ({ type: "mcp_approval_request", id, name: "send", arguments: "{}", server_label: "x" });

describe("a hosted MCP request that is still open in a restored run", () => {
  let server: Server;
  let baseURL = "";
  beforeAll(async () => {
    server = createServer((req, res) => {
      req.resume();
      const response = { id: "resp_1", object: "response", created_at: 1, model: "m", tools: [], output: ["q1", "q2", "q3"].map(request) };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of [
        { type: "response.created", response: { ...response, output: [] } },
        { type: "response.completed", response: { ...response, status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    baseURL = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  it("is asked for again under its own id", async () => {
    const runner = new Runner({ tracingDisabled: true, modelProvider: new OpenAIProvider({ apiKey: "none", baseURL, useResponses: true }) });
    const agent = new Agent({ name: "A", model: "m", tools: [hostedMcpTool({ serverLabel: "x", serverUrl: "https://x.example", requireApproval: "always" })] });
    const cards: unknown[] = [];
    const leg = async (input: Parameters<typeof runner.run>[1], invokeId: string): Promise<{ asks: unknown[]; bare: number; saved: string }> => {
      const n = createOpenaiNormalizer({ invokeId, threadId: "t" });
      const asks: unknown[] = [];
      let bare = 0;
      const stream = await runner.run(agent, input, { stream: true });
      for await (const e of stream) {
        if (e.type === "run_item_stream_event" && e.name === "tool_approval_requested" && Reflect.get(Object(e.item.rawItem), "id") === undefined) bare++;
        for (const ev of n.push(toJsonValue(e))) {
          if (ev.type === "hitl.ask") asks.push([ev.askId, ev.toolCallId]);
          if (ev.type === "tool.start") cards.push([ev.toolCallId, ev.name, ev.serverName]);
        }
      }
      await stream.completed;
      return { asks, bare, saved: stream.state.toString() };
    };
    const first = await leg("x", "inv_1");
    expect(first.asks).toEqual([["approval_q1", "q1"], ["approval_q2", "q2"], ["approval_q3", "q3"]]);
    // Each card says which tool of which server is asking.
    expect(cards).toEqual([["q1", "send", "x"], ["q2", "send", "x"], ["q3", "send", "x"]]);
    const state = await RunState.fromString(agent, first.saved);
    state.approve(state.getInterruptions()[0]!);
    const second = await leg(state, "inv_2");
    // What makes this case: the SDK's items have lost their id.
    expect(second.bare).toBe(2);
    expect(second.asks).toEqual([["approval_q2", "q2"], ["approval_q3", "q3"]]);
  });
});
