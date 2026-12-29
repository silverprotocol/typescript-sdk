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
  /** What the model thinks before it answers, as the provider shows it. */
  thinking?: string;
  text?: string;
  /** A web page the text is based on, as the provider's own search tool cites it. */
  source?: { url: string; title: string };
  calls?: Array<{ name: string; args: { [k: string]: unknown } }>;
  /** Words of the first document of the request that the text rests on. Only in Anthropic's form. */
  quotes?: string;
  /** A file the model makes beside its text. Anthropic's API has none. */
  makes?: { mediaType: string; data: string };
  /** The server refuses the request with this message (HTTP 400, which no engine retries). */
  refuse?: string;
  /** Set on the first reply to a later message of the user: words of that message. */
  after?: string;
  /** The model reached the limit of tokens in the middle of its text. */
  cutOff?: true;
  /** The stream stops after the first piece of the text and stays open, so that the user can cancel. */
  hangs?: true;
}

/** The second agent's instructions. The model knows by them that it speaks as that agent. */
export const HELPER_INSTRUCTIONS = "You are the helper. You look up the weather with your tool.";

/** One red pixel, as a file that the model or a tool gives. */
export const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

export const INPUT_TOKENS = 100;
export const OUTPUT_TOKENS = 20;

const SIGNATURE = "c2NyaXB0ZWQgc2lnbmF0dXJl";

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

/** Text as a model streams it: a few words at a time. */
const pieces = (text: string): string[] => text.match(/\S+\s*(?:\S+\s*)?/g) ?? [];

