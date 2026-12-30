/**
 * What this package knows of the content that the AI SDK and its providers write. A member that is not here goes out by its
 * name only (core's memberFilter). `"plain"`: a text, a number, a boolean or a list of them; an object there is not taken.
 * `true`: whole, for what the app, the model or a tool wrote.
 */
import type { JsonValue, KnownMembers } from "@silverprotocol/core";

type Members = { readonly [name: string]: KnownMembers };

/** Members that are each a plain value. */
const plain = (...names: readonly string[]): Members => Object.fromEntries(names.map((name) => [name, "plain" as const]));
/** Who made a call, if not the model itself: goes back with the call. */
const CALLER: Members = plain("type", "callerId", "toolId");
const OPENAI: Members = {
  // on a citation of a file or a page
  annotations: [plain("type", "file_id", "filename", "index", "container_id", "start_index", "end_index", "url", "title")],
  // on a call
  namespace: "plain", caller: CALLER,
  itemId: "plain", phase: "plain", type: "plain", fileId: "plain", containerId: "plain", index: "plain", encryptedContent: "plain",
};
const GOOGLE: Members = { thoughtSignature: "plain", thought: "plain", signature: "plain", interactionId: "plain", processingId: "plain", processingCallId: "plain", serverToolCallId: "plain", serverToolType: "plain", promptFeedback: { blockReason: "plain" } };
const ANTHROPIC: Members = {
  // on a text, a summary, a fallback, a file that the model made
  citations: [plain("type", "cited_text", "url", "title", "source", "file_id", "encrypted_index", "document_index", "document_title", "search_result_index", "start_char_index", "end_char_index", "start_page_number", "end_page_number", "start_block_index", "end_block_index")],
  // on a call
  caller: CALLER, serverName: "plain",
  type: "plain", signature: "plain", from: plain("model"), to: plain("model"), fileId: "plain", requestId: "plain",
  // on a source: a search, a page, a document. Some as the API names them.
  pageAge: "plain", citedText: "plain", encryptedIndex: "plain", startPageNumber: "plain", endPageNumber: "plain", startCharIndex: "plain", endCharIndex: "plain",
  cited_text: "plain", encrypted_index: "plain", url: "plain", title: "plain", source: "plain", file_id: "plain", document_index: "plain", document_title: "plain", search_result_index: "plain",
  start_char_index: "plain", end_char_index: "plain", start_page_number: "plain", end_page_number: "plain", start_block_index: "plain", end_block_index: "plain",
  // at the start of a reply
  id: "plain", model: "plain",
  usage: {
    input_tokens: "plain", output_tokens: "plain", cache_creation_input_tokens: "plain", cache_read_input_tokens: "plain", service_tier: "plain", inference_geo: "plain", speed: "plain", output_tokens_details: { thinking_tokens: "plain" },
    iterations: [{ type: "plain", model: "plain", input_tokens: "plain", output_tokens: "plain", cache_creation_input_tokens: "plain", cache_read_input_tokens: "plain", cache_creation: { ephemeral_5m_input_tokens: "plain", ephemeral_1h_input_tokens: "plain" } }],
    cache_creation: { ephemeral_5m_input_tokens: "plain", ephemeral_1h_input_tokens: "plain" }, server_tool_use: { web_search_requests: "plain", web_fetch_requests: "plain" },
  },
};

/** A provider's `providerMetadata`, by the name that it has there. */
export const PROVIDERS: Members = {
  openai: OPENAI,
  azure: OPENAI,
  anthropic: ANTHROPIC,
  google: GOOGLE,
  googleVertex: GOOGLE,
  vertex: GOOGLE,
  xai: { itemId: "plain" },
  cohere: { start: "plain", end: "plain", text: "plain", sources: [{ type: "plain", id: "plain", document: true, tool_output: true }], citationType: "plain" },
  perplexity: { thoughtSignature: "plain", resultId: "plain", snippet: "plain", date: "plain", lastUpdated: "plain", source: "plain" },
  openrouter: { content: "plain", startIndex: "plain", endIndex: "plain", reasoning_details: [plain("type", "id", "format", "index", "summary", "data", "text", "signature")], annotations: [{ type: "plain", file: { hash: "plain", name: "plain", content: true } }] },
};
/** What a provider's package reads back for a later request, by the names that the providers above give it (the README's
 *  table). It goes out whole under any provider's name, and of a provider that is not in {@link PROVIDERS} nothing else does. */
