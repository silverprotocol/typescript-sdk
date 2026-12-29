/**
 * The README's list of what a client receives, and of what this package leaves out. Each row is run with a value of its
 * own in every named member of the AI SDK's parts: a row of the first table names exactly the places where these values
 * come out, a row of the second one values that come out nowhere. Both tables are written by this test
 * (`WRITE_README=1`) and compared with the README otherwise. The last case puts a value into every member of every part:
 * a place that no row names is found, and so is a member that is left out without a word.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent } from "@silverprotocol/core";
import { createVercelNormalizer } from "./index.js";

type Part = { [k: string]: unknown };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const OPEN: Part[] = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
const CLOSE: Part[] = [{ type: "finish-step", finishReason: "stop", usage, response: {} }, { type: "finish", finishReason: "stop", totalUsage: usage }];
const text = (at: { start?: Part; delta?: Part; end?: Part }): Part[] => [{ type: "text-start", id: "t", ...at.start }, { type: "text-delta", id: "t", text: "a", ...at.delta }, { type: "text-end", id: "t", ...at.end }];
const call = (more: Part = {}): Part => ({ type: "tool-call", toolCallId: "c", toolName: "n", input: {}, ...more });
const result = (output: unknown, more: Part = {}): Part[] => [call(more), { type: "tool-result", toolCallId: "c", toolName: "n", input: {}, output, ...more }];
const W = "PLANTED";
const PAGE = `https://web.example/${W}`;
const found = { action: { type: "search" }, sources: [{ type: "url", url: PAGE }] };
const page = { type: "source", sourceType: "url", id: "s", url: PAGE, title: W };
const doc = { type: "source", sourceType: "document", id: "s", title: W, filename: W, mediaType: W, providerMetadata: { openai: { fileId: W } } };
const cited = (source: Part) => ({ source, citedText: W, startIndex: 0, endIndex: 1 });

/** The places a value comes out at, as `event member`; a carried part as `ext.vercel.frame (its kind)`. */
function places(parts: readonly Part[], options = true, original = options): string[] {
  const n = createVercelNormalizer({ invokeId: "i", carryErrorText: options, carryToolList: options, carrySummary: options, carryCost: options, carryOriginal: original });
  const events = [...parts.flatMap((p) => n.push(p)), ...n.flush()];
  return [...new Set(events.flatMap((e) => {
    AgEvent.parse(e);
    return Object.entries(e).filter(([, v]) => JSON.stringify(v)?.includes(W)).map(([k]) => (e.type === "ext.vercel.frame" ? `${e.type} (${String(e["kind"])})` : `${e.type} ${k}`));
  }))].sort();
}