function anthropic(reply: Reply, round: number, model: string): string {
  const out: string[] = [];
  const ev = (type: string, data: Json) => out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message: { id: `msg_scripted_${round}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: INPUT_TOKENS, output_tokens: 1 } } });
  let index = 0;
  if (reply.thinking !== undefined) {
    ev("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
    for (const thinking of pieces(reply.thinking)) ev("content_block_delta", { index, delta: { type: "thinking_delta", thinking } });
    ev("content_block_delta", { index, delta: { type: "signature_delta", signature: SIGNATURE } });
    ev("content_block_stop", { index: index++ });
  }
  if (reply.text !== undefined) {
    ev("content_block_start", { index, content_block: { type: "text", text: "" } });
    for (const text of pieces(reply.text)) ev("content_block_delta", { index, delta: { type: "text_delta", text } });
    if (reply.quotes !== undefined) ev("content_block_delta", { index, delta: { type: "citations_delta", citation: { type: "char_location", cited_text: reply.quotes, document_index: 0, document_title: null, start_char_index: 0, end_char_index: reply.quotes.length } } });
    if (reply.source !== undefined) ev("content_block_delta", { index, delta: { type: "citations_delta", citation: { type: "web_search_result_location", ...reply.source, encrypted_index: SIGNATURE, cited_text: "21 degrees, sunny" } } });
    ev("content_block_stop", { index: index++ });
  }
  for (const [i, call] of (reply.calls ?? []).entries()) {
    ev("content_block_start", { index, content_block: { type: "tool_use", id: `toolu_scripted_${round}_${i}`, name: call.name, input: {} } });
    ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args) } });
    ev("content_block_stop", { index: index++ });
  }
  ev("message_delta", { delta: { stop_reason: reply.cutOff === true ? "max_tokens" : reply.calls === undefined ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: OUTPUT_TOKENS } });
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
  if (reply.thinking !== undefined) {
    const id = `rs_scripted_${round}`;
    const part = { type: "summary_text", text: reply.thinking };
    ev("response.output_item.added", { output_index: 0, item: { id, type: "reasoning", summary: [] } });
    ev("response.reasoning_summary_part.added", { output_index: 0, item_id: id, summary_index: 0, part: { type: "summary_text", text: "" } });
    for (const delta of pieces(reply.thinking)) ev("response.reasoning_summary_text.delta", { output_index: 0, item_id: id, summary_index: 0, delta });
    ev("response.reasoning_summary_text.done", { output_index: 0, item_id: id, summary_index: 0, text: reply.thinking });
    ev("response.reasoning_summary_part.done", { output_index: 0, item_id: id, summary_index: 0, part });
    const item = { id, type: "reasoning", summary: [part] };
    ev("response.output_item.done", { output_index: 0, item });
    output.push(item);
  }
  if (reply.source !== undefined) {
    // OpenAI cites only after a search of its own, and the SDK reports that search as a call.
    const id = `ws_scripted_${round}`;
    const output_index = output.length;
    const item = { id, type: "web_search_call", status: "completed", action: { type: "search", query: "weather Turin" } };
    ev("response.output_item.added", { output_index, item: { ...item, status: "in_progress" } });
    ev("response.output_item.done", { output_index, item });
    output.push(item);
  }
  if (reply.text !== undefined) {
    const id = `msg_scripted_${round}`;
    const output_index = output.length;
    ev("response.output_item.added", { output_index, item: { id, type: "message", status: "in_progress", role: "assistant", content: [] } });
    ev("response.content_part.added", { output_index, item_id: id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    for (const delta of pieces(reply.text)) ev("response.output_text.delta", { output_index, item_id: id, content_index: 0, delta });
    const annotations = reply.source === undefined ? [] : [{ type: "url_citation", ...reply.source, start_index: 0, end_index: reply.text.length }];
    for (const [annotation_index, annotation] of annotations.entries()) ev("response.output_text.annotation.added", { output_index, item_id: id, content_index: 0, annotation_index, annotation });
    const part = { type: "output_text", text: reply.text, annotations };
    ev("response.output_text.done", { output_index, item_id: id, content_index: 0, text: reply.text });
    ev("response.content_part.done", { output_index, item_id: id, content_index: 0, part });
    const item = { id, type: "message", status: "completed", role: "assistant", content: [part] };
    ev("response.output_item.done", { output_index, item });
    output.push(item);
  }
  if (reply.makes !== undefined) {
    const id = `ig_scripted_${round}`;
    const output_index = output.length;
    const item = { id, type: "image_generation_call", status: "completed", result: reply.makes.data, output_format: "png" };
    ev("response.output_item.added", { output_index, item: { id, type: "image_generation_call", status: "in_progress", result: null } });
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
  if (reply.cutOff === true) ev("response.incomplete", { response: { ...response("incomplete", output, usage), incomplete_details: { reason: "max_output_tokens" } } });
  else ev("response.completed", { response: response("completed", output, usage) });
  return out.join("");
}

function gemini(reply: Reply, round: number, model: string): string {
  const parts: Json[][] = [...pieces(reply.thinking ?? "").map((text) => [{ text, thought: true }]), ...pieces(reply.text ?? "").map((text) => [{ text }]), ...(reply.makes !== undefined ? [[{ inlineData: { mimeType: reply.makes.mediaType, data: reply.makes.data } }]] : []), ...(reply.calls ?? []).map((c, i) => [{ functionCall: { id: `call_scripted_${round}_${i}`, name: c.name, args: c.args } }])];
  return parts
    .map((p, i) => {
      const last = i === parts.length - 1;
      const usageMetadata = { promptTokenCount: INPUT_TOKENS, candidatesTokenCount: OUTPUT_TOKENS, totalTokenCount: INPUT_TOKENS + OUTPUT_TOKENS };
      return `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: p }, ...(last ? { finishReason: reply.cutOff === true ? "MAX_TOKENS" : "STOP" } : {}), ...(last && reply.source !== undefined ? { groundingMetadata: { groundingChunks: [{ web: { uri: reply.source.url, title: reply.source.title } }], groundingSupports: [{ segment: { startIndex: 0, endIndex: (reply.text ?? "").length, text: reply.text }, groundingChunkIndices: [0] }] } } : {}) }], modelVersion: model, responseId: `scripted_${round}`, ...(last ? { usageMetadata } : {}) })}\r\n\r\n`;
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

/** The question to the user, in the form each engine told the model. */
function askUser(told: readonly string[], question: string): { name: string; args: { [k: string]: unknown } } {
  if (told.includes("AskUserQuestion")) return { name: "AskUserQuestion", args: { questions: [{ question, header: "Unit", options: [{ label: "Celsius", description: "Degrees Celsius" }, { label: "Fahrenheit", description: "Degrees Fahrenheit" }], multiSelect: false }] } };
  if (told.includes("adk_request_input")) return { name: "adk_request_input", args: { message: question } };
  return { name: "ask_user", args: { question } };
}

/** The call that gives the work to the second agent, in the form each engine told the model. */
function giveToHelper(told: readonly string[], inBackground: boolean): { name: string; args: { [k: string]: unknown } } {
  if (told.includes("Agent")) return { name: "Agent", args: { subagent_type: "helper", description: "Weather", prompt: "Find the weather in Turin.", run_in_background: inBackground } };
  if (told.includes("transfer_to_agent")) return { name: "transfer_to_agent", args: { agent_name: "helper" } };
  return { name: "transfer_to_helper", args: {} };
}

/** `whenDone`: once the request holds these words, which only the finished work brings, the model gives its last reply. */
export async function serveModel(replies: readonly Reply[], helperReplies?: readonly [Reply, Reply], whenDone?: string): Promise<ScriptedModel> {
  let asked = 0;
  const answer = (req: IncomingMessage, res: ServerResponse, raw: string): void => {
    const path = req.url ?? "";
    const body = (raw === "" ? {} : JSON.parse(raw)) as Json;
    const send = (text: string) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (reply?.hangs !== true) return void res.end(text);
      // Up to the first piece of the text, then nothing more; the socket closes when the engine gives up.
      const events = text.split(/(?<=\n\n|\r\n\r\n)/);
      const first = pieces(reply.text ?? "")[0] ?? "";
      res.write(events.slice(0, events.findIndex((e) => e.includes(JSON.stringify(first))) + 1).join(""));
    };
    const last = whenDone !== undefined && raw.includes(whenDone) ? replies.length - 1 : rounds(path, body);
    // The next message of the user starts at its own reply.
    const from = replies.findIndex((r) => r.after !== undefined && raw.includes(r.after));
    const round = replies[0]?.cutOff === true ? Math.min(asked, replies.length - 1) : last === replies.length - 1 || from === -1 ? last : from + rounds(path, body);
    // Each API has its own place for the instructions.
    const instructions = JSON.stringify([body["system"], body["instructions"], body["systemInstruction"]]);
    const isHelper = helperReplies !== undefined && instructions.includes(HELPER_INSTRUCTIONS);
    // An engine may ask again after an answer that was cut off, and a real model gives each answer an id of its own.
    const idRound = isHelper ? 10 + (raw.includes("21 degrees") ? 1 : 0) : replies[0]?.cutOff === true ? 20 + asked++ : round;
    const scripted = isHelper ? helperReplies[raw.includes("21 degrees") ? 1 : 0] : replies[round];
    // The script says `weather`; an engine may have told the model a longer name for it (mcp__app__weather).
    const told = [...list(body["tools"]), ...list(body["tools"]).flatMap((t) => list(t["functionDeclarations"]))].flatMap((t) => (typeof t["name"] === "string" ? [t["name"]] : []));
    const nameOf = (name: string) => told.find((t) => t === name || t.endsWith(`__${name}`)) ?? name;
    const reply = scripted?.calls === undefined ? scripted : { ...scripted, calls: scripted.calls.map((c) => (c.name === "GIVE_TO_HELPER" ? giveToHelper(told, c.args["inBackground"] === true) : c.name === "ASK_USER" ? askUser(told, String(c.args["question"])) : { ...c, name: nameOf(c.name) })) };
    if (req.method !== "POST" || reply === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { type: "not_found_error", message: `the script has no reply for ${req.method} ${path}, round ${round}` } }));
    } else if (reply.refuse !== undefined) {
      const error = { type: "invalid_request_error", code: path.includes("enerateContent") ? 400 : "invalid_request", status: "INVALID_ARGUMENT", message: reply.refuse, param: null };
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error }));
    } else if (path.includes("/messages")) send(anthropic(reply, idRound, String(body["model"])));
    else if (path.includes("/responses")) send(openai(reply, idRound, String(body["model"])));
    else if (path.includes(":generateContent")) {
      // Without streaming, Gemini answers with one body: the pieces in one candidate.
      const chunks = gemini(reply, idRound, /models\/([^:]+):/.exec(path)?.[1] ?? "unknown").split("\r\n\r\n").filter((x) => x !== "").map((x) => JSON.parse(x.slice("data: ".length)) as { candidates: Array<{ content: { parts: Json[] } }> });
      const all = chunks.flatMap((x) => x.candidates[0]?.content.parts ?? []);
      const parts = all.reduce<Json[]>((out, part) => {
        const last = out.at(-1);
        if (typeof part["text"] === "string" && typeof last?.["text"] === "string" && last["thought"] === part["thought"]) last["text"] += part["text"];
        else out.push({ ...part });
        return out;
      }, []);
      const end = chunks.at(-1);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...end, candidates: [{ ...end?.candidates[0], content: { role: "model", parts } }] }));
    } else send(gemini(reply, idRound, /models\/([^:]+):/.exec(path)?.[1] ?? "unknown"));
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