export const GOES_BACK: Members = {
  ...plain("itemId", "phase", "reasoningEncryptedContent", "encryptedContent", "namespace", "thoughtSignature", "signature", "interactionId", "processingId", "processingCallId", "serverToolCallId", "serverToolType", "redactedData", "redactedContent", "serverName"),
  caller: true, citations: true, from: true, to: true, reasoning_details: true,
};
export const isKnownProvider = (name: string): boolean => Object.hasOwn(PROVIDERS, name);
const OF_A_PROVIDER = new Map(Object.entries(PROVIDERS).map(([name, members]) => [name, { ...(members as Members), ...GOES_BACK }]));
/** What is known of a provider's metadata. Of one that isn't known, only what a later request gives back. */
export const knownOf = (name: string): Members => OF_A_PROVIDER.get(name) ?? GOES_BACK;

/** The kinds of `custom` parts of these providers. `openai.compaction` has a block of its own before it gets here. */
export const CUSTOM_KINDS: ReadonlySet<string> = new Set([
  "anthropic.message_start", "anthropic.fallback", "anthropic.container_upload", "anthropic.mcp_tool_listing", "openai.compaction", "azure.compaction", "google.processing_call", "google.processing_result",
]);

const CALL: Members = { type: "plain", toolCallId: "plain", toolName: "plain", input: true, title: "plain", dynamic: "plain", invalid: "plain", error: true, providerExecuted: "plain", providerMetadata: true, toolMetadata: true };
/** The parts that go out as frames, by their type. `providerMetadata` is read on its own. */
export const FRAMES: { readonly [type: string]: Members } = {
  custom: { type: "plain", kind: "plain", providerMetadata: true },
  file: { type: "plain", file: true, providerMetadata: true },
  "reasoning-file": { type: "plain", file: true, providerMetadata: true },
  raw: { type: "plain", rawValue: true },
  "steering-message": { type: "plain", id: "plain", message: true, stepNumber: "plain" },
  "tool-approval-request": { type: "plain", approvalId: "plain", toolCall: CALL, toolCallId: "plain", reason: "plain", isAutomatic: "plain", providerExecuted: "plain", inputSchemaInput: true },
  "tool-approval-response": { type: "plain", approvalId: "plain", toolCall: CALL, toolCallId: "plain", approved: "plain", reason: "plain", providerExecuted: "plain" },
};

/** Every part of the AI SDK that this package reads. One of them that comes to the end of the switch has a value nobody can use. */
export const KNOWN_PARTS: ReadonlySet<string> = new Set([
  "start", "start-step", "reset-step", "finish-step", "finish", "abort", "error", "ping", "raw", "source", "custom", "file", "reasoning-file",
  "text-start", "text-delta", "text-end", "reasoning-start", "reasoning-delta", "reasoning-end",
  "tool-input-start", "tool-input-delta", "tool-input-end", "tool-call", "tool-result", "tool-error", "tool-output-denied",
]);

export const WARNINGS: KnownMembers = [{ type: "plain", feature: "plain", details: "plain", setting: "plain", message: "plain" }];
/** Citations that no block has a place for. `providerMetadata` is read on its own. */
export const CITATIONS: KnownMembers = [{ source: { ...plain("type", "sourceType", "id", "url", "title", "filename", "mediaType"), providerMetadata: true }, ...plain("startIndex", "endIndex", "citedText") }];
/** Why the loop of steps ended. */
export const INPUT_ENCODING: Members = { inputEncoding: "plain" };
export const STOPPED_BY: Members = { stoppedBy: "plain" };
export const STOP_DETAILS: Members = { type: "plain", category: "plain", explanation: "plain", recommendedModel: "plain" };
export const GROUNDING: Members = {
  webSearchQueries: "plain", imageSearchQueries: "plain", retrievalQueries: "plain",
  groundingSupports: [{ segment: { startIndex: "plain", endIndex: "plain", partIndex: "plain", text: "plain" }, groundingChunkIndices: "plain", confidenceScores: "plain" }],
};

/** The names that providers of the AI SDK give a cost: `cost`, `costInUsdTicks`, `totalCost`, `upstream_inference_cost`. */
const NAMES_A_COST = /(^|_)cost(?![a-z])|[a-z0-9]Cost(?![a-z])/;
export const namesACost = (name: string): boolean => NAMES_A_COST.test(name);

/** A value without the members that are named as a cost, at any depth: for an original, since a cost has an option of its own. */
export function withoutCost(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutCost);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => (namesACost(k) ? [] : [[k, withoutCost(x)]])));
}