interface Row { what: string; parts: Part[]; at: string[]; onlyWith?: "carryErrorText" | "carryToolList" | "carrySummary" | "carryCost" | "carryOriginal" }
interface Left { what: string; parts: Part[] }
const ROWS: Row[] = [
  { what: "The model's thinking", parts: [{ type: "reasoning-start", id: "r" }, { type: "reasoning-delta", id: "r", text: W }, { type: "reasoning-end", id: "r" }], at: ["reasoning.delta delta"] },
  { what: "What the model gives a tool", parts: [call({ input: { a: W } })], at: ["tool.args.assembled input", "tool.args.delta delta"] },
  { what: "The arguments that a call ran with, as they were, also those that a person changed in an approval", parts: [{ type: "tool-result", toolCallId: "z", toolName: "n", input: { a: W }, output: "x" }], at: ["tool.done executedInput"] },
  { what: "The whole result of your own tool", parts: result({ a: W }), at: ["tool.done content", "tool.done structuredContent"] },
  { what: "The whole result of an MCP tool, its `_meta` included", parts: result({ content: [{ type: "text", text: W }], structuredContent: { a: W }, _meta: { ui: {}, b: W } }, { toolMetadata: { clientName: "m" } }), at: ["tool.done _meta", "tool.done content", "tool.done structuredContent", "tool.done uiData"] },
  { what: "What a tool that the provider runs found, such as a web search or a loaded page", parts: result({ action: { type: "search", query: W } }, { providerExecuted: true }), at: ["tool.done content", "tool.done structuredContent"] },
  { what: "What a file search that the provider runs found, with the text of the documents (OpenAI, Google)", parts: result({ queries: [W], results: [{ filename: W, text: W }] }, { providerExecuted: true }), at: ["tool.done content", "tool.done structuredContent"] },
  { what: "What a tool's failure says", parts: [call(), { type: "tool-error", toolCallId: "c", toolName: "n", error: new Error(W) }], at: ["tool.done content", "tool.done errorText"], onlyWith: "carryErrorText" },
  { what: "What names or quotes a document the model was given: title, file name, media type, provider metadata", parts: [doc, ...text({ start: { providerMetadata: { openai: { annotations: [{ filename: W }] } } }, delta: { text: "", providerMetadata: { openai: { annotations: [{ filename: W }] } } }, end: { providerMetadata: { openai: { annotations: [{ filename: W }] } }, citations: [cited(doc)] } })], at: ["ext.vercel.citations citations", "source providerMetadata", "source source", "text.delta providerMetadata", "text.end providerMetadata", "text.start providerMetadata"] },
  { what: "The address and title of a link or a web page", parts: [...result(found, { providerExecuted: true }), page, ...text({ end: { citations: [cited(page)] } })], at: ["source source", "text.end citations", "tool.done content", "tool.done structuredContent"] },
  { what: "A file the model made", parts: [{ type: "file", file: { base64: W, mediaType: "image/png" } }, { type: "reasoning-file", file: { base64: W, mediaType: "image/png" } }], at: ["content.block block", "ext.vercel.frame (reasoning-file)"] },
  { what: "The summary of a long conversation (Anthropic); OpenAI's is sealed", parts: text({ start: { providerMetadata: { anthropic: { type: "compaction" } } }, delta: { text: W } }), at: ["content.block block"], onlyWith: "carrySummary" },
  { what: "Google's search display, which can hold what was searched for", parts: [{ type: "text-start", id: "t" }, { type: "finish-step", finishReason: "stop", usage, response: {}, providerMetadata: { google: { groundingMetadata: { searchEntryPoint: { renderedContent: W } } } } }], at: ["display.required html"] },
  { what: "What Google searched for, and which piece of the answer rests on which page", parts: [{ type: "text-start", id: "t" }, { type: "finish-step", finishReason: "stop", usage, response: {}, providerMetadata: { google: { groundingMetadata: { webSearchQueries: [W], groundingSupports: [{ segment: { text: W } }] } } } }], at: ["message.metadata metadata"] },
  { what: "The provider's metadata on a text: ids, phase, signatures", parts: text({ start: { providerMetadata: { openai: { phase: W } } }, delta: { text: "", providerMetadata: { p: { thoughtSignature: W } } }, end: { providerMetadata: { p: { itemId: W } } } }), at: ["text.delta providerMetadata", "text.end providerMetadata", "text.start providerMetadata"] },
  { what: "A member of such metadata that is named as a cost", parts: [...text({ start: { providerMetadata: { p: { cost: W } } }, delta: { text: "", providerMetadata: { p: { costDetails: { a: W } } } }, end: { providerMetadata: { p: { costInUsdTicks: W } } } }), { ...page, url: "https://a.b", title: "x", providerMetadata: { p: { total_cost: W } } }, { type: "file", file: { base64: "aa", mediaType: "image/png" }, providerMetadata: { p: { marketCost: W } } }, { type: "custom", kind: "anthropic.message_start", providerMetadata: { anthropic: { cost: W } } }], at: ["content.block block", "ext.vercel.frame (custom)", "source providerMetadata", "text.delta providerMetadata", "text.end providerMetadata", "text.start providerMetadata"], onlyWith: "carryCost" },
  { what: "Signed thinking and signed tool calls", parts: [{ type: "reasoning-start", id: "r" }, { type: "reasoning-end", id: "r", providerMetadata: { anthropic: { signature: W } } }, ...result("x", { providerMetadata: { google: { thoughtSignature: W } } })], at: ["reasoning.opaque value", "tool.args.assembled signature", "tool.done providerMetadata"] },
  { what: "The provider's `itemId` of a thinking and of a tool call, and a call's `namespace` and `caller`", parts: [{ type: "reasoning-start", id: "r" }, { type: "reasoning-end", id: "r", providerMetadata: { openai: { itemId: W } } }, ...result("x", { providerMetadata: { openai: { itemId: W, namespace: W, caller: { type: "program", callerId: W } } } })], at: ["reasoning.end providerMetadata", "tool.args.assembled providerMetadata"] },
  { what: "The text of an error, as your app, the SDK or the provider wrote it", parts: [call({ invalid: true, error: new Error(W) }), { type: "error", error: new Error(W) }, { type: "finish", finishReason: "error" }], at: ["error message", "ext.vercel.invalid-tool-call error", "turn.error message"], onlyWith: "carryErrorText" },
  { what: "The code of an error, such as `rate_limit_exceeded`", parts: [{ type: "error", error: Object.assign(new Error("x"), { code: W }) }, { type: "finish", finishReason: "error" }], at: ["error code", "turn.error code"] },
  { what: "Your reason for stopping a run", parts: [{ type: "abort", reason: W }], at: ["turn.abort reason"] },
  { what: "The SDK's warnings about a request", parts: [{ type: "start-step", warnings: [{ type: "other", message: W }] }], at: ["ext.vercel.warnings warnings"] },
  { what: "The model's name, the provider's id of the reply, and why it refused", parts: [{ type: "finish-step", finishReason: "stop", rawFinishReason: W, usage, response: { id: W, modelId: W }, providerMetadata: { anthropic: { stopDetails: { explanation: W } } } }], at: ["message.metadata metadata"] },
  { what: "What a waiting approval says about itself", parts: [call(), { type: "tool-approval-request", approvalId: "a", toolCall: call(), reason: W }], at: ["hitl.ask reason", "turn.done outcome"] },
  { what: "What your `toolApproval` policy decided, with the tool's input", parts: [call(), { type: "tool-approval-request", approvalId: "a", toolCall: call({ input: { a: W } }), isAutomatic: true }, { type: "tool-approval-response", approvalId: "a", toolCall: call(), approved: false, reason: W }, { type: "tool-output-denied", toolCallId: "c", toolName: "n" }], at: ["ext.vercel.frame (tool-approval-request)", "ext.vercel.frame (tool-approval-response)", "tool.done content"] },
  { what: "A message that your app adds during the run", parts: [{ type: "steering-message", id: "m", message: { role: "user", content: W }, stepNumber: 1 }], at: ["ext.vercel.frame (steering-message)"] },
  { what: "The provider's own answer, if you set `includeRawChunks`", parts: [{ type: "raw", rawValue: { a: W } }], at: ["ext.vercel.frame (raw)"] },
  { what: "Every tool that a connected server offers, with its description (Anthropic)", parts: [{ type: "custom", kind: "anthropic.mcp_tool_listing", providerMetadata: { anthropic: { type: "mcp_tool_listing", tools: [W] } } }], at: ["ext.vercel.frame (custom)"], onlyWith: "carryToolList" },
  { what: "What a provider that this version doesn't know may need back, by the names in the table below", parts: [{ type: "custom", kind: "p.x", providerMetadata: { p: { signature: W } } }], at: ["ext.vercel.frame (custom)"] },
  { what: "What else the provider's metadata says of a thinking, a call, a result or a piece of text", parts: [{ type: "reasoning-start", id: "r", providerMetadata: { p: { a: W } } }, { type: "reasoning-delta", id: "r", text: "a", providerMetadata: { p: { a: W } } }, { type: "reasoning-end", id: "r", providerMetadata: { p: { a: W } } }, ...text({ delta: { providerMetadata: { p: { a: W } } } }), ...result("x", { providerMetadata: { p: { a: W } } })], at: ["reasoning.delta providerMetadata", "reasoning.end providerMetadata", "reasoning.start providerMetadata", "text.delta providerMetadata", "tool.args.assembled providerMetadata", "tool.done providerMetadata"], onlyWith: "carryOriginal" },
  { what: "A part that this version doesn't know", parts: [{ type: "new-kind", a: W }, [W] as unknown as Part], at: ["ext.vercel.unparsed native"], onlyWith: "carryOriginal" },
  { what: "A member that the SDK or a provider added, in its place, such as a text's metadata", parts: text({ start: { providerMetadata: { openai: { a: W } } } }), at: ["text.start providerMetadata"], onlyWith: "carryOriginal" },
];
/** What a reader of an answer expects anyway. */
const EXPECTED = ["text.delta delta", "tool.start name", "tool.start title", "tool.start serverName", "turn.done finishReasonRaw", "ext.vercel.stopped-by stoppedBy"];


