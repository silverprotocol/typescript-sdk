/**
 * Context compaction through the REAL `@openai/agents` runner and its Responses model.
 * Only the server is scripted: a local one that sends the raw events. So the order of the
 * SDK's own events is the SDK's, never one written here. No key, no network, no recording.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Agent, OpenAIProvider, Runner, tool } from "@openai/agents";
import { z } from "zod";
import { AgEvent, Reducer, toJsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

type Item = { type: string; id: string; [k: string]: unknown };
const compaction = (n: number): Item => ({ type: "compaction", id: `cmp_${n}`, encrypted_content: `blob_${n}` });
const answer: Item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Answer", annotations: [] }] };
const call: Item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "t", arguments: "{}", status: "completed" };

function rawEvents(id: string, output: Item[]): object[] {
  const response = { id, object: "response", created_at: 1, model: "m", tools: [], output: [] as Item[] };
  return [
    { type: "response.created", response },
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item: item.type === "message" ? { ...item, content: [] } : item },
      ...(item.type === "message" ? [{ type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: "Answer" }] : []),
      ...(item.type === "function_call" ? [{ type: "response.function_call_arguments.done", item_id: item.id, output_index, arguments: "{}" }] : []),
      { type: "response.output_item.done", output_index, item },
    ]),
    { type: "response.completed", response: { ...response, status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
}

describe("context compaction, real runner", () => {
  let script: Item[][] = [];
  let server: Server;
  let baseURL = "";
  beforeAll(async () => {
    let n = 0;
    server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of rawEvents(`resp_${++n}`, script.shift() ?? [])) res.write(`event: ${String(Reflect.get(e, "type"))}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    baseURL = `http://127.0.0.1:${port}/v1`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  it.each([
    ["then an answer", [[compaction(1), answer]], [["blob_1", "Answer"]]],
    ["and a function call, then an answer", [[compaction(1), call], [answer]], [["blob_1", "tool-call", "tool-result"], ["Answer"]]],
    ["after a tool round, then an answer", [[call], [compaction(1), answer]], [["tool-call", "tool-result"], ["blob_1", "Answer"]]],
    ["then an answer and a second compaction, as OpenAI sends it", [[compaction(1), answer, compaction(2)]], [["blob_1", "Answer", "blob_2"]]],
    ["twice in a run", [[compaction(1), call], [compaction(2), answer]], [["blob_1", "tool-call", "tool-result"], ["blob_2", "Answer"]]],
  ])("a compaction %s: the fold goes on and holds it in its place", async (_name, replies, stored) => {
    script = [...replies];
    const t = tool({ name: "t", description: "d", parameters: z.object({}), execute: async () => "R" });
    const runner = new Runner({ tracingDisabled: true, modelProvider: new OpenAIProvider({ apiKey: "none", baseURL, useResponses: true }) });
    const stream = await runner.run(new Agent({ name: "A", model: "m", tools: [t] }), "x", { stream: true });
    const n = createOpenaiNormalizer({ invokeId: "inv", threadId: "t" });
    const r = new Reducer();
    const order: string[] = [];
    for await (const e of stream) {
      if (e.type === "run_item_stream_event") order.push(e.name);
      else if (e.type === "raw_model_stream_event" && e.data.type === "response_done") order.push("done");
      for (const ev of n.push(toJsonValue(e))) r.push(AgEvent.parse(ev));
    }
    await stream.completed;
    for (const ev of n.flush()) r.push(AgEvent.parse(ev));
    // What makes this case hard: the SDK's own item comes only after the reply has closed.
    expect(order.indexOf("compaction_item_created")).toBeGreaterThan(order.indexOf("done"));
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.map((m) => m.content.map((b) => (b.type === "text" ? b.text : b.type === "compaction" ? b.opaque?.value : b.type)))).toEqual(stored);
    expect(r.result().turns.every((turn) => turn.outcome?.type === "success")).toBe(true);
  });
});
