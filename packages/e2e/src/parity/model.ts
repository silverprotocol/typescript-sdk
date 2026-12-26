/**
 * One scripted model behind a local HTTP server, in the wire formats of three
 * providers: Anthropic Messages, OpenAI Responses and Gemini. The five engines
 * run unchanged against it, so any difference between their views comes from the
 * framework or from our package, not from the model.
 *
 * The reply is chosen by the request, not by counting requests, because an engine
 * may send calls of its own: a request that already holds the results of n rounds
 * of tool calls gets reply n.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Reply {
  text?: string;
  calls?: Array<{ name: string; args: { [k: string]: unknown } }>;
}

export const INPUT_TOKENS = 100;
export const OUTPUT_TOKENS = 20;

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

/** Text as a model streams it: a few words at a time. */
const pieces = (text: string): string[] => text.match(/\S+\s*(?:\S+\s*)?/g) ?? [];

function anthropic(reply: Reply, round: number, model: string): string {
  const out: string[] = [];
  const ev = (type: string, data: Json) => out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message: { id: `msg_scripted_${round}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: INPUT_TOKENS, output_tokens: 1 } } });
  let index = 0;
  if (reply.text !== undefined) {
    ev("content_block_start", { index, content_block: { type: "text", text: "" } });
    for (const text of pieces(reply.text)) ev("content_block_delta", { index, delta: { type: "text_delta", text } });
    ev("content_block_stop", { index: index++ });
  }
  for (const [i, call] of (reply.calls ?? []).entries()) {
    ev("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_scripted_${round}_${i}`, name: call.name, input: {} } });
    ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args) } });
    ev("content_block_stop", { index: index++ });
  }
  ev("message_delta", { delta: { stop_reason: reply.calls === undefined ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: OUTPUT_TOKENS } });
  ev("message_stop", {});
  return out.join("");
}

function openai(reply: Reply, round: number, model: string): string {
  const out: string[] = [];
  let seq = 0;
  const ev = (type: string, data: Json) => out.push(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
  const response = (status: string, output: Json[], usage: Json | null): Json => ({ id: `resp_scripted_${round}`, object: "response", created_at: 1, status, model, output, usage, error: null, incomplete_details: null, instructions: null, metadata: {}, parallel_tool_calls: true, temperature: 1, tool_choice: "auto", tools: [], top_p: 1 });
  ev("response.created", { response: response("in_progress", [], null) });
  const output: Json[] = [];
  if (reply.text !== undefined) {
    const id = `msg_scripted_${round}`;
    const output_index = output.length;
    ev("response.output_item.added", { output_index, item: { id, type: "message", status: "in_progress", role: "assistant", content: [] } });
    ev("response.content_part.added", { output_index, item_id: id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    for (const delta of pieces(reply.text)) ev("response.output_text.delta", { output_index, item_id: id, content_index: 0, delta });
    const part = { type: "output_text", text: reply.text, annotations: [] };
    ev("response.output_text.done", { output_index, item_id: id, content_index: 0, text: reply.text });
    ev("response.content_part.done", { output_index, item_id: id, content_index: 0, part });
    const item = { id, type: "message", status: "completed", role: "assistant", content: [part] };
    ev("response.output_item.done", { output_index, item });
    output.push(item);
  }
  for (const [i, call] of (reply.calls ?? []).entries()) {
    const id = `fc_scripted_${round}_${i}`;
    const output_index = output.length;
    const item = { id, type: "function_call", status: "completed", call_id: `call_scripted_${round}_${i}`, name: call.name, arguments: JSON.stringify(call.args) };
    ev("response.output_item.added", { output_index, item: { ...item, status: "in_progress", arguments: "" } });
    ev("response.function_call_arguments.delta", { output_index, item_id: id, delta: item.arguments });
    ev("response.function_call_arguments.done", { output_index, item_id: id, arguments: item.arguments });
    ev("response.output_item.done", { output_index, item });
    output.push(item);
  }
  const usage = { input_tokens: INPUT_TOKENS, input_tokens_details: { cached_tokens: 0 }, output_tokens: OUTPUT_TOKENS, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: INPUT_TOKENS + OUTPUT_TOKENS };
  ev("response.completed", { response: response("completed", output, usage) });
  return out.join("");
}

function gemini(reply: Reply, round: number, model: string): string {
  const parts: Json[][] = [...pieces(reply.text ?? "").map((text) => [{ text }]), ...(reply.calls ?? []).map((c, i) => [{ functionCall: { id: `call_scripted_${round}_${i}`, name: c.name, args: c.args } }])];
  return parts
    .map((p, i) => {
      const last = i === parts.length - 1;
      const usageMetadata = { promptTokenCount: INPUT_TOKENS, candidatesTokenCount: OUTPUT_TOKENS, totalTokenCount: INPUT_TOKENS + OUTPUT_TOKENS };
      return `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: p }, ...(last ? { finishReason: "STOP" } : {}) }], modelVersion: model, responseId: `scripted_${round}`, ...(last ? { usageMetadata } : {}) })}\r\n\r\n`;
    })
    .join("");
}

/** How many rounds of tool results the request holds. */
function rounds(path: string, body: Json): number {
  if (path.includes("/messages")) return list(body["messages"]).filter((m) => m["role"] === "user" && list(m["content"]).some((c) => c["type"] === "tool_result")).length;
  if (path.includes("/responses")) {
    const types = list(body["input"]).map((i) => i["type"]);
    return types.filter((t, i) => t === "function_call_output" && types[i + 1] !== "function_call_output").length;
  }
  return list(body["contents"]).filter((c) => list(c["parts"]).some((p) => p["functionResponse"] !== undefined)).length;
}

export interface ScriptedModel {
  url: string;
  close(): Promise<void>;
}

export async function serveModel(replies: readonly Reply[]): Promise<ScriptedModel> {
  const answer = (req: IncomingMessage, res: ServerResponse, raw: string): void => {
    const path = req.url ?? "";
    const body = (raw === "" ? {} : JSON.parse(raw)) as Json;
    const send = (text: string) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(text);
    };
    const round = rounds(path, body);
    const scripted = replies[round];
    // The script says `weather`; an engine may have told the model a longer name for it (mcp__app__weather).
    const told = list(body["tools"]).flatMap((t) => (typeof t["name"] === "string" ? [t["name"]] : []));
    const nameOf = (name: string) => told.find((t) => t === name || t.endsWith(`__${name}`)) ?? name;
    const reply = scripted?.calls === undefined ? scripted : { ...scripted, calls: scripted.calls.map((c) => ({ ...c, name: nameOf(c.name) })) };
    if (req.method !== "POST" || reply === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "not_found_error", message: `the script has no reply for ${req.method} ${path}, round ${round}` } }));
    } else if (path.includes("/messages")) send(anthropic(reply, round, String(body["model"])));
    else if (path.includes("/responses")) send(openai(reply, round, String(body["model"])));
    else send(gemini(reply, round, /models\/([^:]+):/.exec(path)?.[1] ?? "unknown"));
  };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => answer(req, res, raw));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