const step = (more: Part): Part => ({ type: "finish-step", finishReason: "stop", usage, response: {}, ...more });
const LEFT: Left[] = [
  { what: "The request to the provider: its body, messages, headers", parts: [{ type: "start-step", request: { body: { a: W }, messages: [W], headers: { a: W } }, warnings: [] }] },
  { what: "The provider's answer beside its id and model: headers, body, time, and the messages built from it", parts: [step({ response: { headers: { a: W }, body: { a: W }, timestamp: W, messages: [W] } })] },
  { what: "Speed figures of a step, and the provider's own form of the token counts", parts: [step({ performance: { a: W }, usage: { ...usage, raw: { a: W } } })] },
  { what: "The provider's metadata of a step, but for Anthropic's reason to refuse and what Google says of its search: word probabilities, service tier", parts: [step({ providerMetadata: { openai: { logprobs: [W], serviceTier: W } } })] },
  { what: "The text of the documents and pages that Google found, but for their titles and addresses", parts: [step({ providerMetadata: { google: { groundingMetadata: { groundingChunks: [{ retrievedContext: { text: W } }] } } } })] },
  { what: "What the SDK's MCP client says of a tool, but for the server's name, the title and the address of its view: its hints, for example", parts: result("x", { toolMetadata: { clientName: "m", toolName: W, annotations: { title: W }, app: { mimeType: W } } }) },
  { what: "The signature of a request for approval", parts: [call(), { type: "tool-approval-request", approvalId: "a", toolCall: call(), signature: W }] },
  { what: "What an error holds beside its text and code: address, request, headers, answer, cause", parts: [{ type: "error", error: Object.assign(new Error("x"), { url: W, requestBodyValues: { a: W }, responseHeaders: { a: W }, responseBody: W, data: { a: W }, cause: new Error(W) }) }] },
  { what: "Which tools go on in the background after a step", parts: [step({ runningToolResults: [{ toolCallId: W }], lateToolCallIds: [W] })] },
];

const BEGIN = "<!-- what goes out: begin (written by src/what-goes-out.test.ts, not by hand) -->";
const END = "<!-- what goes out: end -->";
const cell = (at: string): string => at.replace(/^(\S+) \((.+)\)$/, "`$1` of the kind `$2`").replace(/^([^`\s]+) (\S+)$/, "`$2` of `$1`");
const other = "`ext.vercel.frame` of any other kind";
const table = (): string => [
  "| What a client receives | Where |",
  "| --- | --- |",
  ...ROWS.map(({ what, at, onlyWith }) => `| ${what}${onlyWith === undefined ? "" : `. **Only with \`${onlyWith}: true\`;** without it, ${{ carryToolList: "the sign that there is a list", carrySummary: "the sign that there is one", carryErrorText: "a fixed text", carryCost: "it is left out", carryOriginal: "its name" }[onlyWith]}`} | ${[...new Set(at.map((a) => (a === "ext.vercel.frame (new-kind)" ? other : cell(a))))].join("; ")} |`),
  "",
  "**Left out,** unless `includeRawChunks` brings it back inside the provider's own answer:",
  "",
  ...LEFT.map(({ what }) => `- ${what}.`),
].join("\n");

describe("the README's list of what goes out", () => {
  it.each(ROWS)("$what", ({ parts, at, onlyWith }) => {
    const all = [...OPEN, ...parts, ...CLOSE];
    expect(places(all, true, onlyWith === "carryOriginal")).toEqual(at);
    expect(places(all, false)).toEqual(onlyWith !== undefined ? [] : at);
  });

  it.each(LEFT)("left out: $what", ({ parts }) => {
    expect(JSON.stringify(parts.map((p) => (p["error"] instanceof Error ? { ...p["error"] } : p)))).toContain(W);
    expect(places([...OPEN, ...parts, ...CLOSE])).toEqual([]);
  });

  it("is in the README as this test knows it", () => {
    const path = new URL("../README.md", import.meta.url);
    const readme = readFileSync(path, "utf8");
    const [before, rest] = readme.split(BEGIN);
    const [, after] = (rest ?? "").split(END);
    if (after === undefined) throw new Error("the README has lost the marks around the list");
    const now = `${before}${BEGIN}\n${table()}\n${END}${after}`;
    if (process.env["WRITE_README"] === "1") writeFileSync(path, now);
    expect(readFileSync(path, "utf8")).toBe(now);
  });

  it("names every place: a value in every member of every part of the AI SDK comes out nowhere else", () => {
    // The members that ai 7.1.7 declares for each part, each with a value of its own kind; ids and switches stay readable.
    const meta = { p: { a: W }, openai: { annotations: [{ filename: W }], itemId: W }, anthropic: { signature: W, citations: [{ cited_text: W }], stopDetails: { explanation: W } }, google: { thoughtSignature: W, groundingMetadata: { searchEntryPoint: { renderedContent: W }, groundingChunks: [{ web: { uri: PAGE, title: W } }] } } };
    const tool = { toolCallId: "c", toolName: W, input: { a: W }, title: W, providerMetadata: meta, toolMetadata: { clientName: W } };
    const request = { type: "tool-approval-request", approvalId: "a", toolCall: { type: "tool-call", ...tool }, reason: W, signature: W };
    const parts: Part[] = [
      { type: "start" },
      { type: "start-step", request: { url: W, messages: [{ role: "user", content: W }], body: { a: W }, headers: { a: W } }, warnings: [{ type: "other", message: W }] },
      ...["reasoning", "text"].flatMap((k) => [{ type: `${k}-start`, id: k, providerMetadata: meta }, { type: `${k}-delta`, id: k, text: W, providerMetadata: meta }, { type: `${k}-end`, id: k, providerMetadata: meta, ...(k === "text" ? { citations: [cited(doc), cited(page)] } : {}) }]),
      { type: "tool-input-start", id: "c", toolName: W, title: W, providerMetadata: meta, toolMetadata: { a: W } },
      { type: "tool-input-delta", id: "c", delta: `{"a":"${W}"}`, providerMetadata: meta },
      { type: "tool-input-end", id: "c", providerMetadata: meta },
      { type: "tool-call", ...tool },
      request,
      { ...request, approvalId: "b", isAutomatic: true },
      { type: "tool-approval-response", approvalId: "b", toolCall: { type: "tool-call", ...tool }, approved: false, reason: W },
      { type: "tool-result", ...tool, output: { content: [{ type: "text", text: W }], structuredContent: { a: W }, _meta: { ui: { a: W } } } },
      { type: "tool-result", ...tool, toolCallId: "z", output: "x" },
      { type: "tool-call", ...tool, toolCallId: "e", invalid: true, error: new Error(W) },
      { type: "tool-error", ...tool, toolCallId: "e", error: new Error(W) },
      { type: "tool-call", ...tool, toolCallId: "d" },
      { type: "tool-approval-response", approvalId: "x", toolCall: { type: "tool-call", ...tool, toolCallId: "d" }, approved: false, reason: W },
      { type: "tool-output-denied", toolCallId: "d", toolName: W },
      doc,
      page,
      { type: "file", file: { base64: W, mediaType: W }, providerMetadata: meta },
      { type: "reasoning-file", file: { base64: W, mediaType: W }, providerMetadata: meta },
      { type: "custom", kind: `p.${W}`, providerMetadata: meta },
      { type: "steering-message", id: W, message: { role: "user", content: W }, stepNumber: 1 },
      { type: "ping" },
      { type: "raw", rawValue: { a: W } },
      { type: "finish-step", finishReason: "stop", rawFinishReason: W, usage: { ...usage, raw: { a: W } }, performance: { a: W }, response: { id: W, modelId: W, timestamp: new Date(0), headers: { a: W }, body: { a: W }, messages: [{ role: "assistant", content: W }] }, providerMetadata: meta },
    ];
    const ends: Part[][] = [
      [{ type: "finish", finishReason: "other", rawFinishReason: W, stoppedBy: W, totalUsage: { ...usage, raw: { a: W } } }],
      [{ type: "error", error: Object.assign(new Error(W), { code: W, url: W, responseBody: W, responseHeaders: { a: W }, requestBodyValues: { a: W }, data: { a: W }, cause: new Error(W) }) }, { type: "finish", finishReason: "error" }],
      [{ type: "abort", reason: W }],
      [{ type: "new-kind", a: W }, [W] as unknown as Part],
      [{ type: "tool-call", ...tool, toolCallId: "w" }, { ...request, approvalId: "w", toolCall: { type: "tool-call", ...tool, toolCallId: "w" } }, { type: "finish", finishReason: "tool-calls" }],
    ];
    const named = new Set([...ROWS.flatMap((r) => r.at), ...EXPECTED]);
    const seen = new Set(ends.flatMap((end) => places([...parts, ...end])));
    expect([...seen].filter((p) => !named.has(p))).toEqual([]);
    // And the list names no place that this run doesn't reach.
    expect([...named].filter((p) => !seen.has(p))).toEqual([]);
  });
});
