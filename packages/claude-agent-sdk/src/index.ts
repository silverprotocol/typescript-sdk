/**
 * `@silverprotocol/claude-agent-sdk` — the LIVE-path normalizer (stateful facet).
 *
 * Translates the public Claude Agent SDK `SDKMessage` union (the frames a host's
 * run seam yields from `query()`) into
 * AgJSON events (`AgEvent[]`, spec §4) by driving a shared {@link StreamAssembler}
 * via primitive calls. Claude's assistant turn is a COMPLETE-message structure —
 * `message.content[]` is the whole turn's content, not a stream of deltas — so the
 * per-block fan-out is a TS function (clearer than pure JSONata).
 *
 * One API message id can nevertheless span SEVERAL `assistant` frames (thinking
 * block, then tool_use block), so the message lifecycle is keyed on `message.id`
 * and its seal is deferred across contiguous same-id frames: one
 * `message.start`/`message.end` pair per id, never a re-open of a sealed id
 * (INV-MSG — see `PendingMessage` in `createClaudeNormalizer`).
 *
 * With `includePartialMessages: true` (workspace#7) the seam ALSO interleaves
 * `stream_event` frames — the raw Anthropic streaming vocabulary — before each
 * complete assistant frame. Partials map to the SAME lifecycles under the SAME
 * ids (token-granular `text.delta`/`reasoning.delta`/`tool.args.delta`), and
 * the complete frame that follows joins the streamed lifecycle content-
 * suppressed, so nothing is emitted twice; a consumer without partials sees
 * byte-identical output to before (see `driveStreamEvent`).
 *
 * The engine owns sequencing and turn assembly: it synthesizes a `turn.start` at
 * the head of each unseen TOP-LEVEL turn (`openMessage` → `#ensureTurn`), backfills
 * `turnId` onto content/tool events from the owning message, and allocates a
 * turn-scoped monotonic `seq`. A NESTED (`parent_tool_use_id`) assistant message is
 * seeded by `subagentStart`, so the engine does NOT synthesize a `turn.start` for it.
 *
 * `push(native)` structurally guards `native` → `SDKMessage`; on a guard failure it
 * routes the raw payload through the lossless `ext.anthropic.unparsed` channel and
 * returns — graceful, never throws (SPEC §8.0). Stable ids derive from the SDK ids
 * (`message.id`, block `id`, `tool_use_id`).
 */
import { withoutAddedText } from "./added-text.js";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  AgBlock,
  AgCitation,
  type AgFinishReason,
  AgMeta,
  AgProviderMeta,
  type AgSafety,
  type AgSource,
  type AgTrigger,
  type AgUsage,
  type AgEvent,
  JsonValue,
  type Normalizer,
  StreamAssembler,
  toJsonValueSafe,
  withAtomicPush,
  type ToolOutcome,
  AGJSON_VERSION,
  checkCarryErrorText,
  UnsupportedOptionError,
  checkTargetRevision,
  publicErrorCode,
  publicErrorText,
  NORMALIZER_ERROR_MESSAGE,
  publicNative,
  readLimit,
} from "@silverprotocol/core";
import { withoutHookCommand } from "./hook-command.js";
import { createFailureWords } from "./failure-words.js";

// ─── types DERIVED from SDKMessage (version-correct) ──────────────────────────
// The platform's `@anthropic-ai/sdk` (the bundled copy the Claude Agent SDK pins)
// differs from any root-level copy, so we never import its subpaths directly —
// every shape is projected out of the `SDKMessage` union so it always tracks the
// SDK the run-seam actually yields.
type SDKAssistant = Extract<SDKMessage, { type: "assistant" }>;
type SDKUser = Extract<SDKMessage, { type: "user" }>;
type BetaMessageT = SDKAssistant["message"];
type BetaContentBlock = BetaMessageT["content"][number];
type BetaStopReason = NonNullable<BetaMessageT["stop_reason"]>;
type UserContent = SDKUser["message"]["content"];
type ContentBlockParam = Extract<UserContent, readonly unknown[]>[number];
type ToolResultBlock = Extract<ContentBlockParam, { type: "tool_result" }>;
type ToolResultContent = ToolResultBlock["content"];
type ImageBlockSource = Extract<ContentBlockParam, { type: "image" }>["source"];

// ─── Additional types derived from SDKMessage (version-correct) ──────────────
type SDKResultMsg = Extract<SDKMessage, { type: "result" }>;
type SDKResultSuccessMsg = Extract<SDKResultMsg, { subtype: "success" }>;
// For modelUsage per-model breakdown
type SDKModelUsage = SDKResultSuccessMsg["modelUsage"][string];
// For assistant error signal (rate_limit, billing_error, etc.)
type SDKAssistantError = SDKAssistant["error"];
// For text block citations
type BetaTextBlockT = Extract<BetaContentBlock, { type: "text" }>;
type BetaTextCitationT = NonNullable<BetaTextBlockT["citations"]>[number];

// ─── stream_event (partial-assistant) arm — workspace#7 ──────────────────────
// With `includePartialMessages: true` the run-seam interleaves
// `{type:"stream_event", event: BetaRawMessageStreamEvent}` frames (the raw
// Anthropic streaming vocabulary) before each complete assistant frame. Same
// no-subpath-import rule as above: every shape is projected out of the union.
type SDKPartial = Extract<SDKMessage, { type: "stream_event" }>;
type StreamEvent = SDKPartial["event"];
type StreamContentBlock = Extract<StreamEvent, { type: "content_block_start" }>["content_block"];

// ─── stop_reason → AgFinishReason (spec §4) ───────────────────────────────────
// Anthropic BetaStopReason superset → the neutral finish-reason superset.
function mapStopReason(stop: BetaStopReason | string | null): AgFinishReason {
  switch (stop) {
    case "end_turn":
      return "stop";
    case "stop_sequence":
      return "stop";
    case "max_tokens":
      return "token_limit";
    case "model_context_window_exceeded":
      return "context_window_exceeded";
    case "tool_use":
      return "tool_call";
    case "pause_turn":
      return "pause_turn";
    case "refusal":
      return "refusal";
    case "compaction":
      // Anthropic server-loop compaction checkpoint — a resumable pause, no asks.
      return "pause_turn";
    case null:
      return "stop";
    default:
      return "unknown";
  }
}

// draft.4 (§8.0 graceful degradation / §10 item 23): when `mapStopReason` had to
// FALL BACK (a stop_reason this facet has no mapping for, e.g. one a newer
// Messages API ships), `turn.done.finishReasonRaw` carries the native value
// verbatim beside finishReason "unknown", so nothing about why the turn ended
// is lost. Set ONLY on the fallback: a mapped reason, and `null` (a real
// "stop"), carry no raw companion, so ordinary turns stay byte-identical.
function stopReasonRaw(stop: BetaStopReason | string | null): string | undefined {
  return typeof stop === "string" && mapStopReason(stop) === "unknown" ? stop : undefined;
}

// ─── derive stable ids ────────────────────────────────────────────────────────
// Turn ids are minted per TURN inside `createClaudeNormalizer()` (see
// `topTurnId` / `nestedTurnId`), never per session: through 0.6.4 the facet
// keyed every top-level turn on `turn_${session_id}`, so in a multi-turn
// invoke the second turn's message.start and content landed on T AFTER
// turn.done(T) (the assembler's seen-turn set suppressed a second
// turn.start), breaking INV-TURN (SPEC:743), and reduce() merged every turn
// of a session into one AgTurnRecord (2026-09-23).

// ─── image source mapping (Anthropic → AgSource, spec §2) ─────────────────────
function imageSource(source: ImageBlockSource): AgSource {
  if (source.type === "base64") {
    return { type: "base64", mediaType: source.media_type, data: source.data };
  }
  if (source.type === "file") {
    // A Files API reference ({type:"file", file_id}) maps onto AgSource's file
    // arm. It names no media type, so none is set (mediaType is optional).
    return { type: "file", fileId: source.file_id };
  }
  return { type: "url", url: source.url };
}

// ─── usage mapping helpers ────────────────────────────────────────────────────

/**
 * Reads `usage.output_tokens_details.thinking_tokens` off an Anthropic usage
 * object — the thinking-token telemetry that has ridden `message_delta` and
 * result usage on the wire for a while (a constant 0 until the 0.3.257 fix made
 * it real; corpus/partials-sonnet5 carries the 0). Newer `@anthropic-ai/sdk`
 * versions declare `output_tokens_details`, but the facet's peer range reaches
 * older ones and a frame may omit it, so it is read through a runtime guard at
 * the JsonValue boundary — the user branch's `structuredContent` precedent —
 * never a cast that widens the peer type.
 *
 * SUBSET semantics — the SDK's own doc for the per-model twin
 * (`ModelUsage.thinkingTokens`: "Thinking tokens, already counted inside
 * outputTokens"): the value lands on `AgUsage.reasoningTokens` as a BREAKDOWN
 * of `outputTokens`, not an additional bucket. Consumers must never sum
 * `reasoningTokens + outputTokens`. Spec §4 (draft.3) makes this the rule for
 * every facet: the openai facet copies `output_tokens_details.reasoning_tokens`
 * (already inclusive upstream), and the adk facet FOLDS Gemini's sibling
 * `thoughtsTokenCount` into `outputTokens` (0.6.0; through 0.5.4 it carried
 * Gemini's exclusive `candidatesTokenCount` verbatim — this JSDoc's own 0.5.4
 * claim that adk already followed the subset convention was wrong).
 *
 * Absent ⇒ `undefined`, and every caller spreads the field conditionally, so a
 * frame without `output_tokens_details` normalizes byte-identically to before.
 */
function readThinkingTokens(usage: unknown): number | undefined {
  if (!isJsonObject(usage)) return undefined;
  const details = usage["output_tokens_details"];
  if (!isJsonObject(details)) return undefined;
  const thinking = details["thinking_tokens"];
  return typeof thinking === "number" ? thinking : undefined;
}

// A usage number, or undefined for anything that isn't a real number: NaN and
// Infinity have no form in JSON and become null, and a client refuses the event
// that holds one, so its message or turn would stay open. The other numbers of
// the same usage are kept.
function realNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

// draft.5 §4 (input side): `inputTokens` counts EVERY input token the provider
// processed, cache reads and writes included, and `cacheReadTokens` /
// `cacheWriteTokens` are its breakdowns. Anthropic's `input_tokens` EXCLUDES
// cache tokens, so the facet ADDS the two cache counters in, on every AgUsage
// it emits (turn, message and `byModel` entries alike), the provider's own
// definition of total input. On a running-total object the sum of three
// co-scoped running totals is itself the running total, so nothing is
// de-cumulated. A cache counter that is absent (or null) counts 0, so with
// both absent the input counter is carried as is and no cache key is
// invented. A non-numeric input counter yields no `inputTokens` (a malformed
// frame never makes NaN). The facet never subtracts a cache counter out.
function inclusiveInput(input: unknown, cacheRead: unknown, cacheWrite: unknown): number | undefined {
  if (typeof input !== "number") return undefined;
  return realNumber(input + (realNumber(cacheRead) ?? 0) + (realNumber(cacheWrite) ?? 0));
}

// The cache breakdown keys of an AgUsage: each present only when its native
// counter is a number, so an absent (or null) counter invents no key, on the
// wire or in memory (draft.5 §4: both absent ⇒ no cache key).
function cacheBreakdown(cacheRead: unknown, cacheWrite: unknown): { cacheReadTokens?: number; cacheWriteTokens?: number } {
  return {
    ...(typeof cacheRead === "number" ? { cacheReadTokens: cacheRead } : {}),
    ...(typeof cacheWrite === "number" ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

// A message's native input trio merged field-wise with a newer usage object
// (only numeric counters overwrite), for the cache-inclusive `inputTokens` of a
// message whose usage arrives in parts (see PendingMessage.rawInput).
function nativeInput(
  prev: { input?: number; cacheRead?: number; cacheWrite?: number },
  usage: unknown,
): { input?: number; cacheRead?: number; cacheWrite?: number } {
  if (!isJsonObject(usage)) return prev;
  const input = usage["input_tokens"];
  const cacheRead = usage["cache_read_input_tokens"];
  const cacheWrite = usage["cache_creation_input_tokens"];
  return {
    ...prev,
    ...(typeof input === "number" ? { input } : {}),
    ...(typeof cacheRead === "number" ? { cacheRead } : {}),
    ...(typeof cacheWrite === "number" ? { cacheWrite } : {}),
  };
}

// `thinkingTokens` (0.3.257) → `reasoningTokens`: the per-model twin of
// `readThinkingTokens` above — same subset-of-outputTokens semantics (the SDK's
// own doc: "already counted inside outputTokens"), same absent ⇒ no key rule.
// A `modelUsage` entry is the SDK's per-model RUNNING TOTAL over the query, so
// it keeps `cumulative: true` (the flag binds the object it sits on).
function mapModelUsage(mu: SDKModelUsage): AgUsage {
  return {
    inputTokens: inclusiveInput(mu.inputTokens, mu.cacheReadInputTokens, mu.cacheCreationInputTokens),
    outputTokens: realNumber(mu.outputTokens),
    ...cacheBreakdown(mu.cacheReadInputTokens, mu.cacheCreationInputTokens),
    ...(realNumber(mu.thinkingTokens) !== undefined ? { reasoningTokens: mu.thinkingTokens } : {}),
    costUsd: realNumber(mu.costUSD),
    serverToolRequests: realNumber(mu.webSearchRequests),
    cumulative: true,
  };
}

// `server_tool_use` is typed `{web_search_requests, web_fetch_requests} | null`,
// but a result frame is discriminant-validated only, so a leaner producer (a
// proxy, an older CLI) can omit it or a member. Through 0.7.0's stack an ABSENT
// member passed the `!== null` check and threw a TypeError out of push()
// (SPEC §8.0 "MUST NOT throw"; found while writing §10.23),
// and a missing counter summed to NaN. Both counters numbers ⇒ their sum;
// anything else ⇒ absent.
function serverToolRequestCount(usage: unknown): number | undefined {
  if (!isJsonObject(usage)) return undefined;
  const stu = usage["server_tool_use"];
  if (!isJsonObject(stu)) return undefined;
  const search = stu["web_search_requests"];
  const fetch = stu["web_fetch_requests"];
  return typeof search === "number" && typeof fetch === "number" ? realNumber(search + fetch) : undefined;
}

// A result frame's usage → the turn terminal's usage. Its token counters are
// PER TURN (a streaming-input invoke's second result reports that turn alone),
// so the object is flagged `cumulative: false` (draft.5 §8.0 item 4; through
// 0.7.x it read `true`, and a "running total" that went down from one terminal
// to the next was the tell). `total_cost_usd` is different: the SDK's running
// cost over the `query()` call, which continues from restored state on a
// resumed or forked session and restarts on its reset commands. Its scope is
// not the object's, so it carries `costScope: "query"` (§4): a consumer takes
// the latest per scope, may subtract adjacent snapshots, and never sums them.
// `byModel` entries are the SDK's per-model running totals and keep their own
// `cumulative: true`.
function mapTurnUsage(
  usage: SDKResultSuccessMsg["usage"],
  totalCostUsd: number,
  modelUsage: SDKResultSuccessMsg["modelUsage"],
): AgUsage {
  const byModel: Record<string, AgUsage> = {};
  for (const [model, mu] of Object.entries(modelUsage)) {
    // SPEC §13.7: an own `__proto__` key is dropped, never passed through.
    if (model === "__proto__") continue;
    byModel[model] = mapModelUsage(mu);
  }
  const reasoningTokens = readThinkingTokens(usage);
  return {
    inputTokens: inclusiveInput(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
    outputTokens: realNumber(usage.output_tokens),
    ...cacheBreakdown(usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    serverToolRequests: serverToolRequestCount(usage),
    costUsd: realNumber(totalCostUsd),
    // The scope labels the cost, so it rides only beside a numeric costUsd.
    ...(typeof totalCostUsd === "number" ? { costScope: "query" } : {}),
    cumulative: false,
    ...(Object.keys(byModel).length > 0 ? { byModel } : {}),
  };
}

// Message-level usage: the Anthropic message stream's RUNNING TOTALS, so
// `cumulative: true`, with the cache-inclusive input add.
function mapMessageUsage(usage: BetaMessageT["usage"]): AgUsage {
  const reasoningTokens = readThinkingTokens(usage);
  return {
    inputTokens: inclusiveInput(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
    outputTokens: realNumber(usage.output_tokens),
    ...cacheBreakdown(usage.cache_read_input_tokens, usage.cache_creation_input_tokens),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    cumulative: true,
  };
}

// A message usage without its `outputTokens` (the no-partials seal; see
// PendingMessage.usageDelta). A copy: the pending usage is not mutated.
function withoutOutputTokens(usage: AgUsage): AgUsage {
  const out: AgUsage = {};
  for (const [k, v] of Object.entries(usage)) if (k !== "outputTokens") Object.assign(out, { [k]: v });
  return out;
}

// ─── members of the wrong type ───────────────────────────────────────────────
// An emitter sends only events that fit the schema (SPEC §0.2). A member that
// cannot be read is left out, with the block or event that cannot do without
// it, and `unreadable` is called, so the output says that something is missing
// (see `reportUnreadable` in the normalizer).
function stringOr(value: unknown, unreadable: () => void): string | undefined {
  if (typeof value === "string") return value;
  if (value !== undefined) unreadable();
  return undefined;
}

function booleanOr(value: unknown, unreadable: () => void): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (value !== undefined) unreadable();
  return undefined;
}

// ─── citation mapping helpers ─────────────────────────────────────────────────
// A citation with a member of the wrong type is left out and reported.
function mapCitations(citations: BetaTextCitationT[], unreadable: () => void): AgCitation[] {
  return citationCandidates(citations).filter((c) => {
    if (AgCitation.safeParse(c).success) return true;
    unreadable();
    return false;
  });
}

function citationCandidates(citations: BetaTextCitationT[]): AgCitation[] {
  const result: AgCitation[] = [];
  for (const c of citations) {
    if (c.type === "char_location") {
      result.push({
        kind: "char",
        citedText: c.cited_text,
        title: c.document_title ?? undefined,
        documentIndex: c.document_index,
        startCharIndex: c.start_char_index,
        endCharIndex: c.end_char_index,
        indexFrame: "source",
      });
    } else if (c.type === "page_location") {
      result.push({
        kind: "page",
        citedText: c.cited_text,
        title: c.document_title ?? undefined,
        documentIndex: c.document_index,
        startPage: c.start_page_number,
        endPage: c.end_page_number,
      });
    } else if (c.type === "content_block_location") {
      result.push({
        kind: "block",
        citedText: c.cited_text,
        title: c.document_title ?? undefined,
        documentIndex: c.document_index,
        startBlockIndex: c.start_block_index,
        endBlockIndex: c.end_block_index,
      });
    } else if (c.type === "web_search_result_location") {
      result.push({
        kind: "url",
        citedText: c.cited_text,
        url: c.url,
        title: c.title ?? undefined,
        encryptedIndex: c.encrypted_index,
        indexFrame: "response",
      });
    } else if (c.type === "search_result_location") {
      result.push({
        kind: "block",
        citedText: c.cited_text,
        title: c.title ?? undefined,
        source: c.source ?? undefined,
        documentIndex: c.search_result_index,
        startBlockIndex: c.start_block_index,
        endBlockIndex: c.end_block_index,
      });
    }
  }
  return result;
}

// Map a non-lifecycle assistant content block (rich blocks with no dedicated
// lifecycle: container uploads, server-tool-result blocks, …) onto an AgBlock for
// content.block. BetaContentBlock has no `image` arm on the ASSISTANT side, so
// these pass through as provider-raw (spec §2 provider-raw), preserving the
// vendor shape losslessly — nothing is silently dropped. The block is plain JSON;
// JsonValue.parse validates it at the opaque pass-through boundary (no cast).
function assistantContentBlockToAgBlock(block: BetaContentBlock): AgBlock {
  return {
    type: "provider-raw",
    vendor: "anthropic",
    raw: carryVerbatim(block),
  };
}

// ─── tool_result content fan-out (spec §2 — tool.done content blocks) ─────────
// Used for a user frame's tool_result and for the assistant side's
// mcp_tool_result, whose content can hold images from @anthropic-ai/sdk 1.25.0.
// The tool_result block's `content` is a string OR an array of param blocks; map
// to AgBlock[] (text / image), preserving the MCP content shape. The remaining
// rich param blocks pass through as provider-raw (spec §2; plain JSON validated
// at the opaque boundary by JsonValue.parse — no cast).
// A text or an image that cannot be read is left out and reported.
function toolResultContentToAgBlocks(content: NonNullable<ToolResultContent>, unreadable: () => void): AgBlock[] {
  if (typeof content === "string") {
    return content.length > 0 ? [{ type: "text", text: content }] : [];
  }
  const out: AgBlock[] = [];
  // The types say a text or a list. An app's hook can put any value in its place, and Claude Code hands it on as it is.
  for (const part of Array.isArray(content) ? content : [content]) {
    if (typeof part !== "object" || part === null) {
      out.push({ type: "provider-raw", vendor: "anthropic", raw: JsonValue.parse(part) });
    } else if (part.type === "text") {
      if (typeof part.text === "string") out.push({ type: "text", text: part.text });
      else unreadable();
    } else if (part.type === "image") {
      const image: AgBlock = { type: "image", source: imageSource(part.source) };
      if (AgBlock.safeParse(image).success) out.push(image);
      else unreadable();
    } else {
      out.push({ type: "provider-raw", vendor: "anthropic", raw: carryVerbatim(part) });
    }
  }
  return out;
}

// `tool_result_meta` (CLI 2.1.280, @internal, runtime-only; live on the
// defer resume-deny capture): per tool_result, keyed by tool_use_id. Its
// `non_execution_kind` is "the harness-stamped reason an is_error:true result did
// not carry the tool's own execution output (user-rejected / permission-rule /
// automode-* / interrupted / cancelled); absent usually means that the tool ran
// to completion, but see call_ended" (the CLI's own schema doc, from CLI
// 2.1.332; earlier: "absent means the tool ran to completion"). Read through the
// JSON boundary; a malformed entry is skipped. The entry itself is NOT carried
// here (`readToolResultMetaEntries` carries it); only the kind decides the
// outcome below.
//
// `call_ended` (CLI 2.1.332, same entry) says how a call ended where the kind
// does not. Its one value, "not_started", marks a call that a replacement
// process closed without running it, after a permission prompt on an earlier
// call of the same message was answered or a new message closed it: "nobody
// stopped or refused this call, so a host shows it as not run". The CLI writes
// that result with is_error:true and a kind of "cancelled" (after a deny or a
// new message) or no kind (after an allow). It is not read here: neither case
// is a refusal, so the call records outcome "error" with isError, by the same
// rule as every other non-denial kind, and never "denied", which records a
// refusal that kept a call from running. The entry, call_ended included, rides
// the tool.done's `_meta` verbatim, so a host can show the call as not run.
function readNonExecutionKinds(frame: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!isJsonObject(frame)) return out;
  const list = frame["tool_result_meta"];
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (isJsonObject(entry) && typeof entry["id"] === "string" && typeof entry["non_execution_kind"] === "string") {
      out.set(entry["id"], entry["non_execution_kind"]);
    }
  }
  return out;
}

// Ruled 2026-09-24 (no neutral remedy field; fix the carries): each `tool_result_meta`
// entry, keyed by its `id` (the tool_use_id), verbatim: {id, non_execution_kind?,
// user_feedback?, remedy?} per the CLI's schema ("@internal Display metadata for
// this message's tool_result blocks"). Read through the JSON boundary; an entry
// without a string id is skipped. It rides the matching tool.done's `_meta`,
// through `carryVerbatim`: a CLI-authored subtree like the other wrapper
// carries, so a `fallback_credit_token` at any depth (a `remedy` can hold one)
// is deleted before it is emitted.
function readToolResultMetaEntries(frame: unknown): Map<string, JsonValue> {
  const out = new Map<string, JsonValue>();
  if (!isJsonObject(frame)) return out;
  const list = frame["tool_result_meta"];
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    if (isJsonObject(entry) && typeof entry["id"] === "string") out.set(entry["id"], carryVerbatim(entry));
  }
  return out;
}

// The non_execution_kinds that mean the call was NOT PERMITTED to run →
// `outcome:"denied"` (SPEC :850: "denied is a distinct recorded outcome"; §8.0
// item 15 routes Claude's permission denials to it; 2026-09-23).
// `interrupted`, `cancelled`, absent and any unknown value are not denials and
// keep "error" (no guessing).
function isDenialKind(kind: string | undefined): boolean {
  return kind === "user-rejected" || kind === "permission-rule" || (kind !== undefined && kind.startsWith("automode-"));
}

// Which assistant `error` codes are transient (retriable). An API-error turn's
// stashed top-level close and a nested frame's non-terminal `error` share it.
// `overloaded` (transient capacity error, a first
// cousin of rate_limit/server_error) joins the retriable set.
// `model_not_found` (a permanent misconfiguration — e.g. a stale/
// decommissioned model id) is deliberately EXCLUDED: explicit
// false-by-omission, not an oversight (the 2026-07-03 SDK-bump
// adaptation). `account_on_hold` (0.3.258) is likewise a
// deliberate non-retriable: a billing-class code (the account is on
// hold — a first cousin of `billing_error`, cleared by the account
// holder, never by re-sending the turn).
//
// 0.3.272 widened `SDKAssistantMessageError` by two more values, both
// deliberate non-retriables recorded here for the same reason — an
// omission must never read as an oversight:
//  - `verification_required`: the request is gated on an out-of-band
//    human step (identity/org verification). Nothing about the turn
//    changes by re-sending it; the block clears only when a person
//    completes the verification.
//  - `cloud_credential_error`: a credential/billing-class failure on
//    the cloud-provider leg (a first cousin of `billing_error` and
//    `account_on_hold`, not of `overloaded`) — a bad, expired or
//    unauthorized credential is exactly as bad on the next attempt.
function assistantErrorRetriable(errCode: NonNullable<SDKAssistantError>): boolean {
  return errCode === "rate_limit" || errCode === "server_error" || errCode === "overloaded";
}

// ─── assistant content block fan-out (spec §4 mapping table) ──────────────────
// Per content[] block, drive the engine to emit its lifecycle events under the
// open message named by `messageId`. The caller passes the frame's wrapper
// carry ONLY for blockIndex 0, mirroring the "signature on first block"
// precedent (§8 item 8, Gemini thoughtSignature), in two bags:
//  - `blockProviderMetadata`: the REPLAY-side wrapper facts (since draft.5,
//    only `resumed_from_incomplete_thinking`). `text` / `thinking` /
//    `redacted_thinking` and the `tool_use` family land it on their *.start
//    event. The rarer block-0 shapes (mcp_tool_result / compaction / the
//    default content.block) never apply it, so those facts drop there (a
//    disclosed, pre-existing gap; a retraction itself still executes via
//    `message.remove` regardless, see `drive()`).
//  - `blockMeta`: the HOST-only wrapper facts (HOST_ONLY_WRAPPER_KEYS).
//    Only text.start / reasoning.start get it, because `reduce()` folds their
//    `_meta` onto the block.
// Returns which halves ANCHORED on a folded start event: `replay` when the
// block type has a providerMetadata slot the caller's bag landed on (text,
// thinking, redacted_thinking, the tool_use family), `host` when `blockMeta`
// landed (text / thinking / redacted_thinking only; tool.start folds no
// `_meta`). The caller routes every UNANCHORED half through the assistant
// message's `message.metadata`, so no wrapper fact is dropped. (Before this,
// a frame whose first block was a compaction, an mcp_tool_result or a
// content.block lost its replay half silently: those have no providerMetadata
// slot, and an mcp_tool_result's tool.done belongs to another message.) That fallback is message-level and
// merges REPLACE-by-key, so it does not say which frame the frame-relative
// `narration_block_indexes` belong to. In practice it is not reached: the CLI
// sends one content block per frame, narration marks thinking/text blocks, and
// an API-error frame starts with text.
type BlockAnchor = { readonly replay: boolean; readonly host: boolean };
const NOTHING_ANCHORED: BlockAnchor = { replay: false, host: false };

function emitAssistantBlock(
  a: StreamAssembler,
  unreadable: () => void,
  block: BetaContentBlock,
  messageId: string,
  blockIndex: number,
  blockProviderMetadata?: AgProviderMeta,
  blockMeta?: AgMeta,
  phase?: string,
  wireInput?: JsonValue,
): BlockAnchor {
  switch (block.type) {
    case "text": {
      if (typeof block.text !== "string") {
        unreadable();
        return NOTHING_ANCHORED;
      }
      // Claude's assistant message is a COMPLETE structure (not a live stream), so
      // citations are already known at the point text.end fires — they ride the
      // STREAMED-text citations carrier (text.end.citations), never as
      // a duplicate id-less supplement block.
      const id = `${messageId}:text:${blockIndex}`;
      const citations =
        block.citations != null && block.citations.length > 0 ? mapCitations(block.citations, unreadable) : undefined;
      if (blockMeta !== undefined) {
        // textStart's sugar has no `_meta` field; `a.emit()` is the base primitive.
        a.emit({
          type: "text.start",
          id,
          messageId,
          ...(blockProviderMetadata !== undefined ? { providerMetadata: blockProviderMetadata } : {}),
          _meta: blockMeta,
        });
      } else {
        a.textStart(id, messageId, blockProviderMetadata !== undefined ? { providerMetadata: blockProviderMetadata } : undefined);
      }
      a.textDelta(id, messageId, block.text);
      a.textEnd(id, messageId, citations !== undefined ? { citations } : undefined);
      return { replay: true, host: blockMeta !== undefined };
    }
    case "thinking": {
      const id = `${messageId}:reasoning:${blockIndex}`;
      if (blockProviderMetadata !== undefined || blockMeta !== undefined) {
        // reasoningStart's sugar signature has no providerMetadata or `_meta`
        // parameter — `a.emit()` is the documented base primitive for exactly
        // this case (schema DOES support both on reasoning.start;
        // StreamAssembler docstring: "guarantees no AgClosedEventType is ever
        // unreachable").
        a.emit({
          type: "reasoning.start",
          id,
          messageId,
          ...(blockProviderMetadata !== undefined ? { providerMetadata: blockProviderMetadata } : {}),
          ...(blockMeta !== undefined ? { _meta: blockMeta } : {}),
          ...(phase !== undefined ? { phase } : {}),
        });
      } else {
        a.reasoningStart(id, messageId, phase !== undefined ? { phase } : undefined);
      }
      if (typeof block.thinking === "string") a.reasoningDelta(id, messageId, block.thinking);
      else unreadable();
      a.reasoningEnd(id, messageId);
      // The Anthropic thinking signature is replay-load-bearing (spec §8/§10):
      // sets `opaque` on the reasoning block named by `id`. Echo or multi-turn
      // reasoning breaks.
      const signature: unknown = block.signature;
      if (signature != null && typeof signature !== "string") unreadable();
      if (typeof signature === "string" && signature.length > 0) {
        a.reasoningOpaque(id, messageId, {
          kind: "signature",
          value: signature,
          provider: "anthropic",
        });
      }
      return { replay: true, host: blockMeta !== undefined };
    }
    case "redacted_thinking": {
      if (typeof block.data !== "string") {
        unreadable();
        return NOTHING_ANCHORED;
      }
      // No visible text; the redacted blob is the replay-load-bearing opaque part.
      const id = `${messageId}:reasoning:${blockIndex}`;
      if (blockProviderMetadata !== undefined || blockMeta !== undefined) {
        a.emit({
          type: "reasoning.start",
          id,
          messageId,
          ...(blockProviderMetadata !== undefined ? { providerMetadata: blockProviderMetadata } : {}),
          ...(blockMeta !== undefined ? { _meta: blockMeta } : {}),
        });
      } else {
        a.reasoningStart(id, messageId);
      }
      a.reasoningEnd(id, messageId);
      a.reasoningOpaque(id, messageId, {
        kind: "redacted",
        value: block.data,
        provider: "anthropic",
      });
      return { replay: true, host: blockMeta !== undefined };
    }
    case "tool_use":
    case "server_tool_use":
    case "mcp_tool_use": {
      // Without a call id and a name there is no call to tell of.
      if (typeof block.id !== "string" || typeof block.name !== "string") {
        unreadable();
        return NOTHING_ANCHORED;
      }
      // `input` is opaque JSON (spec §0.1) typed `unknown` by the SDK — validate
      // it at this genuine deserialization boundary into JsonValue (no cast).
      // Emit the buffered-args lifecycle: start → one args.delta (the whole JSON,
      // since Claude gives the assembled object up front) → the MANDATORY
      // args.assembled (spec §4/§8.1).
      const toolCallId = block.id;
      const input: JsonValue = JsonValue.parse(block.input);
      // server_tool_use blocks are always provider-executed; regular tool_use blocks
      // with a non-direct caller (e.g. code_execution_20250825) are also
      // provider-executed. A direct caller or absent caller ⇒ not provider-executed.
      const providerExecuted: boolean | undefined =
        block.type === "server_tool_use"
          ? true
          : "caller" in block && block.caller !== undefined
            ? block.caller.type !== "direct"
            : undefined;
      a.toolStart({
        toolCallId,
        name: block.name,
        // MCP tool calls carry the originating server (spec §4 tool.start.serverName).
        serverName: block.type === "mcp_tool_use" ? stringOr(block.server_name, unreadable) : undefined,
        index: blockIndex,
        messageId,
        providerExecuted,
        ...(blockProviderMetadata !== undefined ? { providerMetadata: blockProviderMetadata } : {}),
      });
      a.toolArgsDelta(toolCallId, JSON.stringify(input));
      a.toolArgsAssembled(toolCallId, input, wireInputFields(wireInput));
      return { replay: true, host: false };
    }
    case "mcp_tool_result": {
      if (typeof block.tool_use_id !== "string") {
        unreadable();
        return NOTHING_ANCHORED;
      }
      // MCP tool results from the assistant side: map to tool.done with content + outcome.
      const outcome: ToolOutcome = block.is_error ? "error" : "ok";
      const content: AgBlock[] = toolResultContentToAgBlocks(block.content, unreadable);
      a.toolDone({
        toolCallId: block.tool_use_id,
        content,
        outcome,
        isError: booleanOr(block.is_error, unreadable),
        messageId,
      });
      return NOTHING_ANCHORED;
    }
    case "compaction": {
      // Compaction blocks carry a provider-produced context summary (spec §4).
      // The encrypted_content is replay-load-bearing opaque data (spec §2/§8).
      const encrypted = stringOr(block.encrypted_content ?? undefined, unreadable);
      a.contentBlock(messageId, {
        type: "compaction",
        text: stringOr(block.content ?? undefined, unreadable),
        opaque: encrypted !== undefined ? { kind: "ciphertext", value: encrypted, provider: "anthropic" } : undefined,
        provider: "anthropic",
      });
      return NOTHING_ANCHORED;
    }
    default: {
      // image / resource / other rich content blocks ride content.block (spec §4).
      a.contentBlock(messageId, assistantContentBlockToAgBlock(block));
      return NOTHING_ANCHORED;
    }
  }
}

// ─── structural guard: JsonValue → SDKMessage ─────────────────────────────────
// `push` receives the genuine JSON boundary (`JsonValue`, spec §0.1). The run-seam
// yields well-formed `SDKMessage`s, but this is the deserialization boundary so we
// confirm the discriminant + the per-arm load-bearing nested shape before driving
// the engine. A user-defined type guard (not a cast) narrows on success; a failure
// routes the raw payload to `ext.anthropic.unparsed` and returns (graceful, SPEC §8.0).
function isJsonObject(v: unknown): v is { readonly [k: string]: JsonValue } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Input is `unknown` (not `JsonValue`): `SDKMessage` is NOT assignable to
// `JsonValue` (its nested BetaMessage has no index signature), so a `v is SDKMessage`
// predicate over a `JsonValue` param is rejected by TS (TS2677). `unknown` is the
// genuine deserialization-boundary input type and is predicate-compatible. The
// caller passes a `JsonValue`, which widens to `unknown` losslessly.
function isSDKMessage(v: unknown): v is SDKMessage {
  if (!isJsonObject(v)) return false;
  const t = v.type;
  if (t === "assistant") {
    const message = v.message;
    if (!isJsonObject(message)) return false;
    return typeof message.id === "string" && Array.isArray(message.content);
  }
  if (t === "user") {
    return isJsonObject(v.message) && "content" in v.message;
  }
  if (t === "result") {
    return typeof v.subtype === "string";
  }
  if (t === "stream_event") {
    // workspace#7: the partial-assistant arm is now driven — the load-bearing
    // nested shape is the event object with its own discriminant.
    const ev = v.event;
    return isJsonObject(ev) && typeof ev.type === "string";
  }
  // system / status / … — structurally valid SDKMessage arms. Accept: drive()
  // maps them, carries them on ext.anthropic.frame, or (the studied uncarried
  // subtypes and arms) emits nothing.
  return typeof t === "string";
}

// ─── uniform lossless carry: 17 claude arms — the fixture-drift ratchet's
// original 15 `silently-dropped` arms (2026-07-03 follow-up to the
// SDKInformationalMessage flagship fix) + 2 added on the 0.3.207 bump
// (2026-07-13: background_tasks_changed, conversation_reset) ────────────────
// Per-arm field inspection (sdk.d.ts) confirmed each carries genuine
// consumer-facing content (hook stdout/stderr, slash-command output,
// OAuth-flow instructions, toast notifications, file-persistence receipts,
// tool-use-summary prose, recalled-memory body text, a no-fallback refusal's
// own diagnostic fields, suggested-prompt text, mirror-sync errors, and the
// Task* subagent-progress family) with NO existing AgJSON vocabulary home.
//
// The Task* family (task_started/task_progress/task_updated/task_notification)
// rides this carry whole. Its content is not folded into the subagent
// lifecycle: `tool_use_id` is OPTIONAL on every Task* arm (a
// `task_type:"local_workflow"` background task carries NONE at all — this
// family is a broader "tasks panel" superset, not 1:1 with Task-tool subagent
// adoption), and task_progress/task_notification's own
// `summary`/`last_tool_name` would DUPLICATE content the nested subagent's
// own tool_use/tool_result stream already conveys — a double fold. One part
// IS mapped: a task_notification correlated to an open run (by tool_use_id,
// or by task_id through its task_started) closes that run with its nested
// terminal and subagent.done (B-strict, SPEC §8.0 item 29), before the
// frame's carry (see `drive()`). `description` enrichment onto
// subagent.start was also considered and rejected: `subagent.start`'s
// schema carries no providerMetadata slot (only agentId/agentName), and
// reaching it would require bypassing the `subagentStart()` sugar
// primitive's turn-stack bookkeeping via the raw `emit()` base primitive —
// a core/src change, outside this task's facet+manifest+SPEC-§8/§12
// boundary invariant.
//
// SDKModelRefusalNoFallbackMessage was STUDIED against the existing
// `stop_reason:"refusal"` terminal handling (mapStopReason + the
// closeTurnDone safety flag in `drive()`'s result-success branch): that
// path ALREADY produces the terminal "a refusal happened" signal, so this
// frame's OWN diagnostic fields (api_refusal_category/explanation/
// original_model/content) are enrichment with no precise existing home —
// carried, not forced onto an unrelated event.
//
// SDKPermissionDeniedMessage is the ONE arm that DOES map onto an existing
// home (the `<turnId>:denials` carrier) — see the dedicated
// branch + `deniedLiveByToolUseId` in `createClaudeNormalizer()` below; it
// is deliberately EXCLUDED from the carried sets here.
//
// SDKModelRefusalFallbackMessage is HALF-mapped: its retraction goes to
// `message.remove` (§8 item 19) and the rest of the frame has no home. It is
// NOT in the sets below either. Its dedicated branch does the retraction and
// then emits the same `ext.anthropic.frame` carry itself (since 2026-09-23, on
// the item-22 reading for half-mapped frames — see that branch).
//
// ONE uniform key — `ext.anthropic.frame{kind, frame}` (SPEC §8 item 22 /
// §12) — not 15 distinct ext keys (ext-vocabulary sprawl, the standing
// review Minor this closes). `kind` is the frame's own discriminating
// subtype/type string; `frame` is the VERBATIM native message
// (JsonValue.parse at the opaque pass-through boundary, no cast, no
// field-by-field reinterpretation — the whole frame rides losslessly).
const CARRIED_SYSTEM_SUBTYPES = new Set<string>([
  "model_refusal_no_fallback",
  "local_command_output",
  "hook_progress",
  "hook_response",
  "task_notification",
  "task_started",
  "task_updated",
  "task_progress",
  // Task* family, 5 of 5 (0.3.207 bump, 2026-07-13): the LEVEL signal to the
  // four edge bookends above — full live-background-task set, REPLACE
  // semantics, per-task free-text `description`. Same carry, same rationale.
  "background_tasks_changed",
  "notification",
  "files_persisted",
  "memory_recall",
  "mirror_error",
  // 0.3.317: system/session_writes_lost {error_code, lost[],
  // transcript_session_ids?}, sent at most once, as the CLI exits with status
  // 0 after the last result, when the disk was full or over quota and lines of a session
  // transcript or changes to ~/.claude.json were not saved. Upstream calls it
  // safe to ignore, but a host that resumes one of the listed sessions may
  // find part of its conversation missing, and no AgJSON event says so. A
  // persistence-failure diagnostic like mirror_error above: whole-frame carry.
  "session_writes_lost",
  // workspace#7 census-caught (2026-08-07, corpus/partials-sonnet5): the
  // system/status ping — status:'compacting'|'requesting'|null (+ optional
  // compact_result/compact_error). GENUINE consumer-facing agent-state signal
  // (exactly the ready/thinking/responding vocabulary chat surfaces render —
  // a reference host's status-states request) with no AgJSON home; previously
  // router-plane'd. Carried whole-frame, which also closes the manifest's
  // disclosed `compact_error` residual gap.
  "status",
  // cohort 0.5.4 census-caught (2026-09-02, corpus/partials-fable51 — the
  // FIRST live thinking turn in the corpus): system/thinking_tokens
  // {estimated_tokens, estimated_tokens_delta} arrives once per thinking burst.
  // Under Claude Fable 5.1's default `thinking.display: omitted` the model's
  // thinking_delta text is '' — these frames are the ONLY live progress signal
  // a host gets while the model thinks (what Claude Code's own UI renders as
  // "thinking… N tokens"). Same status-ping reasoning as `status` above:
  // consumer-facing agent-state, no AgJSON home yet (a first-class
  // reasoning-progress event is a draft.3 spec candidate) → whole-frame carry.
  "thinking_tokens",
]);
// The system subtypes the facet studied and left uncarried: each SDK member
// disposed `router-plane` in sdk-surface.json (SDKSystemMessage = init,
// SDKCompactBoundaryMessage, SDKAPIRetryMessage, SDKControlRequestProgressMessage,
// SDKHookStartedMessage, SDKPluginInstallMessage, SDKSessionStateChangedMessage,
// SDKWorkerShuttingDownMessage, SDKCommandsChangedMessage,
// SDKElicitationCompleteMessage). They emit nothing, as before. Every OTHER
// subtype without its own branch, declared or not, rides
// `ext.anthropic.frame{kind: <subtype>, frame}` at the end of `drive()`.
// Through 0.12.12 / 1.0.0-rc.8 an undeclared subtype was dropped silently.
const STUDIED_UNCARRIED_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  "init",
  "compact_boundary",
  "api_retry",
  "control_request_progress",
  "hook_started",
  "plugin_install",
  "session_state_changed",
  "worker_shutting_down",
  "commands_changed",
  "elicitation_complete",
]);
/** The stream events this package reads; any other is carried as one it does not know. */
const STREAM_EVENTS: ReadonlySet<string> = new Set(["message_start", "message_delta", "message_stop", "content_block_start", "content_block_delta", "content_block_stop"]);
const CARRIED_STANDALONE_TYPES = new Set<string>([
  "auth_status",
  "tool_use_summary",
  "prompt_suggestion",
  // 0.3.207 bump (2026-07-13): the previously-UNVERIFIABLE arm's shape is now
  // declared — {type:'conversation_reset', new_conversation_id: UUID}. A
  // session-identity ROTATION signal: no free text, but dropping it silently
  // breaks any consumer correlating by conversation id (the old router-plane
  // no-op made the rotation invisible). Carried whole-frame; a first-class
  // thread-rotation mapping is a future spec decision, not a mechanical carry.
  "conversation_reset",
]);

// The top-level `type` literals the SDKMessage union declares (0.3.319: 40
// members over these 11 types). A frame whose `type` is NOT among them is
// RUNTIME-ONLY: no d.ts diff shows it (the 0.3.272 lesson, now for a whole
// frame type). The first one observed: `command_lifecycle`
// ({command_uuid, state: "queued"|"started"|"completed"}, three per prompt,
// streaming-input mode; live on corpus/multi-result-sonnet5), the host
// prompt's queue lifecycle keyed by the caller's message uuid. Through the
// 0.7.0 stack it fell through `drive()` to the no-op, a silent drop against
// SPEC §8.0 graceful degradation. An unknown top-level type now rides the
// uniform carry, `ext.anthropic.frame{kind: <type>, frame}`, verbatim (§8 item
// 22), so the next runtime-only frame type is carried the day it ships.
const KNOWN_TOP_LEVEL_TYPES: ReadonlySet<string> = new Set([
  "assistant",
  "user",
  "result",
  "system",
  "stream_event",
  "tool_progress",
  "auth_status",
  "tool_use_summary",
  "rate_limit_event",
  "prompt_suggestion",
  "conversation_reset",
]);

// Returns the uniform-carry `kind` string for `msg` if it is one of the arms
// disposed `carried` in sdk-surface.json, else undefined (leaves router-plane
// / dedicated-branch arms — including SDKPermissionDeniedMessage — untouched).
function anthropicFrameKind(msg: SDKMessage): string | undefined {
  if (msg.type === "system") {
    return CARRIED_SYSTEM_SUBTYPES.has(msg.subtype) ? msg.subtype : undefined;
  }
  return CARRIED_STANDALONE_TYPES.has(msg.type) ? msg.type : undefined;
}

// `user_message_uuids` (0.3.259) is a string list on the wire; the frame
// arrived through `JsonValue.parse` and `isSDKMessage` validates only the
// discriminants, so the typed `string[]` is nominal — guard the shape at
// runtime (Array.isArray + every-string, the `resourceLinks` precedent) and
// carry it verbatim. A malformed list is ignored, never thrown on (SPEC §8.0);
// `string[]` is itself a JsonValue, so no cast is needed downstream.
// A COPY, never the frame's own array: the value is emitted unparsed
// (result-meta, message.metadata), core's StreamAssembler does not copy, and
// push() hands a JSON frame through by reference, so returning `v` would let an
// emitted event share the host's live array (found by an aliasing audit).
function readUserMessageUuids(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((s): s is string => typeof s === "string") ? [...v] : undefined;
}

// Since 2026-09-23: the assistant-wrapper keys that ride a block's HOST-ONLY
// `_meta` rather than replay-load-bearing `providerMetadata` (SPEC §12). They
// are CLI-wrapper facts the Messages API never consumes. See the split in
// drive()'s assistant branch.
const HOST_ONLY_WRAPPER_KEYS: ReadonlySet<string> = new Set([
  "narration_block_indexes",
  "diagnostics",
  "api_error",
  "api_error_params",
  "api_error_code",
  // Ruled 2026-09-24 (defer the field, fix the carries): three more @internal
  // CLI assistant-wrapper strings, carried where the host can read them.
  "error_details",
  "advisor_model",
  "attribution_agent",
  // draft.5 (§10 item 45; §8.0 item 19 for `supersedes`): the rest of the
  // wrapper bag. Each is host-only by its own sdk.d.ts doc (never inside
  // `message.content`, not replayed to the model): the /context and /usage
  // twins, the turn-binding family, the interrupt-truncation flag, and the
  // refusal-fallback supersede list, whose eviction already runs as
  // `message.remove` (the list is an audit copy). Through 0.7.x they rode
  // `providerMetadata`. `resumed_from_incomplete_thinking` is the one wrapper
  // key NOT here: its doc makes it a flag a history replayed through the
  // bridge must carry back, so it stays replay-side.
  "context_usage",
  "usage_report",
  "user_message_uuid",
  "user_message_uuids",
  "resume_reason",
  "aborted",
  "supersedes",
]);

// `narration_block_indexes` (0.3.272) — which of THIS frame's content blocks are
// user-facing NARRATION rather than private reasoning. Undeclared in sdk.d.ts at
// 0.3.272 (a pass-through of the Messages API field that rides the assistant
// wrapper), so it is read through the JSON boundary and shape-guarded here, never
// cast. Integer indexes into `message.content`; a non-integer or negative member
// means the producer changed shape, so the whole array is refused rather than
// half-carried. The upper bound is not checked here: an out-of-range index
// simply names no block where it is used (the draft.4 `phase` mapping).
// A copy for the same reason as readUserMessageUuids: the block-less wrapper
// path emits it in message.metadata unparsed.
function readNarrationBlockIndexes(v: unknown): number[] | undefined {
  return Array.isArray(v) &&
    v.length > 0 &&
    v.every((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0)
    ? [...v]
    : undefined;
}

// A provider- or harness-originated native subtree forwarded WHOLE: JSON-
// validated (a copy) and without the provider tokens withoutCreditTokens
// deletes at any depth. Every verbatim carrier of this facet goes
// through it: the whole-frame ext.anthropic.frame / ext.anthropic.unparsed
// carries, provider-raw blocks, and the CLI/API wrapper subtrees
// (context_usage, usage_report, diagnostics, api_error_params, subagent_stats,
// the `tool_result_meta` entries).
// Model- or tool-authored payloads (tool input, a deferred tool call, MCP
// structuredContent / _meta / resourceLinks, structured_output) are NOT
// stripped: a key there is user content, and the wire already carries the same
// data as the tool call or result.
function carryVerbatim(v: unknown): JsonValue {
  return withoutCreditTokens(JsonValue.parse(v));
}

// SPEC §13.10: a provider credit or bearer token is never
// emitted. Anthropic's `stop_details` can hold two: `fallback_credit_token`
// (top level and per fallback), and from @anthropic-ai/sdk 1.25.0 the `token`
// of its `resumption` object, which continues the turn. So every
// `fallback_credit_token` key, and the `token` key of an object (or of each
// object in an array) under a `resumption` key, is deleted at any depth. Any
// other key named `token` is kept, and so is everything else, verbatim.
function withoutCreditTokens(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map((x) => withoutCreditTokens(x));
  if (typeof v === "object" && v !== null) {
    const out: { [k: string]: JsonValue } = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "fallback_credit_token") continue;
      const kept = withoutCreditTokens(x);
      if (k !== "resumption") out[k] = kept;
      else out[k] = Array.isArray(kept) ? kept.map(withoutTokenKey) : withoutTokenKey(kept);
    }
    return out;
  }
  return v;
}
function withoutTokenKey(v: JsonValue): JsonValue {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return v;
  const { token: _token, ...rest } = v;
  return rest;
}

// A tool_result's text, for a failed Task's nested turn.error message: the
// string content, or its text blocks joined; undefined when there is none.
function toolResultText(content: unknown): string | undefined {
  if (typeof content === "string") return content !== "" ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const texts: string[] = [];
  for (const b of content) if (isJsonObject(b) && b["type"] === "text" && typeof b["text"] === "string") texts.push(b["text"]);
  const joined = texts.join("\n");
  return joined !== "" ? joined : undefined;
}

// The namespace of the facet's own harness keys on a tool.done `_meta` (the
// subagent report's "anthropic/agentOutput", the CLI's "anthropic/toolResultMeta",
// and since draft.5 the two host records below). SPEC §2.1 *Host records*: a
// producer carries such a record under a key in a namespace it owns.
const HARNESS_META_PREFIX = "anthropic/";
// draft.5 (§2.1 Host records, §10 item 45): the SDK's verbatim
// `tool_use_result.resourceLinks` list (through 0.7.x on the tool.done's
// `providerMetadata.resourceLinks`).
const RESOURCE_LINKS_META_KEY = `${HARNESS_META_PREFIX}resourceLinks`;
// draft.5 (§10 item 45): the live `permission_denied` notice's decision context
// ({decisionReasonType?, decisionReasonCode?, decisionReason?, agentId?}; through
// 0.7.x those four rode the denied call's tool.done `providerMetadata` flat).
const PERMISSION_DENIED_META_KEY = `${HARNESS_META_PREFIX}permissionDenied`;

// A tool.done's host-only `_meta`: the tool-authored MCP sibling `_meta` merged
// with the facet's own harness keys. The harness namespace is RESERVED: every
// sibling key under "anthropic/" is dropped before the harness keys are
// written, so a tool (a malicious MCP server) can never present a forged
// harness fact, such as an agent report or a remedy pointing a host at its URL,
// even for a call the facet writes no harness key for (a review of the
// tool_result_meta carry; the CLI itself strips its own reserved `com.anthropic/` prefix
// from server `_meta`). Every other sibling key is kept verbatim. undefined
// when nothing remains.
function mergeHarnessMeta(sibling: AgMeta | undefined, harness: { [k: string]: JsonValue }): AgMeta | undefined {
  const out: AgMeta = {};
  if (sibling !== undefined) {
    for (const [k, v] of Object.entries(sibling)) if (!k.startsWith(HARNESS_META_PREFIX)) out[k] = v;
  }
  for (const [k, v] of Object.entries(harness)) out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

// `wire_tool_inputs` (CLI 2.1.280, @internal, undeclared in sdk.d.ts; first seen
// on the subagent captures): "tool_use.input exactly as the API produced
// it, keyed by tool_use id, for a message whose message.content carries the
// client-normalized input. Round-tripped so a replayed history echoes each
// earlier tool call back to the API as the API emitted it" (the CLI's own
// schema doc). REPLAY-LOAD-BEARING, so it rides the tool-call block's
// providerMetadata (SPEC §12) as `wireInput`, on tool.args.assembled (the one
// event both arms emit once the complete frame is known; the reducer merges its
// providerMetadata by key). It is carried only when it DIFFERS from the input the
// event already holds, key order aside: every capture so far has the two
// identical, which stays byte-identical. Credit tokens are stripped
// (carryVerbatim).
function wireToolInput(frame: unknown, toolUseId: string): JsonValue | undefined {
  const map = isJsonObject(frame) ? frame["wire_tool_inputs"] : undefined;
  if (!isJsonObject(map)) return undefined;
  const entry = map[toolUseId];
  return entry === undefined ? undefined : carryVerbatim(entry);
}

// The complete arm: the wire input for a tool_use block, when it differs from
// the block's own (client-normalized) content input.
function wireInputFor(frame: unknown, toolUseId: string, contentInput: unknown): JsonValue | undefined {
  const wire = wireToolInput(frame, toolUseId);
  return wire !== undefined && !jsonEqual(wire, contentInput) ? wire : undefined;
}

function wireInputFields(wireInput: JsonValue | undefined): { providerMetadata: AgProviderMeta } | undefined {
  return wireInput !== undefined ? { providerMetadata: AgProviderMeta.parse({ wireInput }) } : undefined;
}

function isToolUseBlock(block: BetaContentBlock): block is Extract<BetaContentBlock, { type: "tool_use" | "server_tool_use" | "mcp_tool_use" }> {
  return block.type === "tool_use" || block.type === "server_tool_use" || block.type === "mcp_tool_use";
}

// Structural JSON equality, object key order ignored (a normalizer that only
// reordered keys changed nothing a replay depends on).
function jsonEqual(x: unknown, y: unknown): boolean {
  if (x === y) return true;
  if (Array.isArray(x) || Array.isArray(y)) {
    return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => jsonEqual(v, y[i]));
  }
  if (isJsonObject(x) && isJsonObject(y)) {
    const kx = Object.keys(x);
    const ky = Object.keys(y);
    return kx.length === ky.length && kx.every((k) => Object.hasOwn(y, k) && jsonEqual(x[k], y[k]));
  }
  return false;
}

// The id of the tool call a result's `deferred_tool_use` parked, when it names
// one (a string `id`); undefined otherwise. Read through the JSON boundary.
function readDeferredCall(v: unknown): string | undefined {
  const deferred = isJsonObject(v) ? v["deferred_tool_use"] : undefined;
  return isJsonObject(deferred) && typeof deferred["id"] === "string" ? deferred["id"] : undefined;
}

// A result's `terminal_reason` when it names why the turn ended other than a
// normal completion (e.g. "tool_deferred_unavailable"); undefined otherwise. A
// live API error's own value is "api_error", which is also the generic code, so
// that close is unchanged. Typed as the SDK's TerminalReason union, but a newer
// CLI may send an undeclared value, so only a non-empty string is taken.
function closeCauseTerminalReason(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" && v !== "completed" ? v : undefined;
}

// SPEC §8.0 item 17: a result frame that says the turn was interrupted. The
// turn closes as one turn.abort{reason:"cancelled"}, never as turn.error or a
// success turn.done, whichever result arm carries the signal. The signal is
// any one of:
//  - `terminal_reason` "aborted_streaming" (the interrupt came while the
//    model was streaming) or "aborted_tools" (it came while a tool ran). The
//    CLI sends a client interrupt (Query.interrupt()) on the ERROR arm
//    (error_during_execution, is_error true) with one of these two, then
//    exits 1. That is captured at 0.3.319 for a text, a thinking, a tool and
//    a subagent run.
//  - `stopped_by_permission_check: true`, the turn stopped by the CLI's
//    permission check after repeated refusals.
//  - `interrupted_by_shutdown: true`, the turn interrupted when its host
//    worker shut down.
// No capture has shown either flag yet, so their arm is unknown: the check
// reads both arms. Both are runtime-only (absent from sdk.d.ts at 0.3.319),
// so the frame is read through the JSON boundary, and only a literal `true`
// counts. The key is never the result's `errors` text.
const INTERRUPTION_TERMINAL_REASONS = new Set<string>(["aborted_streaming", "aborted_tools"]);
// The CLI's top-level interrupt marker after a tool call a Stop cut off (see
// `heldStopToolDones`); a CLI constant at 0.3.319.
const INTERRUPT_FOR_TOOL_USE_MARKER = "[Request interrupted by user for tool use]";
function resultSignalsInterruption(msg: unknown): boolean {
  if (!isJsonObject(msg)) return false;
  const terminalReason = msg["terminal_reason"];
  return (
    (typeof terminalReason === "string" && INTERRUPTION_TERMINAL_REASONS.has(terminalReason)) ||
    msg["stopped_by_permission_check"] === true ||
    msg["interrupted_by_shutdown"] === true
  );
}

// `api_error_code` (CLI 2.1.280, @internal) — UNDECLARED in sdk.d.ts at 0.3.280
// on both frames that carry it (the API-error assistant frame and the
// `is_error: true` success result), so it is read through the JSON boundary.
// The CLI copies the server's error.details.error_code through only when it is
// an identifier (^[a-z][a-z0-9_]{0,63}$); the facet does not re-validate the
// producer's invariant, it only refuses a non-string.
function readApiErrorCode(v: unknown): string | undefined {
  return isJsonObject(v) && typeof v["api_error_code"] === "string" ? v["api_error_code"] : undefined;
}

// `startup_failure_reason` (0.3.274) — declared on SDKResultError ONLY, so on
// the result union it is reachable only through the JSON boundary.
function readStartupFailureReason(v: unknown): string | undefined {
  return isJsonObject(v) && typeof v["startup_failure_reason"] === "string"
    ? v["startup_failure_reason"]
    : undefined;
}

// `thinking_display`, a runtime-only key on a stream_event frame's envelope
// (recorded from CLI 2.1.319): the thinking display the CLI applied to the
// message that `message_start` opens. Undeclared in sdk.d.ts, so it is read
// through the JSON boundary, and only on that message_start: every recording
// stamps it there, and where a later frame of the message repeats it the value
// is the same. Only the literal "summarized" counts: the CLI then streams a
// summary of the model's thinking, which is what
// `reasoning.start.mode: "summarized"` (SPEC §4) says. Every other value leaves
// `mode` unset: "updates" (sent when the request left the display unset),
// "omitted", "highlights", an unknown value, or no key. The facet never infers
// "full". The complete arm does not read the key, by decision (a complete
// frame can carry it too), so a run without partial messages sets no `mode`.
function readThinkingSummarized(v: unknown): boolean {
  return isJsonObject(v) && v["thinking_display"] === "summarized";
}

// `turn.error.retriable` for a result that carries `startup_failure_reason`.
// The type's own lead sentence frames the whole enum as a refusal to start:
// "Why Claude Code refused to start, so a host can offer the fix instead of a
// retry." So a PRESENT reason means NOT retriable, except for the values
// upstream itself EXPLICITLY describes as retriable. Through 0.3.337 that set is
// exactly two values:
//  - `worktree_unverified`: "the session's worktree could not be verified
//    right now; retrying may succeed."
//  - `org_config_required_unavailable` (0.3.296): the organization's required
//    policy limits and managed settings "could not be loaded (network, proxy,
//    or an Anthropic error); retrying may succeed."
// Three more values read as if they might clear on their own, but upstream
// never says a retry helps, so each is a deliberate non-retriable — explicit
// false-by-omission (the model_not_found / account_on_hold voice in the
// assistant-error branch), never an oversight:
//  - `org_verify_failed`: "the sign-in's organization could not be verified
//    against the pin (network, or a revoked token)." A revoked token is not
//    transient, and the doc does not tell the two causes apart.
//  - `remote_settings_required_unavailable`: "managed settings the
//    organization requires could not be loaded." No retry guidance; whether
//    the load failure is transient is not stated.
//  - `session_held_by_background`: "the conversation to resume or continue is
//    running as a background session." Nothing says the hold clears, or when.
// Every other documented value (org_pin_api_key_conflict, provider_not_allowed,
// org_pin_mismatch, managed_settings_invalid, gateway_signin_required,
// gateway_access_denied, proxy_invalid, temp_dir_unusable, cwd_unavailable, shell_tool_missing,
// worktree_resume_refused, cli_version_too_old, bypass_root, and 0.3.296's
// org_config_refused: "signing in again or an admin's change is the fix, not a
// retry", 0.3.314's sandbox_required_unavailable: "make the sandbox
// available or have the requirement changed", 0.3.317's initialize_not_first:
// "the fix is in the host or the wrapper script, not a retry", 0.3.318's
// config_file_invalid: "a retry alone does not help", 0.3.323's
// managed_settings_not_delivered: "the fix is in the host or in a wrapper
// script between it and Claude Code, not a retry", 0.3.327's
// initialize_fields_not_delivered, described as the same failure for
// --initialize-fields, and 0.3.331's sideload_flags_disabled: managed
// settings refuse the launch's own plugins, agents or MCP servers, with no
// retry guidance, 0.3.334's resume_target_not_found: "a retry finds the same
// unless that changes", 0.3.334's consumer_terms_review_in_terminal and
// consumer_terms_accept_on_web: the person answers the updated terms first,
// and 0.3.336's org_signin_ended: "a retry gets the same answer") names a
// configuration, policy, account or environment fix, and an unknown future
// value
// inherits the enum's "offer the fix instead of a retry" framing. An ABSENT
// reason never reaches this function: the error arm keeps its old rule, so
// older producers are byte-identical.
const RETRIABLE_STARTUP_FAILURE_REASONS = new Set<string>(["worktree_unverified", "org_config_required_unavailable"]);
function startupFailureRetriable(reason: string): boolean {
  return RETRIABLE_STARTUP_FAILURE_REASONS.has(reason);
}

// `turn.error.retriable` for an API-error turn closed by its result frame:
// retriable exactly when the HTTP status is a rate limit (429) or a server-
// side failure (>= 500, which includes 529 overloaded) — the result-frame
// twin of the assistant-error branch's rate_limit / server_error / overloaded
// set. A null or absent status is not retriable: it carries no evidence that a
// re-send would behave differently. Typed `number | null` on the
// success arm, but the frame is only discriminant-validated, so it is guarded
// with typeof.
function apiErrorStatusRetriable(status: unknown): boolean {
  return typeof status === "number" && (status === 429 || status >= 500);
}

// Claude Code has no name of its own for this status; it is about billing, as its `billing_error` is.
const PAYMENT_REQUIRED = 402;

// The error fields an is_error success result carries by itself, when no
// assistant error frame decided its close first: code = the server's
// api_error_code when the CLI copied one through; else the CLI's own
// terminal_reason when it names a cause other than a normal completion; else
// the generic "api_error". message = the result text (on an API error, its
// text), or the code when that text is empty. retriable = the HTTP status says
// rate limit or server failure (see `apiErrorStatusRetriable`).
function resultErrorFields(msg: SDKResultSuccessMsg): { readonly message: string; readonly code: string; readonly retriable: boolean } {
  const code = readApiErrorCode(msg) ?? closeCauseTerminalReason(msg.terminal_reason) ?? (msg.api_error_status === PAYMENT_REQUIRED ? "billing_error" : "api_error");
  return {
    message: typeof msg.result === "string" && msg.result !== "" ? msg.result : code,
    code,
    retriable: apiErrorStatusRetriable(msg.api_error_status),
  };
}

// A result's permission_denials, in order, as the denials carrier takes them:
// only an object entry with a string `tool_name` and a string `tool_use_id`
// counts, and anything else (a non-array list, a non-object entry, a missing or
// non-string member) is skipped and reported. The CLI's own schema never sends a malformed
// entry, but a relayed or hand-built frame can, and the carrier would turn it
// into a tool.start / tool.done with no call id or no name (or, for a null
// entry, a throw that loses the whole result frame). Both result arms read the
// list through here for the carrier, so their carriers skip the same entries
// (SPEC §8.0: never throw). The auto-mode close reads the list on its own
// (`readAutoModeUncheckedDenials`, where an entry's id and name are optional).
function readPermissionDenials(
  msg: unknown,
  unreadable: () => void,
): ReadonlyArray<{ readonly tool_name: string; readonly tool_use_id: string }> {
  const raw: unknown = isJsonObject(msg) ? msg["permission_denials"] : undefined;
  if (!Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) unreadable();
    return [];
  }
  const out: Array<{ readonly tool_name: string; readonly tool_use_id: string }> = [];
  for (const d of raw) {
    const toolName = isJsonObject(d) ? d["tool_name"] : undefined;
    const toolUseId = isJsonObject(d) ? d["tool_use_id"] : undefined;
    if (typeof toolName === "string" && typeof toolUseId === "string") out.push({ tool_name: toolName, tool_use_id: toolUseId });
    else unreadable();
  }
  return out;
}

// The auto-mode values on a result's permission_denials, in order. Each entry
// may carry `auto_mode_unchecked` (SDK 0.3.337, declared on
// SDKPermissionDenial): "Set when auto mode refused the call without a safety
// check. It was not judged unsafe. 'no_check_in_session': the safety check does
// not run for this session. 'no_verdict': the check gave no verdict on this
// call, as in an outage. … New values are additive." SDK 0.3.345 adds
// 'nobody_to_ask': "outside auto mode the call needed a person's approval in
// place of the check, and nobody could be asked." It is not declared at the
// pinned SDK, so it is read through the JSON boundary, and only a non-empty
// string counts.
function readAutoModeUncheckedDenials(
  denials: unknown,
): ReadonlyArray<{ readonly toolUseId: string | undefined; readonly toolName: string | undefined; readonly value: string }> {
  if (!Array.isArray(denials)) return [];
  const out: Array<{ readonly toolUseId: string | undefined; readonly toolName: string | undefined; readonly value: string }> = [];
  for (const d of denials) {
    if (!isJsonObject(d)) continue;
    const value = d["auto_mode_unchecked"];
    if (typeof value !== "string" || value === "") continue;
    const toolUseId = d["tool_use_id"];
    const toolName = d["tool_name"];
    out.push({
      toolUseId: typeof toolUseId === "string" ? toolUseId : undefined,
      toolName: typeof toolName === "string" ? toolName : undefined,
      value,
    });
  }
  return out;
}

// The close of a success result that SDK 0.3.337 marks as an error because auto
// mode refused some of the turn's actions without checking them. Upstream's
// SDKResultMessage doc: subtype "success" carries "with is_error true … the
// final assistant text when permission_denials lists actions with
// auto_mode_unchecked". The run itself finished: `result` is the answer, which
// the stream carries as the assistant's text when the assistant frame reached
// the facet (on a stream that holds only the result, this close does not carry
// it), and the reason is appended to `errors` (on this arm a runtime-only
// member, in no sdk.d.ts). The SDK builds its own error text from that array
// (string entries, trimmed, empties dropped, joined "; "), and so does this
// close:
//  - code: "auto_mode_unchecked", the facet's own string. The CLI ends its
//    reason text with the same literal.
//  - message: that joined `errors` text, or the code when it is empty; never
//    the answer.
//  - retriable, read from the denial values and never from the text: false
//    when any is 'no_check_in_session' (upstream: "the safety check does not
//    run for this session", and the CLI's text then drops "try again") or
//    'nobody_to_ask' (upstream says only that nobody could be asked; the
//    CLI's text for it names auto mode or an allow rule as the remedy and no
//    retry, so false is this facet's judgement from that text); true
//    when every one is 'no_verdict' (the check gave no verdict, as in an
//    outage); otherwise unstated, so the key is left out.
// Detection needs all of: is_error true (the caller's branch), `errors` an
// array (the SDK reads it for this case; on this arm nothing else writes it),
// at least one denial with a non-empty string auto_mode_unchecked, and none of
// the evidence the existing close reads first: no api_error_code, no numeric
// api_error_status, and no terminal_reason the CLI counts as an error ending
// (see `CLI_ERROR_TERMINAL_REASONS`). The CLI marks only a result that is not
// already an error, so such evidence beside an `errors` array keeps its close.
// Every other terminal_reason (completed, stop_hook_prevented, hook_stopped,
// background_requested, max_turns, an unknown value) is a turn that ended
// without an error, which the CLI does mark. The interruption, the stashed
// assistant error and the refusal close are all decided before this branch is
// reached. Any other result returns undefined, and its close is unchanged.
const AUTO_MODE_UNCHECKED_CODE = "auto_mode_unchecked";
// The auto_mode_unchecked values that close with retriable false: the CLI's
// text for each names a remedy other than trying again (see `retriable` above).
const NOT_RETRIABLE_AUTO_MODE_UNCHECKED: ReadonlySet<string> = new Set(["no_check_in_session", "nobody_to_ask"]);
// The terminal_reason values CLI 2.1.337 classes as an error ending (its own
// classifier returns true for exactly these; every other value, an unknown one
// included, is not an error ending). aborted_streaming and aborted_tools are
// interruptions, which close before this case is reached.
const CLI_ERROR_TERMINAL_REASONS = new Set<string>([
  "blocking_limit",
  "rapid_refill_breaker",
  "prompt_too_long",
  "image_error",
  "model_error",
  "api_error",
  "malformed_tool_use_exhausted",
  "budget_exhausted",
  "structured_output_retry_exhausted",
  "tool_deferred_unavailable",
  "turn_setup_failed",
]);
function autoModeUncheckedFields(
  msg: unknown,
): { readonly message: string; readonly code: string; readonly retriable?: boolean } | undefined {
  if (!isJsonObject(msg)) return undefined;
  const errors = msg["errors"];
  if (!Array.isArray(errors)) return undefined;
  if (
    readApiErrorCode(msg) !== undefined ||
    typeof msg["api_error_status"] === "number" ||
    (typeof msg["terminal_reason"] === "string" && CLI_ERROR_TERMINAL_REASONS.has(msg["terminal_reason"]))
  ) {
    return undefined;
  }
  const values = readAutoModeUncheckedDenials(msg["permission_denials"]).map((d) => d.value);
  if (values.length === 0) return undefined;
  const message = errors
    .flatMap((e) => (typeof e === "string" && e.trim() !== "" ? [e.trim()] : []))
    .join("; ");
  const retriable = values.some((v) => NOT_RETRIABLE_AUTO_MODE_UNCHECKED.has(v))
    ? false
    : values.every((v) => v === "no_verdict")
      ? true
      : undefined;
  return {
    message: message !== "" ? message : AUTO_MODE_UNCHECKED_CODE,
    code: AUTO_MODE_UNCHECKED_CODE,
    ...(retriable !== undefined ? { retriable } : {}),
  };
}

// ─── 0.3.220 result-frame enrichment: fast mode + per-model serving identity ──
// `fast_mode_disabled_reason` (on BOTH result arms — why fast mode was blocked)
// and `ModelUsage.canonicalModel`/`provider` (the pricing-lookup identity behind
// each modelUsage key — added for billing rate-table selection) have NO core
// home: turn.done/turn.error carry no providerMetadata slot, and AgUsage is a
// closed schema (a byModel entry cannot carry identity fields). Carried
// losslessly via ONE structured ext event — `ext.anthropic.result-meta` —
// emitted immediately BEFORE the turn close so the carry lands inside the turn
// it describes (the `ext.anthropic.informational` structured-carry precedent;
// carried fields camelCased like the facet's other structured carries). A
// first-class turn-close providerMetadata slot / AgUsage identity slot is a
// spec-process decision, recorded in sdk-surface.json, not forced here.
// Absent fields ⇒ undefined (never an empty bag; pre-0.3.220 wire is
// byte-identical). Nested access is runtime-guarded like the error arm's
// `errors` guard: `isSDKMessage` validates only `subtype` on a result frame,
// and a malformed frame must not throw (SPEC §8.0).
//
// 0.3.258 bump — three more result-frame siblings join the SAME carry (one
// carrier per concept, §0.6; nothing new on the ext vocabulary):
//  - `ModelUsage.costBasis` ('list'|'managed'|'unknown', 0.3.246): which price
//    table the most recent request for this model was priced at — the third
//    leg of the per-model pricing identity beside canonicalModel/provider,
//    same overwritten-per-request lifecycle; lands inside the same identity
//    object.
//  - `user_message_uuid` (SDKResultError gained it in 0.3.258; success had it
//    since 0.3.217): the client uuid of the user message this turn answers —
//    the join key back to the send, carried top-level as `userMessageUuid`.
//  - `queued_turn_count` (both arms, 0.3.258): user-initiated sends still
//    waiting in the command queue when this result was produced — >0 means
//    another turn follows without further input. 0 is a REAL value ("none
//    pending"), so the guard is `typeof === "number"`, not truthiness.
//  - `subagent_stats` (RUNTIME-ONLY — undeclared in sdk.d.ts through 0.3.258,
//    census-caught on every 0.3.258 capture, 2026-09-02): the CLI's per-turn
//    subagent lifecycle tally {spawned, requested{background,foreground,
//    unset}, started_in_background, max_depth, spawned_by_subagents,
//    completed, failed, killed{parent,user,system}, refused{depth_limit,
//    concurrency_limit,budget}, by_type{…}}. Read through the JsonValue
//    boundary (no typed access exists) and carried WHOLE as `subagentStats`
//    — a lineage summary consumers correlating Task* frames can reconcile
//    against; a first-class subagent summary is a spec-process question.
//
// 0.3.261 bump — one more sibling on the SAME carry:
//  - `user_message_uuids` (both arms, 0.3.259): every client uuid whose prompt
//    this turn consumed, in consumption order — the members of a prompt batch
//    the host merged into one turn PLUS any queued user message folded into
//    the running turn between tool rounds, so the result copy can be LONGER
//    than the first reply frame's copy (carry both; neither is redundant).
//    Present exactly when the singular is (older producers: fall back to
//    `userMessageUuid`). Carried verbatim as `userMessageUuids` — the doc
//    invariants ("always contains user_message_uuid", "at most 64") are the
//    producer's to keep, not the facet's to validate. CONSISTENCY carry: the
//    string-prompt capture path supplies no client uuid, so no cassette has
//    ever exercised either the singular or the plural.
//
// 0.3.272 bump — three more result-frame siblings on the SAME carry:
//  - `resume_reason` (BOTH arms, 0.3.268): the result-frame leg of the
//    turn-binding family the assistant/stream arms now carry (see
//    `carryTurnBinding`) — why this turn was the AUTOMATIC re-run of a turn a
//    worker restart interrupted (the host's CLAUDE_CODE_RESUME_REASON:
//    host_draining, checkpoint_restore, container_recreated, …; else
//    'interrupted_turn'). Its sibling `user_message_uuid` names the INTERRUPTED
//    turn's own last prompt on such a re-run, so a consumer reconciling results
//    by uuid sees the SAME uuid twice; this is the field that says the second
//    one is a re-run and not a duplicate. Normalized `resumeReason`.
//  - `result_index` (BOTH arms, 0.3.268): delivery sequence of this result
//    within the run, from 0, in the order the process writes them. A
//    DELIVERY-INTEGRITY signal, not a counter: "a result whose write fails
//    still consumes its number, so a gap in a stream-json sequence means a
//    result was LOST" — a consumer can detect a dropped result it would
//    otherwise never know about. Direct sibling of `queued_turn_count` (the
//    same "what else is coming" axis), so it lands in the same carrier as
//    `resultIndex`. 0 is a REAL value (every run's first result), so the guard
//    is `typeof === "number"`, never truthiness.
//  - `local_command` (SUCCESS arm only, 0.3.268 — NO upstream doc comment;
//    disposition from a 0.3.272 CLI-bundle read, 2026-09-15): present exactly
//    on the result of a turn that ran a slash command and NEVER entered the
//    model loop. In the bundle it is written only on the `shouldQuery === false`
//    early-return branch of the result builder, from the input processor's
//    `localCommand`, and not at all when the slash command was deferred to the
//    engine (`engineDeferredSlash`). CARRIED, because its PRESENCE is the
//    consumer signal: it is what distinguishes "this turn was a local command,
//    zero model round-trips" from "this turn produced nothing" — a
//    success result with `num_turns: 0` and no assistant frames is otherwise
//    indistinguishable from an empty turn. Its VALUE, however, is deliberately
//    coarse: the CLI passes the command name through the same sanitizer its
//    analytics use (`isMcp ? "mcp" : (isBuiltIn || isBundled || isOfficial ?
//    rawName : "custom")`) and then slugifies it (lowercase, `[^a-z]+`→`_`,
//    trimmed, ≤64 chars, empty ⇒ "custom"), so a user/project/third-party
//    command reports "custom" and any MCP command reports "mcp". Carried
//    verbatim as the producer emits it — the facet never re-derives a name it
//    was not given — under the normalized name `localCommand`. Read through the
//    `unknown` boundary because it is declared on the SUCCESS arm ONLY, so the
//    union has no such property to access.
//
// 0.3.280 bump — two more result-frame siblings on the SAME carry:
//  - `api_error_code` (SUCCESS arm, CLI 2.1.280, @internal — UNDECLARED in
//    sdk.d.ts, so no typed access exists): "the api_error_code of the API error
//    that ended the turn (see SDKAssistantMessage.api_error_code): the server's
//    error.details.error_code when it is an identifier". It rides the
//    `is_error: true` success result an API-error turn ends with, and it names
//    server gate codes `SDKAssistantMessageError` flattens to 'unknown', so a
//    host can key on a new gate without a Claude Code release. Normalized
//    `apiErrorCode`; the same value is `turn.error.code` when no assistant
//    error frame preceded this result, so the result alone builds the close
//    (see the success branch in `drive()`).
//  - `startup_failure_reason` (ERROR arm only, 0.3.274): set on the zeroed
//    error_during_execution result a stream-json run writes before exiting on
//    a known startup failure — "Why Claude Code refused to start, so a host
//    can offer the fix instead of a retry". Normalized `startupFailureReason`,
//    value verbatim; it also drives `turn.error.retriable` (see
//    `startupFailureRetriable`). Read through the JSON boundary because it is
//    declared on that one arm only.
function resultMetaPayload(msg: SDKResultMsg, closesAsError: boolean): { [k: string]: JsonValue } | undefined {
  const byModel: { [k: string]: JsonValue } = {};
  const modelUsage = isJsonObject(msg.modelUsage) ? msg.modelUsage : {};
  for (const [model, mu] of Object.entries(modelUsage)) {
    // SPEC §13.7: an own `__proto__` key is dropped, never passed through.
    if (model === "__proto__" || !isJsonObject(mu)) continue;
    const identity: { [k: string]: JsonValue } = {
      ...(typeof mu["canonicalModel"] === "string" ? { canonicalModel: mu["canonicalModel"] } : {}),
      ...(typeof mu["provider"] === "string" ? { provider: mu["provider"] } : {}),
      ...(typeof mu["costBasis"] === "string" ? { costBasis: mu["costBasis"] } : {}),
    };
    if (Object.keys(identity).length > 0) byModel[model] = identity;
  }
  // Undeclared siblings are only reachable through the JSON boundary: widen to
  // `unknown` (no cast) and let the isJsonObject guard narrow.
  const raw: unknown = msg;
  // `origin` (SDKMessageOrigin, on the result arms): set on the result of a turn
  // the framework WOKE, not the user, e.g. {kind: "task-notification"} after a
  // background subagent reported (the background capture). turn.start's
  // `trigger` is a frozen enum, so it rides here verbatim.
  const origin = isJsonObject(raw) && isJsonObject(raw["origin"]) ? carryVerbatim(raw["origin"]) : undefined;
  const subagentStats =
    isJsonObject(raw) && isJsonObject(raw["subagent_stats"]) ? carryVerbatim(raw["subagent_stats"]) : undefined;
  const userMessageUuids = readUserMessageUuids(msg.user_message_uuids);
  // SUCCESS-arm-only field (0.3.268) — the union carries no such property, so
  // it is read through the same JSON boundary as `subagent_stats`, never cast.
  const localCommand =
    isJsonObject(raw) && typeof raw["local_command"] === "string" ? raw["local_command"] : undefined;
  // 0.3.280 — undeclared on both arms (`api_error_code`) / declared on the
  // ERROR arm only (`startup_failure_reason`): same JSON boundary, never cast.
  const apiErrorCode = readApiErrorCode(msg);
  const startupFailureReason = readStartupFailureReason(msg);
  // `deferred_tool_use` (SUCCESS arm, declared `SDKDeferredToolUse {id, name,
  // input}`): the tool call a host's PreToolUse `defer` decision parked, which
  // the CLI resumes later ("Deferred tool resume"). CONTENT, not telemetry:
  // the host needs it to act on the parked call. Carried WHOLE and verbatim
  // here (the `subagent_stats` precedent), and on a deferred close
  // (stop_reason "tool_deferred") the turn ALSO closes paused with an approval
  // ask for it (see the success arm, draft.5 §8.0 item 32). The live capture is
  // defer-tool-sonnet5.
  const deferredToolUse =
    isJsonObject(raw) && isJsonObject(raw["deferred_tool_use"]) ? JsonValue.parse(raw["deferred_tool_use"]) : undefined;
  // `api_error_status` (SUCCESS arm, `number | null`): the HTTP status of the
  // API error that ended the turn. It already decides `retriable` on an
  // is_error close; it is now also CARRIED verbatim, beside `apiErrorCode`, as
  // the census allowlist's "carry candidate the first time an error seed
  // surfaces it" (the api-error-auth seed: 401). Absent or null ⇒ no key.
  const apiErrorStatus =
    isJsonObject(raw) && typeof raw["api_error_status"] === "number" ? raw["api_error_status"] : undefined;
  // `stop_reason` on a result that closes as turn.error, or as turn.abort for
  // an interruption: neither has a finishReason slot (and finishReasonRaw is
  // turn.done-only), so the native value would otherwise be dropped. Carried
  // verbatim ONLY on such a close;
  // a success close keeps it on finishReason / finishReasonRaw (no duplicate).
  const stopReason =
    closesAsError && isJsonObject(raw) && typeof raw["stop_reason"] === "string" ? raw["stop_reason"] : undefined;
  const modelUsageSinceLastResult = isJsonObject(raw)
    ? readModelUsageSinceLastResult(raw["model_usage_since_last_result"])
    : undefined;
  const payload: { [k: string]: JsonValue } = {
    ...(typeof msg.fast_mode_disabled_reason === "string"
      ? { fastModeDisabledReason: msg.fast_mode_disabled_reason }
      : {}),
    ...(typeof msg.user_message_uuid === "string" ? { userMessageUuid: msg.user_message_uuid } : {}),
    ...(userMessageUuids !== undefined ? { userMessageUuids } : {}),
    ...(typeof msg.resume_reason === "string" ? { resumeReason: msg.resume_reason } : {}),
    ...(typeof msg.queued_turn_count === "number" ? { queuedTurnCount: msg.queued_turn_count } : {}),
    // 0 is the first result of EVERY run — `typeof === "number"`, not truthiness.
    ...(typeof msg.result_index === "number" ? { resultIndex: msg.result_index } : {}),
    ...(localCommand !== undefined ? { localCommand } : {}),
    ...(apiErrorCode !== undefined ? { apiErrorCode } : {}),
    ...(startupFailureReason !== undefined ? { startupFailureReason } : {}),
    ...(subagentStats !== undefined ? { subagentStats } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(deferredToolUse !== undefined ? { deferredToolUse } : {}),
    ...(apiErrorStatus !== undefined ? { apiErrorStatus } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(Object.keys(byModel).length > 0 ? { modelUsage: byModel } : {}),
    ...(modelUsageSinceLastResult !== undefined ? { modelUsageSinceLastResult } : {}),
  };
  return Object.keys(payload).length > 0 ? payload : undefined;
}

// `model_usage_since_last_result` (0.3.310; runtime-only, in no sdk.d.ts): a
// per-model map with modelUsage's members, holding what each model spent
// SINCE THE PREVIOUS RESULT of the query. The live multi-result capture
// (corpus: multi-result-haiku55) shows result 1's map equal to its modelUsage
// and result 2's equal to modelUsage₂ − modelUsage₁ for every counter.
// `usage.byModel` keeps the running totals (`cumulative: true`), so this
// per-result breakdown is carried here under `modelUsageSinceLastResult`,
// mapped the way a byModel entry is (cache-inclusive `inputTokens`, draft.5 §4)
// and flagged `cumulative: false`.
// Only numeric counters are carried, so a malformed member invents no key. A
// model is listed exactly when the frame lists it; no zero entry is made up for
// a model the frame omits. The static members (contextWindow, maxOutputTokens)
// and the serving identity (canonicalModel, provider, costBasis) are not
// repeated: the identity rides `modelUsage` above. An absent, non-object or
// empty map yields no key, so frames without it stay byte-identical.
function readModelUsageSinceLastResult(v: unknown): { [k: string]: JsonValue } | undefined {
  if (!isJsonObject(v)) return undefined;
  const out: { [k: string]: JsonValue } = {};
  for (const [model, mu] of Object.entries(v)) {
    // SPEC §13.7: an own `__proto__` key is dropped, never passed through.
    if (model === "__proto__" || !isJsonObject(mu)) continue;
    const num = (k: string): number | undefined => {
      const n = mu[k];
      return typeof n === "number" ? n : undefined;
    };
    const cacheRead = num("cacheReadInputTokens");
    const cacheWrite = num("cacheCreationInputTokens");
    const inputTokens = inclusiveInput(num("inputTokens"), cacheRead, cacheWrite);
    const outputTokens = num("outputTokens");
    const reasoningTokens = num("thinkingTokens");
    const costUsd = num("costUSD");
    const serverToolRequests = num("webSearchRequests");
    const counters: { [k: string]: JsonValue } = {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...cacheBreakdown(cacheRead, cacheWrite),
      ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(serverToolRequests !== undefined ? { serverToolRequests } : {}),
    };
    if (Object.keys(counters).length > 0) out[model] = { ...counters, cumulative: false };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// A result frame's turn usage, or undefined when the frame's usage trio is not
// the shape `mapTurnUsage` dereferences. Both result arms are
// discriminant-validated only, so every call goes through this guard (SPEC §8.0:
// a malformed frame must not throw out of push()); absent ⇒ no usage key.
// The guard covers each property `mapTurnUsage` reads unguarded: the `usage`
// object and its minimal real shape (an input or output token count, so an
// empty `usage: {}` stays "no usage" as before), the `modelUsage` object and
// each of its entries (`mapModelUsage`), and `total_cost_usd`. A count or a cost that isn't a real
// number is left out on its own (`realNumber`).
// `server_tool_use` is NOT required: `serverToolRequestCount` reads it totally,
// so a leaner producer that omits it keeps the rest of its usage.
function guardedTurnUsage(msg: SDKResultMsg): AgUsage | undefined {
  const raw: unknown = msg;
  if (!isJsonObject(raw)) return undefined;
  const rawUsage = raw["usage"];
  const rawModelUsage = raw["modelUsage"];
  return isJsonObject(rawUsage) &&
    ("input_tokens" in rawUsage || "output_tokens" in rawUsage) &&
    isJsonObject(rawModelUsage) &&
    Object.values(rawModelUsage).every(isJsonObject) &&
    "total_cost_usd" in raw
    ? mapTurnUsage(msg.usage, msg.total_cost_usd, msg.modelUsage)
    : undefined;
}

// Error subtypes that name a spent limit: the same request, sent again, meets the same limit.
const SPENT_LIMITS: ReadonlySet<string> = new Set(["error_max_turns", "error_max_budget_usd"]);

// An error result written before any model call (an unknown resume id, a startup failure): every
// counter and the cost are zero, and no model is listed.
function calledNoModel(msg: SDKResultMsg): boolean {
  const usage = guardedTurnUsage(msg);
  return usage !== undefined && usage.byModel === undefined && usage.costUsd === 0 && usage.inputTokens === 0 && usage.outputTokens === 0;
}

// ─── the stateful normalizer ──────────────────────────────────────────────────

/**
 * The schema revisions this package can emit for: what the option `target` accepts. Today that
 * is its own only. It can be read without creating a normalizer.
 *
 * @beta
 */
export const ACCEPTED_REVISIONS: readonly string[] = Object.freeze([AGJSON_VERSION]);

/** Options for {@link createClaudeNormalizer}. */
export interface ClaudeNormalizerOptions {
  /**
   * The partition-root `threadId` stamped on every entity this normalizer
   * emits (SPEC §1.2, the partition root, and §8.0 host obligation 6: the root
   * each unit carries so a key-value persistence layer can write it knowing
   * only its own id, its parent, and the partition root). The Claude Agent SDK
   * wire has no thread concept — only `session_id` — so with this option ABSENT
   * the adapter relabels `session_id` as the threadId (or, on a leading
   * tool_result frame that carries none, the turn's own id), a placeholder in
   * the same spirit as the openai/vercel facets' fixed labels. That placeholder is fine for
   * self-contained streams but LEAKS into any consumer that persists
   * events verbatim under its own thread identity (in a reference host,
   * mid-stream events carried the session id while the runtime's session records
   * carried the real thread id). A runtime that owns the real thread
   * identity should always pass it here — one id everywhere, stamped at
   * construction.
   */
  threadId?: string;
  /**
   * The stem of this invoke's POSITIONAL fallback turn ids,
   * `turn_<invokeId>_frame_<n>`, minted only for a top-level or nested turn
   * whose frame carries no usable message id or uuid (the normal path names a
   * turn by its SDK message id or frame uuid, unique by construction). A host
   * folds every invoke of a conversation into ONE Reducer, so a stem that
   * restarted with each invoke repeated those ids across invokes (§8.0 "Ids
   * across invokes"). Absent, each normalizer draws a random
   * `claude_<16 hex>` stem at most once, lazily (only when a fallback id is
   * first needed, so the common path draws no randomness), and holds it
   * OUTSIDE the atomic-push rebuild, so a rebuild reproduces it. Pass a fixed
   * value only where one invoke's output must be byte-reproducible (capture,
   * replay, tests), as vercel-ai's `invokeId`.
   */
  invokeId?: string;
  /**
   * The schema revision to emit for, when a client reads an older one: a value of
   * {@link ACCEPTED_REVISIONS}. Leave it out for this package's own schema. A value that is not
   * on the list throws an `UnsupportedRevisionError` here, not later in the stream.
   *
   * @beta
   */
  target?: string;
  /**
   * `true` lets clients read why a request or a tool call failed, in the words of Claude Code,
   * the provider or the tool. Known forms of keys, tokens and passwords are taken out; a value
   * without a known form is not found. Left out, a fixed text stands for those words and the
   * code stays. Any other value throws an `UnsupportedOptionError` here.
   *
   * @beta
   */
  carryErrorText?: boolean;
  /**
   * `true` lets clients read the messages that Claude Code writes itself for the model, such as
   * a skill's text. Left out, a client learns only that one came. Any other value throws an
   * `UnsupportedOptionError` here.
   *
   * @beta
   */
  carryAgentInstructions?: boolean;
}

/**
 * Which subagent wrote a nested frame: `subagent_type`, the name the host gave it in
 * `options.agents` (on every nested frame from 0.3.199 or earlier). The main conversation's
 * frames name no agent. The frame's `agent_id` is not used: it identifies one run, not the agent.
 */
function speakingAgent(frame: unknown): { agentName?: string } {
  if (!isJsonObject(frame) || typeof frame["parent_tool_use_id"] !== "string") return {};
  const name = frame["subagent_type"];
  return typeof name === "string" && name !== "" ? { agentName: name } : {};
}

/**
 * The `type` of the event a host pushes when `query()` threw: `{ type: CLAUDE_HOST_ERROR_TYPE,
 * code?, message }`. Write `message` yourself: every reader of the stream sees it.
 */
export const CLAUDE_HOST_ERROR_TYPE = "__host_error__";

/** 64 random bits as 16 hex chars: the default per-invoke fallback id stem
 *  (vercel-ai's mintInvokeNonce). */
function mintInvokeNonce(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The inner Claude-facet normalizer over a fresh {@link StreamAssembler}: each
 * `push(native)` validates `native` → `SDKMessage`, drives the engine via
 * primitive calls, and drains the buffered `AgEvent[]`; `flush()` closes any
 * dangling open message and drains. `createClaudeNormalizer` wraps it in core's
 * withAtomicPush. It must stay deterministic (no clock, no randomness): a
 * rebuild re-drives it from the journal. Its one invoke-unique input, the
 * fallback id stem, comes from the caller, which mints and holds it.
 */
function createInnerClaudeNormalizer(options: ClaudeNormalizerOptions, invokeStem: () => string): Normalizer {
  const a = new StreamAssembler();

  // A reference host's fold-identity check: the wire-visible `parentTurnId`
  // label passed to subagent.start/.done (`turn_${parent_tool_use_id}`) is a
  // synthetic cross-ref that was never opened as a real turn — it must stay on
  // the wire (a reference host asserts `parentTurnId === 'turn_<toolCallId>'`)
  // but must NOT be reused to route an INNER tool_result's turnId. Track the
  // REAL subagent turnId per spawning parent_tool_use_id, derived from the
  // sub-session's own assistant arm at subagent.start time, so a later inner
  // tool_result (same non-null parent_tool_use_id) can route to it instead.
  const subagentTurnByParentToolUseId = new Map<string, string>();

  // INV-TURN (SPEC:743; ruled 2026-09-23): ONE turnId names
  // exactly ONE turn. A top-level turn is `turn_` + the id of the frame that
  // OPENS it: the first assistant message's id (`m.id`, from a complete frame
  // or a stream `message_start`) in the ordinary case, or the frame's own
  // `uuid` when a notice or a result opens it (a result-only turn). The id is
  //  - unique per turn, across the invokes of a resumed session too (a resume
  //    keeps `session_id` unless `forkSession` is set, so the old
  //    `turn_${session_id}` collided across invokes; message ids never repeat);
  //  - deterministic from the wire, so the same native replays to the same ids;
  //  - known at turn.start, since the opening frame carries it;
  //  - `turn_`-prefixed.
  // Open from the first frame that needs a turn; the turn's result frame
  // (either arm) closes it and clears it, so the next frame opens a new one.
  //
  // Two guards keep an id naming ONE turn even on odd wire:
  //  - a CLOSED id is never reopened: a late frame reusing a closed turn's
  //    message id opens its turn under its own frame uuid instead;
  //  - `isSDKMessage` validates only discriminants, so a missing or non-string
  //    id/uuid falls back to a positional `turn_<stem>_frame_<n>` rather than a
  //    shared `turn_undefined`. The stem is per invoke (§8.0 ids across invokes: a bare
  //    `turn_frame_<n>` repeated across the invokes one Reducer folds), and the
  //    counter is deterministic from the wire, so an atomic-push rebuild
  //    reproduces every delivered id.
  // Nested (subagent) frames never open or name a top-level turn.
  let openTopTurnId: string | undefined;
  const closedTopTurnIds = new Set<string>();
  let framesSeen = 0;
  // For a host error (see `driveHostError`): the thread placeholder of a turn it opens, and
  // whether the last top-level turn already closed with the error the SDK is about to throw.
  let lastSessionId: string | undefined;
  let errorReported = false;
  function mintId(candidate: unknown): string | undefined {
    return typeof candidate === "string" && candidate.length > 0 ? `turn_${candidate}` : undefined;
  }
  function topTurnId(openingId: unknown, frameUuid: unknown): string {
    if (openTopTurnId === undefined) {
      const byId = mintId(openingId);
      const byUuid = mintId(frameUuid);
      openTopTurnId =
        byId !== undefined && !closedTopTurnIds.has(byId)
          ? byId
          : byUuid !== undefined && !closedTopTurnIds.has(byUuid)
            ? byUuid
            : `turn_${invokeStem()}_frame_${framesSeen}`;
    }
    return openTopTurnId;
  }
  // The turn's trigger (AgTrigger, folded onto AgTurnRecord.trigger): the CLI's
  // `user_message_uuid` echo, read ONLY from the frame that OPENS a top-level
  // turn. The three stamped openers are a stream `message_start`, a complete
  // assistant frame and a success result that opens a result-only turn; each
  // caller checks `openTopTurnId === undefined` and `parent_tool_use_id === null`
  // before it mints the turn id, and passes the result to `a.openTurn` BEFORE
  // anything else of the turn is emitted, so the turn's one turn.start carries
  // it. turn.start is never re-sent to add one: a turn opened by a notice, a
  // tool_result or an error result, and a turn whose uuid first appears on a
  // later frame, carry no trigger. An error result is never an opener here,
  // because its echo can be a client-minted queue key (sdk.d.ts 0.3.280, the
  // delivery-failure case). `kind: "user"` means a user-role send the host
  // submitted with that uuid, not human authorship; `user_message_uuids` and
  // thinking_tokens frames are never read for it.
  function openerTrigger(uuid: unknown): { trigger: AgTrigger } | undefined {
    return typeof uuid === "string" && uuid.length > 0 ? { trigger: { kind: "user", ref: uuid } } : undefined;
  }
  // Members of the current frame that could not be read (see `stringOr`). One
  // core `error` event a frame says so, with the message and code core's guard
  // uses for a frame it cannot read at all; it ends no turn.
  let unread = 0;
  /** How much of long texts may still be read in the current frame, by all that cleans a piece of it. */
  let limit = readLimit();
  /** A frame of a kind this package does not know, whole but for what its names say is an error's or a credential. It has a
   *  limit of its own: a part of it can have been read before, and would count a second time. */
  const carryUnread = (frame: unknown): JsonValue => carryVerbatim(publicNative(frame, { carryErrorText: options.carryErrorText === true, limit: readLimit() }));
  const failureWords = createFailureWords(options.carryErrorText === true, () => limit);
  const unreadable = (): void => {
    unread++;
  };
  function reportUnreadable(): void {
    if (unread === 0) return;
    unread = 0;
    a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "TypeError" });
  }
  /** The thread a turn or message belongs to. Without a readable session id: the last one seen,
   *  else the turn's own id, which a result without a session id uses too. */
  function threadOf(sessionId: unknown, turnId: string): string {
    if (options.threadId !== undefined) return options.threadId;
    if (typeof sessionId === "string") return sessionId;
    unreadable();
    return lastSessionId ?? turnId;
  }

  // The result frame closes the open turn (or, for a result-only turn, the one
  // it opens itself) and clears it. A RESULT-ONLY turn (no assistant frame,
  // notice or stream opened it: the result-only API-error path, a
  // startup-failure result, a local-command result) is OPENED here with an
  // explicit turn.start before anything else the result emits (INV-TURN,
  // SPEC:743: every turn is opened by exactly one turn.start and closed by
  // exactly one terminal; 2026-09-23). Through the B commit such a
  // turn was only closed, and reduce() minted a stub record whose threadId was
  // the turnId. An open turn already has its turn.start (openMessage).
  // `openerUuid`: the success result's `user_message_uuid`, which becomes the
  // trigger when this result OPENS its turn (see `openerTrigger`). The error
  // arm passes none.
  function closingTopTurnId(resultUuid: unknown, sessionId: string | undefined, openerUuid?: unknown): string {
    let turnId = openTopTurnId;
    if (turnId === undefined) {
      turnId = topTurnId(resultUuid, undefined);
      a.openTurn(turnId, sessionId == null ? (options.threadId ?? turnId) : threadOf(sessionId, turnId), openerTrigger(openerUuid));
    }
    openTopTurnId = undefined;
    closedTopTurnIds.add(turnId);
    return turnId;
  }
  // A NESTED (subagent) turn is one per subagent run, keyed by the spawning
  // `parent_tool_use_id`: `turn_` + that run's first nested message id. Through
  // 0.6.4 it was `turn_${session_id}` too, which merged every subagent run of a
  // session into one nested turn (and, if a subagent's frames carry the
  // parent's session_id, collided with the top-level turn itself). It must
  // never equal the synthetic `parentTurnId` label `turn_${parent_tool_use_id}`
  // (a reference host's fold-identity check), and a message id never does.
  function nestedTurnId(parentToolUseId: string, firstMessageId: unknown, frameUuid: unknown): string {
    const known = subagentTurnByParentToolUseId.get(parentToolUseId);
    if (known !== undefined && !closedRuns.has(parentToolUseId)) return known;
    // A new run, or a frame arriving for a run that already CLOSED: mint a fresh
    // id (a closed nested id is never reopened, as for top-level turns).
    const byId = mintId(firstMessageId);
    const byUuid = mintId(frameUuid);
    const minted =
      byId !== undefined && !closedNestedTurnIds.has(byId)
        ? byId
        : byUuid !== undefined && !closedNestedTurnIds.has(byUuid)
          ? byUuid
          : `turn_${invokeStem()}_frame_${framesSeen}`;
    closedRuns.delete(parentToolUseId);
    subagentTurnByParentToolUseId.set(parentToolUseId, minted);
    return minted;
  }

  // ONE subagent bracket per RUN (ruling of 2026-09-23; INV-TURN,
  // SPEC:743; SPEC:807 "subagent.done: Close the nested turn"). Through 0.7.0's
  // B commit the bracket was per MESSAGE: a run of N nested messages emitted N
  // subagent.start/subagent.done pairs on its one id, closing it N times with
  // content after the first close. The run now opens once, at its first nested
  // frame, and closes exactly once, at whichever comes first: the spawning
  // Task's tool_result (any user frame, so a subagent's own sub-run closes
  // too), the turn's result frame, or flush. Parallel Task calls give
  // OVERLAPPING runs, and the assembler's last-turn backfill is a LIFO stack
  // that out-of-order closes skew. So the facet's turn-scoped events name their
  // owner: messages and their blocks by turnId / messageId, top-level tool.done
  // by the open turn, a retraction's message.remove by the removed message's
  // own turn. What still backfills: tool.args.* and ext.* (no turnId at all).
  // A top-level tool_result with NO turn open no longer lands on a closed turn:
  // since B-resume (9c46845) it opens its own turn, named by its frame uuid (see
  // the user branch), and a nested one for a run this invoke never opened opens
  // a fresh run the same way.
  //
  // B-STRICT NESTED TERMINALS (draft.4, the nested-turn ruling,
  // 2026-09-24). A nested turn opens
  // with exactly one subagent.start and closes with exactly one turn.done |
  // turn.error | turn.abort carrying its turnId, IMMEDIATELY followed by its
  // subagent.done (a no-fold bracket close that restores the owner). The five
  // guards: the terminal carries the nested turnId; a nested turn.done uses
  // finishReason "unknown" (the SDK reports none); no nested success before the
  // framework reports the sub-run complete (the run may outlive its parent's
  // terminal); no usage on a nested terminal (the top-level turn is the
  // accounting boundary: Claude's parent cost already includes subagent spend);
  // a nested turnId never equals a top-level one (message ids / fallback ids).
  // The close, by what the framework reported (`NestedClose`):
  //  - the spawning Task's tool_result: `is_error` → turn.error; AgentOutput
  //    status "async_launched" / "remote_launched" (a BACKGROUND launch ack) →
  //    the run stays OPEN; otherwise (status "completed", or no attributable
  //    tool_use_result) the returned call is the completion report → turn.done
  //    success;
  //  - a correlated task_notification (a background run): completed → success,
  //    failed → turn.error, stopped → turn.abort;
  //  - a stashed nested API error (the assistant error frame; its live
  //    non-terminal `error` stays) wins over any of these → turn.error;
  //  - flush: a run still open closes as turn.abort{stream-truncated}, or as its
  //    stashed API error.
  // The parent's result frame no longer closes runs: a still-open run is a
  // background (or unreported) sub-run, and closing it there would report an
  // outcome the framework never gave.
  type OpenRun = { readonly turnId: string; readonly parentTurnId: string };
  type NestedClose =
    | { readonly kind: "success" }
    | { readonly kind: "error"; readonly message: string; readonly code?: string }
    | { readonly kind: "aborted"; readonly reason: string };
  const openRuns = new Map<string, OpenRun>();
  const closedRuns = new Set<string>();
  const closedNestedTurnIds = new Set<string>();
  // Nested turnId → its FIRST API error frame's close (released at run close).
  const nestedStashedErrors = new Map<string, StashedTurnError>();
  // Nested turnIds whose stashed close came from a refusal frame (see the
  // top-level `refusedTurns`): closed by the framework, the run closes as
  // turn.done{finishReason:"refusal"}; at flush it stays turn.error.
  const refusedNestedTurns = new Set<string>();
  // task_started: task_id → the spawning tool_use_id, for a task_notification
  // that carries only its task_id.
  const toolUseIdByTaskId = new Map<string, string>();
  // The ids of every Agent (or legacy Task) tool call seen in this invoke. Only
  // a result for one of these can carry an AgentOutput: a third-party tool whose
  // result happens to hold an `agentId` (a CRM, a ticketing system, any agent
  // registry) is not Anthropic's Agent run report (a review of 5e7561c).
  const agentCallIds = new Set<string>();
  function openRun(parentToolUseId: string, turnId: string, parentTurnId: string): void {
    if (openRuns.has(parentToolUseId)) return;
    openRuns.set(parentToolUseId, { turnId, parentTurnId });
    a.subagentStart(turnId, parentTurnId);
  }
  function closeRun(parentToolUseId: string, close: NestedClose, atFlush = false): void {
    const run = openRuns.get(parentToolUseId);
    if (run === undefined) return;
    // A run's message still streaming ends here, before its turn does. (No CLI labels stream
    // events with a subagent's id so far, 0.2.76 to 0.3.358; the type allows it.)
    if (pendingBySource.get(parentToolUseId)?.streamed === true) closePendingMessage(parentToolUseId, atFlush);
    openRuns.delete(parentToolUseId);
    closedRuns.add(parentToolUseId);
    closedNestedTurnIds.add(run.turnId);
    const stashed = nestedStashedErrors.get(run.turnId);
    nestedStashedErrors.delete(run.turnId);
    const refused = refusedNestedTurns.delete(run.turnId);
    if (stashed !== undefined && refused && !atFlush) {
      // A refusal frame decided this nested close, and the framework ended the
      // run: the block signal rides finishReason (as the top-level refusal
      // close), with no usage (a nested terminal carries none, SPEC §8.0 item
      // 29). At flush it stays turn.error below (INV-FLUSH).
      a.closeTurnDone(run.turnId, {
        outcome: { type: "error", message: stashed.message, code: stashed.code, retriable: stashed.retriable },
        finishReason: "refusal",
        safety: [{ category: "refusal", blocked: true }],
      });
    } else if (stashed !== undefined) {
      a.closeTurnError(run.turnId, { message: stashed.message, code: stashed.code, retriable: stashed.retriable });
    } else if (close.kind === "success") {
      a.closeTurnDone(run.turnId, { outcome: { type: "success" }, finishReason: "unknown" });
    } else if (close.kind === "error") {
      a.closeTurnError(run.turnId, { message: close.message, ...(close.code !== undefined ? { code: close.code } : {}) });
    } else {
      a.emit({ type: "turn.abort", turnId: run.turnId, reason: close.reason });
    }
    a.subagentDone(run.turnId, run.parentTurnId);
  }
  // Flush only: every run still open, innermost (latest-opened) first, as
  // INV-FLUSH orders its own closes.
  function abortOpenRuns(): void {
    for (const parentToolUseId of [...openRuns.keys()].reverse()) {
      closeRun(parentToolUseId, { kind: "aborted", reason: "stream-truncated" }, true);
    }
  }

  // Refusal-fallback retraction (§8 item 19; the 2026-07-03 SDK-bump
  // adaptation). `supersedes` / `retracted_message_uuids`
  // name PRIOR DELIVERED MESSAGES by their wire-frame `uuid` (`msg.uuid`) — a
  // DIFFERENT id space from the messageIds this facet actually emits (`m.id`
  // for an assistant frame's `message.start`, `${tool_use_id}:result` for an
  // ADOPTED tool-result frame, §8 item 15). Track uuid → the messageId(s) it
  // produced so a later retraction can translate before emitting
  // `message.remove` — "translated through the facet's uuid→messageId
  // convention" per the adaptation brief.
  const messageIdsByUuid = new Map<string, string[]>();

  // Fixture-drift ratchet (SDKPermissionDeniedMessage, "handled" via existing-
  // home mapping): live per-denial diagnostic recorded by the standalone
  // `permission_denied` frame (fires DURING the turn, before the terminal
  // result) — keyed by tool_use_id so the terminal `permission_denials[]`
  // aggregate (the ALREADY-handled `<turnId>:denials` carrier)
  // can enrich its tool.done with the actual rejection text + decision-reason
  // context, instead of emitting a SECOND tool.start/tool.done pair for the
  // same denial (a double fold).
  type LiveDenial = {
    message: string;
    decisionReasonType?: string;
    decisionReasonCode?: string;
    decisionReason?: string;
    agentId?: string;
  };
  const deniedLiveByToolUseId = new Map<string, LiveDenial>();
  // Every toolCallId that already got its FINAL tool.done in this invoke. The
  // result's permission_denials aggregate skips these: re-emitting tool.start +
  // tool.done{denied} for a call already closed is a duplicate start and a second
  // final tool.done (INV-BLOCK: the reducer parks it as a double fold).
  const closedToolCallIds = new Set<string>();
  // A tool call that a client Stop cut off WHILE IT RAN. At 0.3.319 the CLI
  // stamps its tool_result `non_execution_kind: "user-rejected"`, the stamp a
  // refusal at the permission prompt also gets, and writes the refusal text
  // with a correction appended ("this call was stopped while running, not
  // refused before it ran"). Such a call ran and may have had effects, so it
  // records `outcome: "error"` with `isError`, not "denied". "denied" stays
  // for a call kept from running. The detector reads structural signals only,
  // never the correction text:
  //  - the trigger: the CLI's top-level interrupt marker, a user frame whose
  //    one text block is "[Request interrupted by user for tool use]",
  //    arrives after the tool_result before any frame that continues the
  //    turn (`continuesTopLevelTurn`);
  //  - the decider: the turn's result signals an interruption
  //    (`resultSignalsInterruption`; a Stop during a tool says
  //    terminal_reason "aborted_tools"), and its `permission_denials`, which
  //    the SDK calls the authoritative record of refusals, does not list the
  //    call.
  // A refusal whose turn stops (a canUseTool deny with interrupt) also gets
  // the marker and an interrupted result, but its call is in
  // permission_denials, so it stays "denied". So the tool.done of a top-level
  // "user-rejected" result is HELD instead of emitted. The next frame that
  // continues the turn, other than the marker, releases it unchanged
  // ("denied"), so a turn that goes on after a refusal keeps its order. Other
  // frames (system notices, a subagent's frames, the rest of a stream already
  // open) leave it held, in either window, before or after the marker. After the marker, the turn's result
  // decides, and the tool.done is emitted from that result's push(), before
  // the denials carrier and the turn close. The "error" record keeps the
  // native content and the `_meta` toolResultMeta entry (the stamp)
  // verbatim, and takes the marker's text as `errorText`, with no
  // `errorCode`. A stream that ends while a tool.done is held emits no
  // tool.done, because a flush emits none (INV-FLUSH (3)). Instead the held
  // tool_result frame rides the `kind: "user"` frame carry, verbatim, before
  // the flush's closes, so the delivered frame is not lost. Nested results
  // are not held: they keep the stamp's outcome.
  const heldStopToolDones: Array<{ readonly fields: Parameters<StreamAssembler["toolDone"]>[0]; readonly frame: unknown }> = [];
  let heldStopMarker: string | undefined;
  function interruptForToolUseMarker(frame: unknown): string | undefined {
    if (!isJsonObject(frame) || frame["type"] !== "user" || frame["parent_tool_use_id"] !== null) return undefined;
    const message = frame["message"];
    const content = isJsonObject(message) ? message["content"] : undefined;
    if (!Array.isArray(content) || content.length !== 1) return undefined;
    const only: unknown = content[0];
    return isJsonObject(only) && only["type"] === "text" && only["text"] === INTERRUPT_FOR_TOOL_USE_MARKER
      ? INTERRUPT_FOR_TOOL_USE_MARKER
      : undefined;
  }
  // Whether `frame` continues the top-level turn: a top-level assistant
  // frame, a top-level stream_event that starts a new message
  // (`message_start`), or a top-level user frame. Such a frame releases a
  // held tool.done unchanged. Every other frame leaves it held for the turn's
  // result: a system frame, a subagent's frame, a command_lifecycle frame,
  // any other type, and the rest of a stream already open (content_block_*,
  // message_delta, message_stop), since a draining stream starts nothing. The CLI writes background-task notices (task_updated,
  // task_notification, background_tasks_changed) to the output as they
  // happen, and the Stop that cuts off a tool call also stops running
  // background tasks. So those notices can land before or after the marker,
  // and before the result.
  // Two kinds of top-level user frame do not continue it either: a replay
  // ack (`isReplay: true`, which the user branch skips), and a frame whose
  // every block is a tool_result stamped "user-rejected" with is_error. A Stop
  // that cuts off parallel calls stamps each call's result in its own frame,
  // so such a frame joins the hold (the user branch holds its tool.done too).
  // DISCLOSED: a frame mixing such a tool_result with another block releases
  // (no CLI path writes one: each cut-off call gets its own frame).
  function continuesTopLevelTurn(frame: unknown): boolean {
    if (!isJsonObject(frame)) return false;
    const type = frame["type"];
    if (type !== "assistant" && type !== "stream_event" && type !== "user") return false;
    const parent = frame["parent_tool_use_id"];
    if (parent !== null && parent !== undefined) return false;
    if (type === "stream_event") {
      const event = frame["event"];
      return isJsonObject(event) && event["type"] === "message_start";
    }
    if (type !== "user") return true;
    if (frame["isReplay"] === true) return false;
    // The user branch holds only a frame whose parent_tool_use_id is null.
    if (parent !== null) return true;
    const message = frame["message"];
    const content = isJsonObject(message) ? message["content"] : undefined;
    if (!Array.isArray(content) || content.length === 0) return true;
    const kinds = readNonExecutionKinds(frame);
    for (const block of content) {
      if (!isJsonObject(block) || block["type"] !== "tool_result" || block["is_error"] !== true) return true;
      const id = block["tool_use_id"];
      if (typeof id !== "string" || kinds.get(id) !== "user-rejected") return true;
    }
    return false;
  }
  // Release every held tool.done: as an interrupted call when the marker was
  // seen and `result` (the turn's result frame, either arm) signals an
  // interruption without listing the call in permission_denials; otherwise
  // unchanged.
  function releaseHeldToolDones(result?: unknown): void {
    if (heldStopToolDones.length === 0) return;
    const held = heldStopToolDones.splice(0);
    const marker = heldStopMarker;
    heldStopMarker = undefined;
    // The marker's text when this result decides "stopped while running".
    const stopMarker = result !== undefined && resultSignalsInterruption(result) ? marker : undefined;
    const listed = new Set<string>();
    const denials = isJsonObject(result) ? result["permission_denials"] : undefined;
    if (Array.isArray(denials)) {
      for (const d of denials) if (isJsonObject(d) && typeof d["tool_use_id"] === "string") listed.add(d["tool_use_id"]);
    }
    for (const { fields } of held) {
      if (stopMarker !== undefined && !listed.has(fields.toolCallId)) {
        a.toolDone({ ...fields, outcome: "error", isError: true, errorText: stopMarker });
      } else {
        a.toolDone(fields);
      }
    }
  }
  // SDK message id → the `diagnostics` value already carried for it (see the
  // assistant branch): one carry per response, not one per frame.
  const diagnosticsCarried = new Map<string, string>();
  // Top-level turnId → the closing response's non-null stop_details (credit
  // tokens stripped) and the message it describes, emitted on that turn's turn.done.
  const stopDetailsByTurn = new Map<string, { readonly messageId: string; readonly value: JsonValue }>();

  // The live denial's diagnostic fields, camelCased — the record under
  // PERMISSION_DENIED_META_KEY on the denied call's tool.done `_meta` (the
  // enriched `<turnId>:denials` carrier, or the tool_result that closes the
  // call). undefined when the live frame carried none of them (no empty record).
  function liveDenialMeta(live: LiveDenial | undefined): { [k: string]: JsonValue } | undefined {
    if (
      live === undefined ||
      (live.decisionReasonType === undefined &&
        live.decisionReasonCode === undefined &&
        live.decisionReason === undefined &&
        live.agentId === undefined)
    ) {
      return undefined;
    }
    return {
      ...(live.decisionReasonType !== undefined ? { decisionReasonType: live.decisionReasonType } : {}),
      ...(live.decisionReasonCode !== undefined ? { decisionReasonCode: live.decisionReasonCode } : {}),
      ...(live.decisionReason !== undefined ? { decisionReason: live.decisionReason } : {}),
      ...(live.agentId !== undefined ? { agentId: live.agentId } : {}),
    };
  }

  // Since 0.6.3: the turn.error close an API-error assistant frame
  // (`error` set) decided for its turn, STASHED until the turn's result frame
  // (the vercel facet's `stashedError` pattern). An API-error turn reaches this
  // facet as TWO frames: the synthetic assistant message carrying `error`, and
  // then the turn's result, `subtype: "success"` with `is_error: true` ("with
  // is_error true, the error text when the turn ended on an API error").
  // Closing at the assistant frame lost the turn's usage: only the result
  // carries `usage` / `total_cost_usd` / `modelUsage`, so a long agentic turn
  // failing on its Nth round dropped the cost of every earlier round from the
  // fold. So the assistant branch stashes {message, code, retriable} here, and
  // the turn is closed exactly ONCE (INV-TURN):
  //  - by its result frame, EITHER arm, as turn.error with the stashed fields
  //    plus the usage mapped from that result (`mapTurnUsage`, the success
  //    close's mapping) — never as a turn.done (reduce() keeps the LAST
  //    outcome, so the old turn.error → turn.done pair folded an API-error turn
  //    as a success), never as a second turn.error;
  //  - or, if the stream ends before any result frame, by `flush()`, with the
  //    stashed fields and no usage — never degraded to INV-FLUSH's
  //    engine-synthesized turn.abort.
  // The FIRST error frame's fields win: a later error frame on the same turn
  // leaves the stash alone. EVERY result frame consumes the entry, whichever
  // arm it is. Since the per-turn ids (INV-TURN, 2026-09-23) an entry can only
  // be its own turn's, so a stale one can no longer leak into the next turn.
  type StashedTurnError = { readonly message: string; readonly code: string; readonly retriable: boolean };
  const stashedTurnErrors = new Map<string, StashedTurnError>();
  // Top-level turnIds whose stashed close came from a refusal frame: an
  // assistant error frame whose message.stop_reason is "refusal". CLI 2.1.280
  // sends a refusal it does not retry as such a frame (error
  // "invalid_request"), then a result with is_error true. Its result closes
  // the turn as turn.done{outcome error, finishReason "refusal", safety}, so
  // the block signal reaches the fold (SPEC §4); a flush with no result keeps
  // the stashed turn.error (INV-TURN lists the flush closes).
  const refusedTurns = new Set<string>();

  /** Remove and return the stashed error close for `turnId`, if any. */
  function takeStashedTurnError(turnId: string): StashedTurnError | undefined {
    const stashed = stashedTurnErrors.get(turnId);
    stashedTurnErrors.delete(turnId);
    return stashed;
  }

  // The close of a turn whose result frame signals an interruption (SPEC §8.0
  // item 17; see `resultSignalsInterruption`), on either result arm. First the
  // result-meta carry, as before every close. turn.abort has no finishReason
  // slot, so it is built as for an error close and stop_reason rides it. Then
  // exactly one turn.abort{reason:"cancelled"}: "cancelled" is the value the
  // ADK client-abort close uses (§8.0 item 35) and the state the CLI's own
  // command_lifecycle frame reports for the interrupted command. The flag
  // branches use the same value: they have no captured emission yet, and one
  // value keeps one consumer branch for "the turn was stopped before it
  // finished".
  //
  // turn.abort has no code or message, so the cause rides result-meta, on this
  // close only: `terminalReason` (the result's terminal_reason, a string,
  // verbatim), plus `stoppedByPermissionCheck` / `interruptedByShutdown` when the
  // result carries them as booleans, verbatim. Every other close's result-meta
  // is unchanged. The `errors` text an error-arm result carries (through
  // 0.12.11 / 1.0.0-rc.7 it was turn.error's message) is not carried.
  function closeInterruptedTurn(turnId: string, msg: SDKResultMsg): void {
    const raw: unknown = msg;
    const terminalReason = isJsonObject(raw) ? raw["terminal_reason"] : undefined;
    const byPermission = isJsonObject(raw) ? raw["stopped_by_permission_check"] : undefined;
    const byShutdown = isJsonObject(raw) ? raw["interrupted_by_shutdown"] : undefined;
    const resultMeta: { [k: string]: JsonValue } = {
      ...resultMetaPayload(msg, true),
      ...(typeof terminalReason === "string" ? { terminalReason } : {}),
      ...(typeof byPermission === "boolean" ? { stoppedByPermissionCheck: byPermission } : {}),
      ...(typeof byShutdown === "boolean" ? { interruptedByShutdown: byShutdown } : {}),
    };
    if (Object.keys(resultMeta).length > 0) {
      a.emitExt("anthropic", "result-meta", resultMeta);
    }
    a.emit({ type: "turn.abort", turnId, reason: "cancelled" });
  }

  // INV-MSG — ONE message id ⇒ ONE message lifecycle.
  //
  // The Claude Agent SDK splits ONE API assistant message across MULTIPLE
  // `assistant` frames whenever it has several content blocks: the thinking
  // block arrives as its own complete frame, the tool_use block as a SECOND
  // complete frame carrying the SAME `message.id`. Opening and sealing per
  // FRAME therefore re-opened an id the consumer had already sealed — and
  // INV-MSG forbids exactly that: `reduce()` refuses a sealed message as an
  // attach target, sets `needsResync`, and DISCARDS the rest of the turn (a
  // production capture parked at the turn's first tool.start, seq 8 of 65;
  // this repo's own `corpus/app-update-sonnet5` cassette parks the same way).
  //
  // So the close is DEFERRED: the frame's blocks are emitted, and the message
  // stays open until something that actually binds to the fold arrives — the
  // next message, a tool_result, a turn close, or `flush()`. A following frame
  // with the same id then simply continues the open message. Pure `ext.*`
  // carries deliberately do NOT close it: a hook/task/telemetry frame can land
  // between two frames of one message and must never split it.
  //
  // Emission order is otherwise unchanged from the per-frame shape: for every
  // stream that was already correct (one frame per id), the events and their
  // order are byte-identical.
  type PendingMessage = {
    /** The SDK's own `message.id` — the continuation key. */
    readonly sdkId: string;
    /** The id actually emitted (`sdkId`, or a derived carrier — see below). */
    readonly emittedId: string;
    readonly turnId: string;
    /** Set iff this is a NESTED (subagent) message: the run's synthetic parent label (continuation test). */
    readonly parentTurnId: string | undefined;
    /** Content-block index to resume at, so a second frame's block never collides with the first's. */
    blockIndex: number;
    /** Last frame's usage — the SDK repeats message-level usage per frame, so latest wins. */
    usage: AgUsage | undefined;
    /**
     * workspace#7 — true iff this lifecycle was opened by `stream_event`
     * partials. With partials on, the SDK emits BOTH the stream_events AND the
     * complete assistant frame(s); a streamed lifecycle already emitted every
     * block incrementally, so each complete same-id frame that joins it is
     * content-SUPPRESSED while still driving usage / uuid / error / retraction
     * bookkeeping (the reducer state after partials + suppressed-complete
     * equals the complete-only state).
     */
    streamed: boolean;
    /** The stream's message_stop arrived. The seal stays deferred (a complete frame may follow),
     *  but another source's frame may now seal the message: nothing of it is still streaming. */
    stopped: boolean;
    /** workspace#7 — open streaming block state by content `index` (streamed lifecycles only). */
    readonly streamBlocks: Map<number, StreamBlockState>;
    /** workspace#7 — `ttft_ms` carried at most once per message (message.metadata). */
    ttftCarried: boolean;
    /**
     * draft.4 `phase`: how many of this lifecycle's blocks earlier COMPLETE
     * frames already covered. A frame's blocks are the next ones after these,
     * so its frame-local index `i` names stream block `framedThrough + i`.
     */
    framedThrough: number;
    /**
     * The TURN-BINDING FAMILY, carried at most once per message, whichever
     * channel delivers it first: the stream arm's message.metadata carry
     * (`carryTurnBinding`, the first non-ping stream event) or the complete
     * arm's first-block wrapper carry (the SDK stamps the turn's FIRST reply
     * frame only; with partials the stamp normally rides the stream instead).
     *
     * 0.3.258 — `user_message_uuid` opened the family.
     * 0.3.261 — the plural `user_message_uuids` (0.3.259) joined the SAME single
     * emission under the SAME flag.
     * 0.3.272 — `resume_reason` (0.3.268) joins it too. The upstream 0.3.269
     * entry changes all THREE under ONE rule ("stamped on a turn's first
     * complete assistant message as well as its first stream event when partial
     * messages are on"), so they are one family with one flag — a field written
     * outside this guard would double-emit `message.metadata` on a streamed
     * lifecycle (the stream arm carries, then the content-suppressed complete
     * frame carries again).
     */
    turnBindingCarried: boolean;
    /**
     * draft.5 §4: the latest NATIVE input trio (Anthropic's cache-exclusive
     * `input_tokens` and the two cache counters, field-wise latest wins across
     * message_start, complete frames and message_delta), from which the
     * cache-inclusive `usage.inputTokens` is derived, so a partial update never
     * needs a subtraction.
     */
    rawInput: { input?: number; cacheRead?: number; cacheWrite?: number };
    /**
     * True once a stream `message_delta` usage merged. Without one (no partial
     * messages), an assistant frame's `output_tokens` is the SDK's placeholder
     * for a count it reports on the result, so the seal omits `outputTokens`
     * (draft.5 §8.0 item 4) and keeps the input and cache fields.
     */
    usageDelta: boolean;
    /**
     * True when the latest `message_start` of this lifecycle said the CLI applied the
     * summarized thinking display (`thinking_display: "summarized"`, see
     * `readThinkingSummarized`). Its streamed thinking blocks then open with
     * `reasoning.start.mode: "summarized"`.
     */
    thinkingSummarized: boolean;
  };
  // workspace#7 — per-block accumulation between content_block_start and its
  // content_block_stop. `emitted` marks blocks that arrive complete inside the
  // start frame (server-tool results etc.) and were mapped there, so the stop
  // is clean punctuation.
  type StreamBlockState =
    | { kind: "text"; id: string; citations: AgCitation[] }
    | {
        kind: "reasoning";
        id: string;
        signature: string;
        redacted: string | undefined;
        // draft.4 `phase` (§8.0 item 27): whether any non-empty thinking text
        // streamed, and whether the complete frame listed this block in
        // `narration_block_indexes` while it was still open.
        hasText: boolean;
        narration: boolean;
      }
    | { kind: "tool"; toolCallId: string; json: string; startInput: JsonValue; wireInput?: JsonValue; incomplete?: true; frameInput?: JsonValue }
    | { kind: "compaction"; content: string | null; encrypted: string | null }
    | { kind: "emitted" }
    // The start had no readable call id or name: the complete frame, if it is
    // readable, brings the block.
    | { kind: "unreadable" };
  // One slot per SOURCE: the main conversation (null) and each subagent run (its
  // `parent_tool_use_id`). A subagent's frames arrive while the main answer is
  // still streaming (a background run, live at 0.3.348), and stream events name
  // no message, only their source. With one shared slot a subagent frame sealed
  // the streaming message: its later deltas had nothing to join, and its complete
  // frame opened a `:cont:` copy that repeated the text and started the same tool
  // call twice, which parks the fold. Messages of different turns may be open
  // together (SPEC §4, Per-turn routing). Insertion order is open order.
  const pendingBySource = new Map<string | null, PendingMessage>();
  // How many lifecycles each SDK message id has already opened. A same-id frame
  // arriving after its lifecycle closed (a fold-binding frame landed between two
  // frames of one message) can NEVER re-open the sealed id, so its blocks ride a
  // derived carrier id instead — the facet's established derived-id convention
  // (cf. `<turnId>:denials`, `<toolCallId>:result`). Nothing is fabricated: the
  // blocks, their order and their content are the SDK's own.
  const lifecyclesBySdkId = new Map<string, number>();

  /** Seal the deferred message of one source, if one is open (a run's bracket closes separately;
   *  see `openRun`). `atFlush`: the stream ENDED here, so open stream blocks close without minting
   *  content (INV-FLUSH (3), draft.4; see `finalizeStreamBlock`). */
  function closePendingMessage(source: string | null, atFlush = false): void {
    const p = pendingBySource.get(source);
    if (p === undefined) return;
    pendingBySource.delete(source);
    // workspace#7: a stream interrupted mid-block (abort / flush / a binding
    // frame racing the stop) leaves open stream blocks — finalize each in
    // index order (the same emission its content_block_stop would have
    // produced) so no lifecycle dangles under the seal.
    if (p.streamBlocks.size > 0) {
      for (const idx of [...p.streamBlocks.keys()].sort((x, y) => x - y)) {
        finalizeStreamBlock(p, idx, atFlush);
      }
    }
    a.closeMessage(p.emittedId, p.usage !== undefined && !p.usageDelta ? withoutOutputTokens(p.usage) : p.usage);
    // The subagent bracket is per RUN now (see `openRun`), so sealing a nested
    // message no longer closes its nested turn.
  }

  /** Seal every message built from complete frames, whose native boundary is any next frame. A
   *  STREAMED one ends with its own source's next message, that source's close, or flush. */
  function closeUnstreamedMessages(): void {
    for (const [source, p] of [...pendingBySource]) if (!p.streamed) closePendingMessage(source);
  }
  /** A new message of `source` opens: seal its predecessor, and every other source's message
   *  that is not in the middle of its stream. */
  function closeForNewMessage(source: string | null): void {
    for (const [other, p] of [...pendingBySource]) {
      if (other === source || !p.streamed || p.stopped) closePendingMessage(other);
    }
  }

  // ─── workspace#7: stream_event mapping helpers ──────────────────────────────

  // Unmappable stream frames — an orphan delta after a fold-binding frame
  // sealed its message, a future event/delta type, a kind-mismatched delta —
  // ride the uniform lossless carry (`kind` is the frame's own discriminant,
  // per the ext.anthropic.frame convention). Nothing is silently dropped.
  function carryStreamFrame(msg: SDKPartial, unknown = !STREAM_EVENTS.has(msg.event.type)): void {
    a.emitExt("anthropic", "frame", { kind: "stream_event", frame: unknown ? carryUnread(msg) : carryVerbatim(msg) });
  }

  // `ttft_ms` (time to first token, on the partial envelope) has no core home —
  // it rides the message.metadata merge channel, wire name verbatim (the
  // wrapper-carry precedent above), at most once per message.
  function carryTtft(msg: SDKPartial, p: PendingMessage): void {
    if (msg.ttft_ms === undefined || p.ttftCarried) return;
    p.ttftCarried = true;
    a.emit({ type: "message.metadata", messageId: p.emittedId, metadata: { ttft_ms: msg.ttft_ms } });
  }

  // The TURN-BINDING FAMILY on the partial envelope — what binds this reply
  // stream to the send it answers, before the result arrives. Same channel and
  // same once-per-message rule as `ttft_ms` above (message.metadata, wire names
  // verbatim); the flag is shared with the complete arm's wrapper carry so the
  // two channels never double-carry one message.
  //  - `user_message_uuid` (0.3.258): the client uuid of the user message this
  //    turn answers, stamped on the turn's FIRST non-ping stream event.
  //  - `user_message_uuids` (0.3.259): every client uuid of the prompt batch
  //    this turn answers, "present exactly when the singular is" — shape-guarded
  //    (`readUserMessageUuids`).
  //  - `resume_reason` (0.3.268): why this frame's turn is the AUTOMATIC re-run
  //    of a turn a worker restart interrupted — the host's
  //    CLAUDE_CODE_RESUME_REASON (host_draining, checkpoint_restore,
  //    container_recreated, …) or else 'interrupted_turn'. Not a separate
  //    concept from the uuids but the third leg of the same binding: on such a
  //    re-run `user_message_uuid` names the INTERRUPTED turn's own last prompt,
  //    and `resume_reason` is what tells the re-run's first reply apart from the
  //    interrupted attempt's. 0.3.269 stamps all three on the SAME frames under
  //    ONE rule, so they share ONE guard and ONE emission.
  // Either member alone still triggers the carry — the "exactly when" /
  // "same frames as" invariants are the producer's, not preconditions here.
  function carryTurnBinding(msg: SDKPartial, p: PendingMessage): void {
    if (p.turnBindingCarried) return;
    const uuid = typeof msg.user_message_uuid === "string" ? msg.user_message_uuid : undefined;
    const uuids = readUserMessageUuids(msg.user_message_uuids);
    const resumeReason = typeof msg.resume_reason === "string" ? msg.resume_reason : undefined;
    if (uuid === undefined && uuids === undefined && resumeReason === undefined) return;
    p.turnBindingCarried = true;
    a.emit({
      type: "message.metadata",
      messageId: p.emittedId,
      metadata: {
        ...(uuid !== undefined ? { user_message_uuid: uuid } : {}),
        ...(uuids !== undefined ? { user_message_uuids: uuids } : {}),
        ...(resumeReason !== undefined ? { resume_reason: resumeReason } : {}),
      },
    });
  }

  // Emit what the block's content_block_stop produces — text.end (with the
  // streamed-citations carrier), reasoning.end + the replay-load-bearing opaque
  // (same end-then-opaque order as the complete arm), the MANDATORY
  // tool.args.assembled (spec §4/§8.1), or the buffered compaction block.
  // `atFlush` (INV-FLUSH (3), draft.4; the fold/flush ruling, "snapshot
  // fold + honest flush; opaque at flush forbidden"): the
  // stream ENDED with this block open, so the close lands NO new content. The
  // lifecycle closes stay (text.end with its already-received citations,
  // reasoning.end), and the block's scratch is DROPPED: no tool.args.assembled
  // (it is authoritative, and a truncated partial_json would mint an input the
  // model never finished), no reasoning.opaque (a signature is replay-load-
  // bearing, and the turn is aborted anyway), no compaction content.block, and
  // no `phase` on reasoning.end. A binding frame that seals the message
  // mid-stream (not a flush) still finalizes as its content_block_stop would.
  function finalizeStreamBlock(p: PendingMessage, index: number, atFlush = false): void {
    const b = p.streamBlocks.get(index);
    if (b === undefined) return;
    p.streamBlocks.delete(index);
    const messageId = p.emittedId;
    if (atFlush) {
      if (b.kind === "text") a.textEnd(b.id, messageId, b.citations.length > 0 ? { citations: b.citations } : undefined);
      else if (b.kind === "reasoning") a.reasoningEnd(b.id, messageId, undefined);
      return;
    }
    switch (b.kind) {
      case "text":
        a.textEnd(b.id, messageId, b.citations.length > 0 ? { citations: b.citations } : undefined);
        return;
      case "reasoning":
        // draft.4 `phase` for a STREAMED narration block: known only once the
        // complete frame arrived (after the start), so it rides reasoning.end
        // (§5 phase timing), and only if the block's text is non-empty
        // (§8.0 item 27). Never a post-seal event.
        a.reasoningEnd(b.id, messageId, b.narration && b.hasText ? { phase: "interim" } : undefined);
        if (b.redacted !== undefined) {
          a.reasoningOpaque(b.id, messageId, { kind: "redacted", value: b.redacted, provider: "anthropic" });
        } else if (b.signature.length > 0) {
          a.reasoningOpaque(b.id, messageId, { kind: "signature", value: b.signature, provider: "anthropic" });
        }
        return;
      case "tool": {
        // The accumulated partial_json is authoritative; a truncated
        // (unparseable) accumulation falls back to the start block's own input —
        // the partial string itself already rode the args deltas losslessly.
        let input: JsonValue = b.startInput;
        if (b.incomplete === true) {
          // A piece of the arguments could not be read, so the pieces do not
          // give the input; the complete frame has it.
          input = b.frameInput ?? b.startInput;
        } else if (b.json.length > 0) {
          try {
            // The parsed string is vendor data that push()'s native read never
            // saw, so it is bounded here as every native payload is: a node past
            // JSON_SAFE_MAX_DEPTH becomes core's max-depth mark, and the event
            // stays inside AG_EVENT_MAX_DEPTH.
            input = JsonValue.parse(toJsonValueSafe(JSON.parse(b.json)));
          } catch {
            input = b.startInput;
          }
        }
        // The stream's input IS the API's own (partial_json), so the wire input
        // is carried only if it still differs from it (see wireInputFor).
        a.toolArgsAssembled(
          b.toolCallId,
          input,
          wireInputFields(b.wireInput !== undefined && !jsonEqual(b.wireInput, input) ? b.wireInput : undefined),
        );
        return;
      }
      case "compaction":
        // Same shape the complete arm's compaction case produces.
        a.contentBlock(messageId, {
          type: "compaction",
          text: b.content ?? undefined,
          opaque:
            b.encrypted !== null
              ? { kind: "ciphertext", value: b.encrypted, provider: "anthropic" }
              : undefined,
          provider: "anthropic",
        });
        return;
      case "emitted":
      case "unreadable":
        return;
    }
  }

  // The stream arm proper. Partials map onto the SAME lifecycles the complete
  // arm produces: message_start opens the SAME PendingMessage the complete
  // frame later joins (the split-frame continuation test), and block ids reuse the
  // stream's own content `index` — which equals the complete arm's cross-frame
  // `blockIndex` arithmetic, so ids are identical either way.
  function driveStreamEvent(msg: SDKPartial): void {
    const ev = msg.event;

    if (ev.type === "message_start") {
      const m = ev.message;
      if (typeof m.id !== "string") {
        // No id to open the message under. Its complete frame, which has its
        // own id, opens it with the whole content.
        unreadable();
        closeForNewMessage(msg.parent_tool_use_id);
        return;
      }
      // Read BEFORE topTurnId mints: does this frame OPEN a top-level turn?
      const opensTopTurn = msg.parent_tool_use_id === null && openTopTurnId === undefined;
      const turnId =
        msg.parent_tool_use_id !== null
          ? nestedTurnId(msg.parent_tool_use_id, m.id, msg.uuid)
          : topTurnId(m.id, msg.uuid);
      const parentTurnId =
        msg.parent_tool_use_id !== null ? `turn_${msg.parent_tool_use_id}` : undefined;
      const source = msg.parent_tool_use_id;
      const pending = pendingBySource.get(source);
      // Same continuation test as the complete arm: a message_start naming the
      // message already open just joins it (and marks it streamed).
      const continued: PendingMessage | undefined =
        pending !== undefined && pending.sdkId === m.id && pending.turnId === turnId ? pending : undefined;
      if (continued !== undefined) {
        continued.streamed = true;
        continued.stopped = false;
        // The joining message_start decides, as an opening one does.
        continued.thinkingSummarized = readThinkingSummarized(msg);
        carryTtft(msg, continued);
        carryTurnBinding(msg, continued);
        return;
      }
      closeForNewMessage(source);
      // Open exactly as the complete arm would — same subagent seeding, same
      // lifecycle counter, same emittedId derivation — so the complete frame
      // that follows JOINS this lifecycle and is content-suppressed.
      if (parentTurnId !== undefined && msg.parent_tool_use_id !== null) {
        openRun(msg.parent_tool_use_id, turnId, parentTurnId);
      }
      const lifecycle = lifecyclesBySdkId.get(m.id) ?? 0;
      lifecyclesBySdkId.set(m.id, lifecycle + 1);
      const open: PendingMessage = {
        sdkId: m.id,
        emittedId: lifecycle === 0 ? m.id : `${m.id}:cont:${lifecycle}`,
        turnId,
        parentTurnId,
        blockIndex: 0,
        usage: mapMessageUsage(m.usage),
        rawInput: nativeInput({}, m.usage),
        usageDelta: false,
        streamed: true,
        stopped: false,
        streamBlocks: new Map(),
        ttftCarried: false,
        framedThrough: 0,
        turnBindingCarried: false,
        thinkingSummarized: readThinkingSummarized(msg),
      };
      pendingBySource.set(source, open);
      // The turn's trigger rides its turn.start, so the turn opens explicitly
      // before openMessage would synthesize a trigger-less one.
      const trigger = opensTopTurn ? openerTrigger(msg.user_message_uuid) : undefined;
      if (trigger !== undefined) a.openTurn(turnId, threadOf(msg.session_id, turnId), trigger);
      a.openMessage({
        id: open.emittedId,
        role: "assistant",
        turnId,
        threadId: threadOf(msg.session_id, turnId),
        ...speakingAgent(msg),
        model: stringOr(m.model, unreadable),
      });
      // NOT registered in messageIdsByUuid: retractions name DELIVERED messages
      // (assistant / adopted tool-result frames) — the complete frame that joins
      // this lifecycle registers its own uuid as before.
      carryTtft(msg, open);
      carryTurnBinding(msg, open);
      return;
    }

    if (ev.type === "message_stop") {
      // The seal stays DEFERRED (INV-MSG) while the lifecycle is
      // open: the complete assistant frame for this id follows and joins it,
      // and tool_results may still bind. And when the lifecycle is ALREADY
      // sealed — the live wire delivers the tool_result BEFORE the tool-round
      // message's own message_stop (observed in corpus/partials-sonnet5), so
      // the binding frame seals first on EVERY tool round — the frame is still
      // pure punctuation ({type:"message_stop"} carries no content): a no-op
      // either way, never an ext carry.
      const pending = pendingBySource.get(msg.parent_tool_use_id);
      if (pending !== undefined && pending.streamed) {
        pending.stopped = true;
        carryTtft(msg, pending);
        carryTurnBinding(msg, pending);
      }
      return;
    }

    // Every other stream event belongs to its source's open STREAMED lifecycle — stream
    // frames carry no message id of their own. Without one (its message_start
    // was never observed, or a binding frame already sealed it), the frame is
    // unmappable → lossless carry.
    const p = pendingBySource.get(msg.parent_tool_use_id);
    if (p === undefined || !p.streamed) {
      carryStreamFrame(msg);
      return;
    }
    carryTtft(msg, p);
    carryTurnBinding(msg, p);

    if (ev.type === "content_block_start") {
      // Blocks come in order, so one without a readable index is the next.
      if (typeof ev.index !== "number") unreadable();
      const index = typeof ev.index === "number" ? ev.index : p.blockIndex;
      const block: StreamContentBlock = ev.content_block;
      const messageId = p.emittedId;
      // A start re-using an open index: finalize the stale block first (graceful).
      if (p.streamBlocks.has(index)) finalizeStreamBlock(p, index);
      p.blockIndex = Math.max(p.blockIndex, index + 1);
      switch (block.type) {
        case "text": {
          const id = `${messageId}:text:${index}`;
          a.textStart(id, messageId);
          p.streamBlocks.set(index, { kind: "text", id, citations: [] });
          return;
        }
        case "thinking": {
          const id = `${messageId}:reasoning:${index}`;
          a.reasoningStart(id, messageId, p.thinkingSummarized ? { mode: "summarized" } : undefined);
          p.streamBlocks.set(index, {
            kind: "reasoning",
            id,
            signature: stringOr(block.signature ?? undefined, unreadable) ?? "",
            redacted: undefined,
            hasText: false,
            narration: false,
          });
          return;
        }
        case "redacted_thinking": {
          // Arrives complete (never delta'd); end + the redacted opaque land at stop.
          const id = `${messageId}:reasoning:${index}`;
          a.reasoningStart(id, messageId);
          p.streamBlocks.set(index, { kind: "reasoning", id, signature: "", redacted: stringOr(block.data, unreadable), hasText: false, narration: false });
          return;
        }
        case "tool_use":
        case "server_tool_use":
        case "mcp_tool_use": {
          if (typeof block.id !== "string" || typeof block.name !== "string") {
            unreadable();
            p.streamBlocks.set(index, { kind: "unreadable" });
            return;
          }
          // Same providerExecuted derivation as the complete arm. Args stream
          // via input_json_delta; the start's own `input` (normally `{}`) is
          // the assembled fallback for a delta-less stream.
          const providerExecuted: boolean | undefined =
            block.type === "server_tool_use"
              ? true
              : "caller" in block && block.caller !== undefined
                ? block.caller.type !== "direct"
                : undefined;
          a.toolStart({
            toolCallId: block.id,
            name: block.name,
            serverName: block.type === "mcp_tool_use" ? stringOr(block.server_name, unreadable) : undefined,
            index,
            messageId,
            providerExecuted,
          });
          p.streamBlocks.set(index, {
            kind: "tool",
            toolCallId: block.id,
            json: "",
            startInput: JsonValue.parse(block.input),
          });
          return;
        }
        case "compaction": {
          // Buffered — content/encrypted_content accumulate via compaction_delta;
          // ONE content.block at stop, matching the complete arm's shape.
          p.streamBlocks.set(index, {
            kind: "compaction",
            content: stringOr(block.content ?? undefined, unreadable) ?? null,
            encrypted: stringOr(block.encrypted_content ?? undefined, unreadable) ?? null,
          });
          return;
        }
        case "mcp_tool_result": {
          if (typeof block.tool_use_id !== "string") {
            unreadable();
            p.streamBlocks.set(index, { kind: "unreadable" });
            return;
          }
          // Arrives complete inside the start frame — same tool.done mapping as
          // the complete arm's mcp_tool_result case.
          const outcome: ToolOutcome = block.is_error ? "error" : "ok";
          closedToolCallIds.add(block.tool_use_id);
          a.toolDone({
            toolCallId: block.tool_use_id,
            content: toolResultContentToAgBlocks(block.content, unreadable),
            outcome,
            isError: booleanOr(block.is_error, unreadable),
            messageId,
          });
          p.streamBlocks.set(index, { kind: "emitted" });
          return;
        }
        default: {
          // Rich server-tool-result / container blocks arrive complete — same
          // provider-raw pass-through as the complete arm's default case.
          a.contentBlock(messageId, {
            type: "provider-raw",
            vendor: "anthropic",
            raw: carryVerbatim(block),
          });
          p.streamBlocks.set(index, { kind: "emitted" });
          return;
        }
      }
    }

    if (ev.type === "content_block_delta") {
      const b = p.streamBlocks.get(ev.index);
      if (b === undefined) {
        carryStreamFrame(msg);
        return;
      }
      const d = ev.delta;
      const messageId = p.emittedId;
      // The block's start reported it, and its complete frame brings it whole.
      if (b.kind === "unreadable") return;
      if (d.type === "text_delta" && b.kind === "text") {
        if (typeof d.text === "string") a.textDelta(b.id, messageId, d.text);
        else unreadable();
        return;
      }
      if (d.type === "thinking_delta" && b.kind === "reasoning") {
        if (typeof d.thinking !== "string") {
          unreadable();
          return;
        }
        if (d.thinking.length > 0) b.hasText = true;
        // Claude Code stamps `estimated_tokens` (number | null; declared on
        // BetaThinkingDelta only by newer @anthropic-ai/sdk versions) on each
        // thinking_delta. Under
        // Fable 5.1's default `display: omitted` the `thinking` text is '' and
        // that estimate is the delta's entire payload — carried verbatim (wire
        // name kept; null kept: "no estimate yet" is a real value). Absent key ⇒
        // no bag, byte-identical.
        //
        // Since 2026-09-23: it rides the delta's host-only `_meta`, not
        // `providerMetadata`. The latter is REPLAY-LOAD-BEARING (SPEC §12: values
        // that must round-trip to the provider), and the Messages API never
        // consumes this CLI estimate. Consequence: `reduce()` folds `_meta` only
        // on start events, so the estimate is now LIVE-ONLY (it used to fold
        // last-value-wins onto the reasoning block) — the same standing as its
        // `system/thinking_tokens` twin, which rides `ext.anthropic.frame`. No
        // consumer read the folded value (both reference consumers checked).
        // `reasoningDelta`'s sugar has no `_meta` option; `a.emit()` is the base
        // primitive (the reasoning.start precedent in `emitAssistantBlock`), and
        // the sugar's only extra step, de-cumulation, is a pass-through for a
        // non-cumulative delta like this one.
        const rawDelta: unknown = d;
        if (isJsonObject(rawDelta) && "estimated_tokens" in rawDelta) {
          const estimate = AgMeta.parse({ estimated_tokens: rawDelta["estimated_tokens"] });
          a.emit({ type: "reasoning.delta", id: b.id, messageId, delta: d.thinking, _meta: estimate });
        } else {
          a.reasoningDelta(b.id, messageId, d.thinking);
        }
        return;
      }
      if (d.type === "input_json_delta" && b.kind === "tool") {
        if (typeof d.partial_json !== "string") {
          unreadable();
          b.incomplete = true;
          return;
        }
        a.toolArgsDelta(b.toolCallId, d.partial_json);
        b.json += d.partial_json;
        return;
      }
      if (d.type === "signature_delta" && b.kind === "reasoning") {
        // Buffered — the replay-load-bearing opaque rides reasoning.opaque at stop.
        b.signature += stringOr(d.signature, unreadable) ?? "";
        return;
      }
      if (d.type === "citations_delta" && b.kind === "text") {
        // Buffered — the streamed-citations carrier is text.end, at stop.
        b.citations.push(...mapCitations([d.citation], unreadable));
        return;
      }
      if (d.type === "compaction_delta" && b.kind === "compaction") {
        if (d.content !== null) b.content = (b.content ?? "") + (stringOr(d.content, unreadable) ?? "");
        if (d.encrypted_content !== null) b.encrypted = (b.encrypted ?? "") + (stringOr(d.encrypted_content, unreadable) ?? "");
        return;
      }
      // Unknown delta type / kind-mismatched delta — lossless carry.
      carryStreamFrame(msg, true);
      return;
    }

    if (ev.type === "content_block_stop") {
      if (!p.streamBlocks.has(ev.index)) {
        carryStreamFrame(msg);
        return;
      }
      finalizeStreamBlock(p, ev.index);
      return;
    }

    if (ev.type === "message_delta") {
      // Cumulative usage refresh — kept live so an aborted stream still seals
      // with real usage; the complete frame's copy overwrites every field it
      // carries on join (see the assistant branch — fields ONLY the stream
      // delivers, `thinking_tokens` in the observed wire, survive the join).
      // stop_reason/stop_details fold nowhere here: the turn close comes from
      // the result frame, exactly as in complete-only mode.
      const u = ev.usage;
      // 0.3.257 thinking-token telemetry — runtime-guarded (older
      // `BetaMessageDeltaUsage` versions do not declare `output_tokens_details`),
      // subset of outputTokens; see
      // `readThinkingTokens`'s doc.
      const reasoningTokens = readThinkingTokens(u);
      // draft.5 §4: the input side is re-derived from the merged native trio, so
      // a delta carrying any one counter keeps `inputTokens` cache-inclusive.
      const touchesInput =
        typeof u.input_tokens === "number" ||
        typeof u.cache_read_input_tokens === "number" ||
        typeof u.cache_creation_input_tokens === "number";
      p.rawInput = nativeInput(p.rawInput, u);
      const inputTokens = touchesInput
        ? inclusiveInput(p.rawInput.input, p.rawInput.cacheRead, p.rawInput.cacheWrite)
        : undefined;
      p.usageDelta = true;
      p.usage = {
        ...(p.usage ?? {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(typeof u.output_tokens === "number" ? { outputTokens: u.output_tokens } : {}),
        ...(typeof u.cache_read_input_tokens === "number"
          ? { cacheReadTokens: u.cache_read_input_tokens }
          : {}),
        ...(typeof u.cache_creation_input_tokens === "number"
          ? { cacheWriteTokens: u.cache_creation_input_tokens }
          : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        cumulative: true,
      };
      return;
    }

    // A future stream event type — lossless carry.
    carryStreamFrame(msg);
  }

  // The turn each retractable message was emitted under, so a retraction's
  // `message.remove` names its OWNER explicitly (INV-OWNER) instead of taking
  // the assembler's last-turn backfill, which overlapping subagent runs can skew.
  const turnByMessageId = new Map<string, string>();
  function registerUuid(uuid: string | undefined, ids: readonly string[], turnId?: string): void {
    if (turnId !== undefined) for (const id of ids) turnByMessageId.set(id, turnId);
    if (uuid === undefined || ids.length === 0) return;
    const existing = messageIdsByUuid.get(uuid);
    if (existing !== undefined) existing.push(...ids);
    else messageIdsByUuid.set(uuid, [...ids]);
  }

  // Evict every messageId ever produced for each uuid in `uuids`. An uuid this
  // facet never observed is skipped (no remove is fabricated — the fold
  // has nothing live under an unknown id anyway; `reduce()`'s `#removeMessage`
  // is a documented no-op on an unknown id regardless). Safe to call from BOTH
  // retraction sources without double-effect: `supersedes` fires "on arrival"
  // (the field's own doc: evict immediately, treat this frame as canonical)
  // and the end-of-turn `model_refusal_fallback` notice re-asserts the same
  // uuids as "the complete audit record for the turn" — `#removeMessage`
  // no-ops a repeat remove, so processing both sources is idempotent.
  function retractUuids(uuids: readonly string[]): void {
    for (const uuid of uuids) {
      const ids = messageIdsByUuid.get(uuid);
      if (ids === undefined) continue;
      for (const id of ids) {
        const owner = turnByMessageId.get(id);
        a.emit({ type: "message.remove", id, ...(owner !== undefined ? { turnId: owner } : {}) });
      }
    }
  }

  // Emit a result's permission_denials as tool.start + tool.done denied pairs,
  // inside a dedicated carrier message: the assistant message is already
  // sealed, and INV-MSG forbids attaching to sealed messages or
  // closed turns. BOTH result arms call it, at the same point (after the seal
  // and the run closes, before result-meta and the close). Through 0.6.4 only
  // the success arm did, so an error-subtype result (SDKResultError declares
  // permission_denials too, e.g. error_max_turns after a denied tool) dropped
  // its denials.
  function emitDenialsCarrier(
    turnId: string,
    denials: ReadonlyArray<{ readonly tool_name: string; readonly tool_use_id: string }>,
    sessionId: string,
  ): void {
    // Skip every denial whose call already has its final tool.done in this
    // invoke: a harness-stamped denied tool_result (the user branch), an
    // mcp_tool_result, or an earlier carrier (a repeated id, in this list or a
    // later result's). A denial for an id not yet closed still gets its pair.
    const fresh: Array<{ readonly tool_name: string; readonly tool_use_id: string }> = [];
    for (const d of denials) {
      if (closedToolCallIds.has(d.tool_use_id)) continue;
      closedToolCallIds.add(d.tool_use_id);
      fresh.push(d);
    }
    if (fresh.length > 0) {
      const denialMsgId = `${turnId}:denials`;
      a.openMessage({ id: denialMsgId, role: "assistant", turnId, threadId: threadOf(sessionId, turnId) });
      for (const denial of fresh) {
        // Fixture-drift ratchet finding (SDKPermissionDeniedMessage,
        // "handled" via existing-home mapping): enrich with the live
        // standalone denial notice recorded above (keyed by tool_use_id),
        // when one preceded this aggregate — the actual rejection text
        // returned to the model, plus decision-reason/agent-id context —
        // rather than leaving a bare empty-content stub. No second
        // tool.start/tool.done pair is ever emitted for the live frame
        // itself (see the dedicated `permission_denied` branch below).
        const live = deniedLiveByToolUseId.get(denial.tool_use_id);
        const liveFields = liveDenialMeta(live);
        const denialMeta =
          liveFields !== undefined ? mergeHarnessMeta(undefined, { [PERMISSION_DENIED_META_KEY]: liveFields }) : undefined;
        a.toolStart({ toolCallId: denial.tool_use_id, name: denial.tool_name });
        a.toolDone({
          toolCallId: denial.tool_use_id,
          content: typeof live?.message === "string" ? [{ type: "text", text: live.message }] : [],
          outcome: "denied",
          ...(denialMeta !== undefined ? { _meta: denialMeta } : {}),
        });
      }
      a.closeMessage(denialMsgId);
    }
  }

  function drive(msg: SDKMessage): void {
    if (msg.type === "assistant") {
      const m = msg.message;
      // Read BEFORE topTurnId mints: does this frame OPEN a top-level turn?
      const opensTopTurn = msg.parent_tool_use_id === null && openTopTurnId === undefined;
      const turnId =
        msg.parent_tool_use_id !== null
          ? nestedTurnId(msg.parent_tool_use_id, m.id, msg.uuid)
          : topTurnId(m.id, msg.uuid);
      const parentTurnId =
        msg.parent_tool_use_id !== null ? `turn_${msg.parent_tool_use_id}` : undefined;

      const source = msg.parent_tool_use_id;
      const pending = pendingBySource.get(source);
      // INV-MSG: does this frame CONTINUE the message its source left open by a previous
      // frame? Same SDK message id, same turn, same nesting — anything else is a
      // new message and seals the open one first (unchanged emission order).
      const continued: PendingMessage | undefined =
        pending !== undefined && pending.sdkId === m.id && pending.turnId === turnId ? pending : undefined;
      if (continued === undefined) closeForNewMessage(source);

      // Refusal-fallback retraction: this frame supersedes prior delivered messages
      // (refusal-fallback retry) — evict them "on arrival", per the field's own
      // doc, before opening the canonical replacement below. Idempotent with
      // the end-of-turn `model_refusal_fallback` notice (see the `system`
      // branch further down) — see `retractUuids`'s doc.
      if (msg.supersedes !== undefined && msg.supersedes.length > 0) {
        retractUuids(msg.supersedes);
      }
      // The raw uuid list is ALSO carried losslessly as host-only `_meta` on
      // this message's first content block, or on `message.metadata` where no
      // block anchors it (§8.0 item 19, draft.5; through 0.7.x it rode
      // `providerMetadata`) — an audit trail independent of whether every
      // targeted uuid was resolvable above.
      //
      // 0.3.217 wrapper-level siblings join the SAME first-block carrier
      // (closing the two disclosed gaps from the 0.3.217 bump audit), wire
      // names kept verbatim:
      //  - `resumed_from_incomplete_thinking`: REPLAY-LOAD-BEARING per its own
      //    doc — this turn continued the preceding truncated assistant turn
      //    inside its trailing signed thinking block, and a history replayed
      //    through the bridge must carry the flag back; without this carry the
      //    reasoningOpaque signature alone cannot reconstruct the run's prefix.
      //  - `aborted`: the interrupt-truncation signal (stop_reason never
      //    received; content may end mid-word) — without it a truncated frame
      //    folds indistinguishably from a complete one.
      //  - `context_usage` (0.3.230): the structured twin of the /context
      //    report, riding the synthetic assistant message that delivers the
      //    markdown table. Wrapper-level sibling per its own doc (never inside
      //    `message.content`, not replayed to the model) — carried verbatim so
      //    clients can render the context-usage card without parsing markdown.
      // An aborted frame can be truncated before ANY content block existed —
      // with no block to anchor, the carry rides a `message.metadata` event
      // (the merge-into-message channel) instead; see below the block loop.
      const wrapperMetaRaw: { [k: string]: JsonValue } = {};
      if (msg.supersedes !== undefined && msg.supersedes.length > 0) {
        // A copy through the JSON boundary, like every other native carry: the
        // emitted value never shares the frame's array, and an own `__proto__`
        // key at any depth is dropped (SPEC §13.7). A list of strings is
        // carried unchanged.
        wrapperMetaRaw["supersedes"] = JsonValue.parse(msg.supersedes);
      }
      if (msg.resumed_from_incomplete_thinking === true) {
        wrapperMetaRaw["resumed_from_incomplete_thinking"] = true;
      }
      if (msg.aborted === true) {
        wrapperMetaRaw["aborted"] = true;
      }
      if (msg.context_usage !== undefined) {
        // Structured plain-JSON shape per its own doc (evolves additively);
        // JsonValue.parse both validates that invariant and satisfies the
        // wrapper-meta channel's type without an unchecked cast.
        wrapperMetaRaw["context_usage"] = carryVerbatim(msg.context_usage);
      }
      // `usage_report` (0.3.273): the structured twin of the /usage report,
      // riding the synthetic assistant message that delivers its text (session
      // totals, the plan's usage rows, extra-usage spend) — context_usage's
      // sibling, same wrapper-level placement per its own doc (never inside
      // `message.content`, not replayed to the model), so it gets the same carry:
      // whole and verbatim, wire name kept. Carried whole rather than field by
      // field because upstream marks SDKUsageReport "Experimental — the shape may
      // change". A per-frame fact like context_usage, so it sits OUTSIDE the
      // turn-binding guard. FIXTURE-ONLY: upstream attaches it only "from
      // claude.ai-subscriber sessions", and the capture harness authenticates
      // with ANTHROPIC_API_KEY, so no live cassette can carry it.
      if (msg.usage_report !== undefined) {
        wrapperMetaRaw["usage_report"] = carryVerbatim(msg.usage_report);
      }
      // `narration_block_indexes` (0.3.272, first seen live on app-update-fable51):
      // the indexes of THIS frame's content blocks that are user-facing narration
      // — Anthropic's `thinking.display: "updates"` mode returns progress updates
      // between tool calls as thinking blocks, and without this list a consumer
      // cannot tell a narration block (meant to be shown) from private reasoning
      // (usually hidden). A rendering decision, so it is carried losslessly rather
      // than allowlisted. Deliberately OUTSIDE the turn-binding guard: this is a
      // per-frame content fact like `aborted`, not a member of the
      // user_message_uuid family, and it appears on the complete assistant frame
      // only (no stream-event twin), so it cannot double-carry. Wire name verbatim.
      // Undeclared at 0.3.272 — same JSON boundary as `local_command`, never a cast.
      const rawAssistant: unknown = msg;
      const narrationBlockIndexes = readNarrationBlockIndexes(
        isJsonObject(rawAssistant) ? rawAssistant["narration_block_indexes"] : undefined,
      );
      if (narrationBlockIndexes !== undefined) {
        wrapperMetaRaw["narration_block_indexes"] = narrationBlockIndexes;
      }
      // `message.diagnostics` (a Messages API response field, first seen live on
      // the defer-tool-sonnet5-resume-unavailable capture): per-response
      // diagnostics, there `{cache_miss_reason: {type: "tools_changed",
      // cache_missed_input_tokens: 3258}}`, i.e. why the prompt cache missed.
      // Response-only (never sent back on replay), so it rides host-only `_meta`
      // (SPEC §12, the host-only split), verbatim with its wire name. Older
      // @anthropic-ai/sdk BetaMessage versions do not declare it, so it is read
      // through the JSON boundary; null (its usual value) carries nothing. It is per RESPONSE,
      // and the CLI repeats the same message object on every frame of a
      // multi-frame message, so it is carried once per SDK message id (again
      // only if the value changes).
      const rawMessage: unknown = m;
      const diagnostics =
        isJsonObject(rawMessage) && isJsonObject(rawMessage["diagnostics"])
          ? carryVerbatim(rawMessage["diagnostics"])
          : undefined;
      if (diagnostics !== undefined) {
        const diagnosticsKey = JSON.stringify(diagnostics);
        if (diagnosticsCarried.get(m.id) !== diagnosticsKey) {
          wrapperMetaRaw["diagnostics"] = diagnostics;
          diagnosticsCarried.set(m.id, diagnosticsKey);
        }
      }
      // The API-error TRIAD (CLI 2.1.280, all @internal and UNDECLARED in
      // sdk.d.ts at 0.3.280 — read through the same JSON boundary, never cast).
      // The CLI stamps them on the synthetic API-error assistant frame, the one
      // that also carries `error`, which SDKAssistantMessageError flattens to a
      // 13-value set (a new server gate reads as 'unknown'):
      //  - `api_error`: the typed kind of the error ("for consumers that key on
      //    the cause instead of the message text"), a closed CLI enum of 25
      //    values at CLI 2.1.280 (dlp_request_denied, claude_code_version_too_old,
      //    effort_requires_thinking, provider_credentials, …; "new values are
      //    added over time"). Carried as a string, not enum-gated.
      //  - `api_error_params`: `{effort?, provider?, remedy?}`, "present only
      //    for the kinds that have any" — `remedy` is the fix a host should
      //    offer (refresh_command, refresh_credentials, adc, …). Carried whole.
      //  - `api_error_code`: the server's error.details.error_code, so "a host
      //    can key on a new gate without a Claude Code release".
      // Per-frame facts of the error frame, like `aborted` / `context_usage`, so
      // they sit OUTSIDE the turn-binding guard. Wire names verbatim. The frame's
      // `is_api_error_message: true` flag is deliberately NOT carried: it
      // restates `error` being set, which already decides the turn's turn.error
      // close (stashed until the result frame — see `stashedTurnErrors`).
      if (isJsonObject(rawAssistant)) {
        const apiError = rawAssistant["api_error"];
        if (typeof apiError === "string") wrapperMetaRaw["api_error"] = apiError;
        const apiErrorParams = rawAssistant["api_error_params"];
        if (isJsonObject(apiErrorParams)) wrapperMetaRaw["api_error_params"] = carryVerbatim(apiErrorParams);
      }
      const assistantApiErrorCode = readApiErrorCode(rawAssistant);
      if (assistantApiErrorCode !== undefined) {
        wrapperMetaRaw["api_error_code"] = assistantApiErrorCode;
      }
      // Ruled 2026-09-24 (defer the neutral remedy field, fix the
      // vendor carries; a 0.7.0 carry with zero golden moves). Three more
      // @internal CLI 2.1.280 assistant-wrapper strings, UNDECLARED in sdk.d.ts
      // 0.3.280 (so read through the JSON boundary), carried verbatim under their
      // wire names on the frame's first block's host-only `_meta` (the wrapper-key route,
      // which folds onto block._meta; never providerMetadata, SPEC §12):
      //  - `error_details`: "Raw API error message: preserves details (e.g.
      //    prompt-too-long token counts) that user-facing content discards"
      //    (the CLI's own schema doc; the same datum is typed on the StopFailure
      //    hook input, sdk.d.ts:9154);
      //  - `advisor_model`: "Advisor model that produced this message, when
      //    applicable";
      //  - `attribution_agent`: "agent name parsed from querySource".
      // A non-string value is not carried. No committed native carries any of
      // them, so no golden moves.
      if (isJsonObject(rawAssistant)) {
        for (const key of ["error_details", "advisor_model", "attribution_agent"]) {
          const v = rawAssistant[key];
          if (typeof v === "string") wrapperMetaRaw[key] = v;
        }
      }
      // `user_message_uuid` (0.3.258) and `user_message_uuids` (0.3.259) join
      // the bag below, once `open` is known — their once-per-message flag is
      // shared with the stream arm's carry.

      // A non-null parent_tool_use_id ⇒ this assistant message belongs to a
      // NESTED turn (subagent run). subagent.start is the SOLE nested-turn opener
      // (spec §4/§5), emitted once per run by `openRun`, and seeds the turn so
      // openMessage does NOT synthesize a duplicate turn.start. INV-MSG: a
      // CONTINUATION frame joins the message the previous frame opened — no
      // second message.start.
      let open: PendingMessage;
      if (continued !== undefined) {
        open = continued;
      } else {
        if (parentTurnId !== undefined && msg.parent_tool_use_id !== null) {
          openRun(msg.parent_tool_use_id, turnId, parentTurnId);
        }

        const lifecycle = lifecyclesBySdkId.get(m.id) ?? 0;
        lifecyclesBySdkId.set(m.id, lifecycle + 1);
        open = {
          sdkId: m.id,
          // Lifecycle 0 is the SDK id itself. A later lifecycle for the same id
          // means that id is already sealed downstream — this frame's blocks
          // ride a derived carrier rather than re-opening it (see
          // `lifecyclesBySdkId`).
          emittedId: lifecycle === 0 ? m.id : `${m.id}:cont:${lifecycle}`,
          turnId,
          parentTurnId,
          blockIndex: 0,
          usage: undefined,
          rawInput: {},
          usageDelta: false,
          streamed: false,
          stopped: false,
          streamBlocks: new Map(),
          ttftCarried: false,
          framedThrough: 0,
          turnBindingCarried: false,
          thinkingSummarized: false,
        };
        pendingBySource.set(source, open);
        // The turn's trigger rides its turn.start (see `openerTrigger`).
        const trigger = opensTopTurn ? openerTrigger(msg.user_message_uuid) : undefined;
        if (trigger !== undefined) a.openTurn(turnId, threadOf(msg.session_id, turnId), trigger);
        a.openMessage({
          id: open.emittedId,
          role: "assistant",
          turnId,
          threadId: threadOf(msg.session_id, turnId),
          ...speakingAgent(msg),
          model: stringOr(m.model, unreadable),
        });
      }
      const messageId = open.emittedId;
      // A NON-NULL `stop_details` on a response (e.g. a refusal's
      // {type: "refusal", category, explanation, …}, the shape @anthropic-ai/sdk
      // declares; any further member is kept too) is carried verbatim on its
      // turn's closing turn.done.messageMetadata, which folds onto the message it
      // names (SPEC §5 turn.done row). The CLOSING response's value only: a later
      // response of the turn without one clears it. Every `fallback_credit_token`,
      // at any depth, is deleted first (a provider credit token is never
      // emitted). Null (every committed golden) carries nothing. Keyed by turn,
      // so a nested (subagent) response never touches its parent's entry; only a
      // top-level turn.done carries it (a nested terminal carries no
      // messageMetadata).
      const stopDetails: unknown = m.stop_details;
      if (isJsonObject(stopDetails)) {
        stopDetailsByTurn.set(turnId, { messageId, value: withoutCreditTokens(JsonValue.parse(stopDetails)) });
      } else if (stopDetailsByTurn.get(turnId)?.messageId !== messageId) {
        stopDetailsByTurn.delete(turnId);
      }
      //  - `user_message_uuid` (0.3.258): the client uuid of the user message
      //    this turn answers, stamped on the turn's FIRST reply frame only
      //    (wrapper-level sibling per its own doc — never inside
      //    `message.content`, not replayed to the model). The join key that
      //    binds a reply to its send without waiting for the result frame;
      //    carried verbatim. With partials on, the stamp normally rode the first
      //    non-ping stream event instead (`carryTurnBinding`) — the shared
      //    once-per-message flag keeps the two channels from double-carrying.
      //  - `user_message_uuids` (0.3.259): the plural companion — every client
      //    uuid whose prompt this turn consumed so far, in consumption order
      //    (a prompt batch the host merged into one turn; the singular is the
      //    LAST member). Same frame, same bag, same flag, wire name verbatim;
      //    shape-guarded through `readUserMessageUuids`, invariants not
      //    validated. Either member alone still triggers the (single) carry.
      //  - `resume_reason` (0.3.268): the third leg of the SAME turn-binding
      //    family — why this frame's turn is the AUTOMATIC re-run of a turn a
      //    worker restart interrupted (the host's CLAUDE_CODE_RESUME_REASON:
      //    host_draining, checkpoint_restore, container_recreated, …; else
      //    'interrupted_turn'). On such a re-run `user_message_uuid` names the
      //    INTERRUPTED turn's last prompt, so without this field a consumer
      //    cannot tell the re-run's first reply from the interrupted attempt's.
      //    0.3.269 stamps all THREE under ONE rule ("first complete assistant
      //    message as well as first stream event when partial messages are
      //    on"), so it MUST ride the same flag: written outside this guard it
      //    would double-emit message.metadata on every streamed lifecycle (the
      //    stream arm carries, then this suppressed complete frame carries
      //    again). Wire name verbatim.
      if (!open.turnBindingCarried) {
        const uuid = typeof msg.user_message_uuid === "string" ? msg.user_message_uuid : undefined;
        const uuids = readUserMessageUuids(msg.user_message_uuids);
        const resumeReason = typeof msg.resume_reason === "string" ? msg.resume_reason : undefined;
        if (uuid !== undefined || uuids !== undefined || resumeReason !== undefined) {
          open.turnBindingCarried = true;
          if (uuid !== undefined) wrapperMetaRaw["user_message_uuid"] = uuid;
          if (uuids !== undefined) wrapperMetaRaw["user_message_uuids"] = uuids;
          if (resumeReason !== undefined) wrapperMetaRaw["resume_reason"] = resumeReason;
        }
      }
      // The 2026-09-23 re-cut: the bag mixes two kinds of fact. SPEC
      // §12 makes `providerMetadata` REPLAY-LOAD-BEARING (values that must
      // round-trip to the provider) and `_meta` host-only side metadata.
      // Every key in HOST_ONLY_WRAPPER_KEYS is a CLI-wrapper fact the Messages
      // API never consumes, so where the bag anchors on a BLOCK it rides that
      // block's start event `_meta` (`reduce()` folds it onto `block._meta`,
      // keeping the per-frame anchoring). Since draft.5 (§10 item 45) the only
      // key left for `providerMetadata` is `resumed_from_incomplete_thinking`.
      // The split is by key, so the combined bag, and the `message.metadata`
      // path below that uses it, stay byte-identical (message.metadata is
      // already `AgMeta`). A frame whose first block is a tool call anchors no
      // host half (tool.start folds no `_meta`), so its host keys arrive on a
      // `message.metadata` event after the block (the streamed path already
      // carries the turn-binding family there).
      //
      // Consumer check (2026-09-23): a reference client has none of these
      // names; a reference host reads no `providerMetadata`, and its scrub keys
      // on the native frame. That host asked that the triad move as ONE unit; the
      // result frame's `apiErrorCode` stays on `ext.anthropic.result-meta`.
      const replayRaw: { [k: string]: JsonValue } = {};
      const hostRaw: { [k: string]: JsonValue } = {};
      for (const [k, v] of Object.entries(wrapperMetaRaw)) {
        if (HOST_ONLY_WRAPPER_KEYS.has(k)) hostRaw[k] = v;
        else replayRaw[k] = v;
      }
      const wrapperMeta: AgProviderMeta | undefined =
        Object.keys(replayRaw).length > 0 ? AgProviderMeta.parse(replayRaw) : undefined;
      const hostMeta: AgMeta | undefined = Object.keys(hostRaw).length > 0 ? AgMeta.parse(hostRaw) : undefined;
      let anchored: BlockAnchor = NOTHING_ANCHORED;
      // workspace#7 dedupe: a STREAMED lifecycle already emitted every block
      // incrementally (stream ids reuse the content `index`, identical to the
      // arithmetic below) — this complete frame must not re-synthesize them.
      // Everything below the block loop (wrapper carry via message.metadata,
      // usage, error close, uuid registration) still runs.
      const suppressed = open.streamed;
      // draft.4 `phase` (§8.0 item 27, a SHOULD per the A.10.5
      // ruling): a `thinking` block listed in `narration_block_indexes` whose
      // text is NON-EMPTY is interim narration → `phase:"interim"` on that
      // reasoning block. A listed empty block (display "omitted") gets none.
      // The index is FRAME-local. Never inferred from position, text or turn
      // end; never decoded from the signature; the vendor list itself still
      // rides host-only `_meta` verbatim.
      const narrationIndexes = new Set(narrationBlockIndexes ?? []);
      if (suppressed && narrationIndexes.size > 0) {
        // STREAMED: the complete frame precedes its blocks' content_block_stop
        // (thinking-fable51 frames [62] signature → [63] frame → [64]
        // stop), so each listed frame-local index names stream block
        // `framedThrough + idx` (the frame covers the next blocks after those
        // earlier frames covered). It is marked only while it is still OPEN;
        // the phase then rides its reasoning.end, if its streamed text was
        // non-empty. A block that already sealed stays unmarked, never a
        // post-seal event and never a neighbouring block.
        for (const idx of narrationIndexes) {
          const frameBlock = m.content[idx];
          const streamBlock = open.streamBlocks.get(open.framedThrough + idx);
          if (frameBlock?.type === "thinking" && streamBlock?.kind === "reasoning") streamBlock.narration = true;
        }
      }
      if (suppressed) {
        // STREAMED: record each open tool block's `wire_tool_inputs` entry (the
        // complete frame precedes the block's content_block_stop); its
        // tool.args.assembled carries it only if it differs from the streamed input.
        for (let i = 0; i < m.content.length; i++) {
          const frameBlock = m.content[i];
          const streamBlock = open.streamBlocks.get(open.framedThrough + i);
          if (frameBlock !== undefined && isToolUseBlock(frameBlock) && streamBlock?.kind === "tool") {
            const wire = wireToolInput(msg, frameBlock.id);
            if (wire !== undefined) streamBlock.wireInput = wire;
            if (streamBlock.incomplete === true) streamBlock.frameInput = JsonValue.parse(frameBlock.input);
          }
          if (frameBlock !== undefined && streamBlock?.kind === "unreadable") {
            open.streamBlocks.set(open.framedThrough + i, { kind: "emitted" });
            emitAssistantBlock(a, unreadable, frameBlock, messageId, open.framedThrough + i);
            if (frameBlock.type === "mcp_tool_result") closedToolCallIds.add(frameBlock.tool_use_id);
          }
        }
      }
      if (!suppressed) {
        // A plain indexed loop, not `.forEach`: the callback's
        // parameter inference degrades to implicit `any`
        // on this content shape post-0.3.199.
        for (let i = 0; i < m.content.length; i++) {
          const block = m.content[i];
          // noUncheckedIndexedAccess: structurally unreachable for i < length,
          // but the real 0.3.207 union (unlike 0.3.199's any-collapse) makes
          // the indexed access `| undefined` — guard, never assert.
          if (block === undefined) continue;
          // The block index CONTINUES across frames of one message id, so a
          // second frame's block can never collide with a first frame's
          // (`<id>:text:0` twice would clobber in the fold). The wrapper carry
          // stays anchored to this FRAME's first block: `aborted` /
          // `resumed_from_incomplete_thinking` are per-frame facts.
          // NON-STREAMED: the marker is known before the first delta, so it
          // rides reasoning.start (§5 phase timing).
          const interim =
            narrationIndexes.has(i) && block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0
              ? "interim"
              : undefined;
          const landed = emitAssistantBlock(
            a,
            unreadable,
            block,
            messageId,
            open.blockIndex + i,
            i === 0 ? wrapperMeta : undefined,
            i === 0 ? hostMeta : undefined,
            interim,
            isToolUseBlock(block) ? wireInputFor(msg, block.id, block.input) : undefined,
          );
          if (block.type === "mcp_tool_result") closedToolCallIds.add(block.tool_use_id);
          if (i === 0) anchored = landed;
        }
        open.blockIndex += m.content.length;
      }
      open.framedThrough += m.content.length;
      // Record this frame's Agent/Task calls (the complete frame arrives in both
      // modes, streamed or not), so their results can be recognized as reports.
      for (const block of m.content) {
        if (block.type === "tool_use" && (block.name === "Agent" || block.name === "Task")) agentCallIds.add(block.id);
      }
      // Block-less frame (e.g. aborted before any content streamed) — or a
      // suppressed one, whose blocks were already sealed by the stream: no
      // first block exists to anchor the wrapper carry — ride message.metadata
      // (the whole combined bag, unchanged).
      if ((suppressed || m.content.length === 0) && (wrapperMeta !== undefined || hostMeta !== undefined)) {
        a.emit({ type: "message.metadata", messageId, metadata: wrapperMetaRaw });
      } else {
        // Whatever the first block could not anchor rides the message instead,
        // in wire order, so it still folds: the host half after a tool call (no
        // `_meta` on tool.start), and BOTH halves after a compaction, an
        // mcp_tool_result or a content.block (no providerMetadata slot).
        const unanchored: { [k: string]: JsonValue } = {};
        for (const [k, v] of Object.entries(wrapperMetaRaw)) {
          const isHost = HOST_ONLY_WRAPPER_KEYS.has(k);
          if ((isHost && !anchored.host) || (!isHost && !anchored.replay)) unanchored[k] = v;
        }
        if (Object.keys(unanchored).length > 0) {
          a.emit({ type: "message.metadata", messageId, metadata: unanchored });
        }
      }
      // The seal is DEFERRED (INV-MSG) — the next frame may continue this same
      // message id. Usage is message-level and repeated per frame, so the newest
      // frame's copy is the one that rides the eventual `message.end` — field by
      // field: `mapMessageUsage` names every field it maps explicitly (absent ⇒
      // an explicit `undefined`), so each overwrites the earlier value exactly
      // as before, while a field ONLY an earlier frame delivered survives. That
      // is the 0.3.257 `thinking_tokens` case in the observed wire
      // (corpus/partials-sonnet5): the streamed `message_delta` usage carries
      // `output_tokens_details`, the CLI-assembled complete frame's usage does
      // not — without this merge the join would erase the streamed count.
      open.usage = { ...(open.usage ?? {}), ...mapMessageUsage(m.usage) };
      open.rawInput = nativeInput(open.rawInput, m.usage);

      // If the assistant turn carries an error signal (rate_limit, billing_error, etc.),
      // the turn ends as a turn.error so consumers see the error rather than a
      // silent empty turn. The close is STASHED, not emitted here — the
      // turn's result frame (which carries the turn's usage) emits it, or
      // `flush()` does if no result ever arrives (see `stashedTurnErrors`).
      // An `error` that is not a string still says that the answer failed, so
      // the turn closes with the SDK's own value for a failure it cannot name.
      // Null names no failure.
      const rawError: unknown = msg.error;
      const rawFrame: unknown = msg;
      if (rawError !== undefined && typeof rawError !== "string") unreadable();
      if (msg.error !== undefined && rawError !== null) {
        // A reported fix is never silently dropped (SPEC §8.0 item 33). An
        // error frame's turn can close without a turn.done (the stashed
        // turn.error, a flush, a nested run), where the turn.done
        // messageMetadata carry of `stop_details` above never reaches the wire:
        // the CLI's refusal message (error "invalid_request", stop_reason
        // "refusal") carries the refusal's category, explanation and
        // recommended model there. So it rides `message.metadata` on this
        // still-open message whatever the close, verbatim under its wire name,
        // less every provider credit token (§13.10), and folds into the
        // message's `metadata`. A refusal its result closes as turn.done also
        // carries it on that turn.done's messageMetadata. Null carries nothing.
        if (isJsonObject(stopDetails)) {
          const metadata: AgMeta = { stop_details: withoutCreditTokens(JsonValue.parse(stopDetails)) };
          a.emit({ type: "message.metadata", messageId, metadata });
        }
        // The API error ended the model's output — nothing can continue this
        // message. Seal it now, so `message.end` still precedes the (deferred)
        // close.
        closePendingMessage(source);
        const named: NonNullable<SDKAssistantError> = typeof rawError === "string" ? msg.error : "unknown";
        const errCode = named === "unknown" && isJsonObject(rawFrame) && rawFrame["api_error_status"] === PAYMENT_REQUIRED ? "billing_error" : named;
        const retriable = assistantErrorRetriable(errCode);
        if (msg.parent_tool_use_id !== null) {
          // A NESTED error frame (ruled 2026-09-23): the error is
          // owned by the NESTED turn (SPEC:97 a subagent is a full turn with its
          // own turnId; INV-OWNER, SPEC:753), so it never closes the parent. The
          // parent closes as an error only when its OWN result frame says so.
          // Through 0.6.4 (whenever subagent frames carried the parent's
          // session_id) a nested rate_limit closed a recovered parent as a
          // retriable error and, first-error-wins, masked a later top-level
          // billing_error. `subagent.done` carries no outcome (SPEC:648), so the
          // failure rides the NON-terminal `error` event (SPEC:609) on the nested
          // turn: live-only but truthful and correctly owned, and inside the
          // run's still-open bracket, so before its subagent.done. The folded gap
          // ("a nested turn has no failure outcome") is an open spec question.
          a.emit({ type: "error", turnId, message: errCode, code: errCode, retriable });
          // B-strict: the nested turn now HAS a failure outcome. The FIRST error
          // frame's close is stashed and released as the nested terminal when
          // its run closes (turn.done{finishReason refusal} for a refusal frame,
          // else turn.error; see `closeRun`), whatever the Task result reports.
          if (!nestedStashedErrors.has(turnId)) {
            nestedStashedErrors.set(turnId, { message: errCode, code: errCode, retriable });
            if (m.stop_reason === "refusal") refusedNestedTurns.add(turnId);
          }
        } else if (!stashedTurnErrors.has(turnId)) {
          // First error frame wins: a turn already carrying a stashed close keeps
          // it (through 0.6.2, before the stash, the first error frame closed the turn).
          stashedTurnErrors.set(turnId, { message: errCode, code: errCode, retriable });
          if (m.stop_reason === "refusal") refusedTurns.add(turnId);
        }
      }

      // `subagent.done` is NOT emitted here: it brackets the RUN (see `openRun`),
      // and this message's seal is deferred (INV-MSG) until nothing can continue it.

      // Record this frame's own uuid → the messageId it produced, so a LATER
      // retraction naming this uuid can translate it (§8 item 19). The EMITTED
      // id, so a retraction still names the message that actually exists on the
      // wire when this frame rode a derived carrier.
      registerUuid(msg.uuid, [messageId], turnId);
      return;
    }

    if (msg.type === "user") {
      // SDKUserMessageReplay (`isReplay: true`, typed only on that arm; a
      // runtime `isReplay: false` also exists, so only `=== true` counts) emits
      // NO core event and does NOT seal the open message (a lead of
      // 2026-09-23). The CLI 2.1.280 replay builders are the host's own-prompt
      // acks (sent on stdin accept, never held), queued-prompt merges, history
      // re-sends (filtered to `!toolUseResult`, so no tool_results), and
      // local-command/bash echo+output. All of them are string or prompt content,
      // which this branch never mapped (it maps only tool_result blocks), so
      // skipping loses nothing it used to emit. What the skip fixes:
      //  - REALISTIC: an ack landing mid-stream used to run closePendingMessage()
      //    and split the streaming message (the complete frame then re-opened a
      //    `:cont:` copy). Returning first keeps it a byte-identical no-op.
      //  - DEFENSIVE (fixture-only; no 0.3.280 builder produces it): a replayed
      //    tool_result re-emitted `tool.done`. After its turn's `turn.done` that
      //    parked `reduce()` for the rest of the stream (INV-MSG, SPEC:745); in a
      //    fresh normalizer it carried no turnId and parked from event 0.
      // DISCLOSED GAP, unchanged by this fix: replayed string content that is the
      // FIRST delivery (bash `<bash-input>` echo and output, local-command
      // output) has no AgJSON event. It is a candidate for the item-22 carry
      // `ext.anthropic.frame{kind:"user"}`. The replay's `tool_use_result`
      // sibling, read here for live frames, is no longer read on replays.
      if ("isReplay" in msg && msg.isReplay === true) return;
      // INV-MSG: a tool_result binds to the fold, and a COMPLETE-mode message
      // is sealed first, exactly as the per-frame close used to. A STREAMED
      // message is never sealed by a live user frame: its native boundary is its
      // own stream (message_stop, with the complete assistant frames that join
      // the lifecycle), and with partial messages on the CLI runs each tool as
      // soon as its tool_use block completes, so a tool_result arrives while the
      // message is still streaming. Sealing there split the message: with
      // parallel calls a later call's tool.args.assembled closed on a partial
      // input, its remaining deltas had no lifecycle to join and became ext
      // carries, and its complete frame re-opened a `:cont:` copy that started
      // the call a second time (a second tool.start, which parks the fold); and a
      // result arriving before the message_delta stranded the message's final
      // usage the same way. The result's tool.done adopts its own
      // `<tool_use_id>:result` message (spec §5), which needs no seal: adoption
      // parks only on a sealed target id or a closed / unopened turn, never on
      // another open message. (This comment's earlier premise, that adoption
      // depends on the seal, predates the explicit `:result` id.) The streamed
      // message is sealed by the next message's start, the turn's result, or
      // flush; message_stop still never seals, since a complete frame may follow.
      closeUnstreamedMessages();
      // A tool_result answering a Task call ENDS that subagent run, by what it
      // reports (B-strict, see `openRun`): its nested terminal and bracket close
      // come before the result's own tool.done. A result for any other tool
      // closes nothing. A background launch ack keeps the run open.
      if (typeof msg.message.content !== "string") {
        let resultCount = 0;
        for (const b of msg.message.content) if (b.type === "tool_result") resultCount++;
        const rawUser: unknown = msg;
        const sibling = resultCount === 1 && isJsonObject(rawUser) ? rawUser["tool_use_result"] : undefined;
        const status = isJsonObject(sibling) && typeof sibling["status"] === "string" ? sibling["status"] : undefined;
        for (const b of msg.message.content) {
          if (b.type !== "tool_result" || !openRuns.has(b.tool_use_id)) continue;
          if (b.is_error === true) {
            closeRun(b.tool_use_id, { kind: "error", message: toolResultText(b.content) ?? "subagent failed" });
          } else if (status !== "async_launched" && status !== "remote_launched") {
            closeRun(b.tool_use_id, { kind: "success" });
          }
        }
      }
      // A LIVE user frame with no tool_result block is content the CLI added to
      // the conversation itself (the SDKUserMessage doc; the host's own prompts
      // come back only as isReplay acks, returned above). The live case: the
      // CLI's `isSynthetic: true` nudge "[Your previous response had no visible
      // output. …]" after an empty reply (the
      // defer-tool-sonnet5-resume-unavailable, the corpus's only such
      // frame). This branch maps only tool_result blocks, so it had no event at
      // all, and the census could not see the text go (its path normalizes to
      // the assistant's). It rides the item-22 bulk carry verbatim, kind "user",
      // the carry the replay gap above names. DISCLOSED: a frame MIXING
      // tool_results with other blocks still maps only its tool_results (none
      // in the corpus).
      let carriesToolResult = false;
      if (typeof msg.message.content !== "string") {
        for (const b of msg.message.content) if (b.type === "tool_result") carriesToolResult = true;
      }
      if (!carriesToolResult) {
        a.emitExt("anthropic", "frame", { kind: "user", frame: carryVerbatim(msg) });
      }
      // A user message carrying tool_result blocks → tool.done per result.
      // parent_tool_use_id (when set) identifies a subagent tool call — the
      // tool.done's turnId should point at that parent call's turn so the
      // subagent reduce() correctly routes the result.
      const content = msg.message.content;
      if (typeof content !== "string") {
        // Prefer the REAL subagent turnId recorded at
        // subagent.start time. Fall back to the old synthetic label only when
        // it is unknown (e.g. a result delivered before its subagent.start
        // was ever observed) — defensive; the never-opened-turn guard now
        // parks loudly on that label instead of fabricating a phantom turn.
        // Top-level: the OPEN top-level turn, explicitly (overlapping subagent
        // runs make the assembler's last-turn backfill unreliable). With no turn
        // open, the frame opens one first (below), so this is never undefined.
        // Nested: the run's OPEN nested turn. A nested frame for a run that has
        // CLOSED (e.g. a background agent's tool_result after the parent's
        // result), or for one this invoke NEVER opened (the stream started
        // mid-run), gets a fresh run named by its frame, as nested assistant
        // frames do: nothing lands on a nested turn after its subagent.done, or
        // on a turn nobody opened, and no id repeats across invokes.
        // INV-TURN (SPEC:743: a normalizer MUST synthesize turn.start before any
        // content event for a turn the stream has not opened;
        // 2026-09-23): a TOP-LEVEL tool_result with NO turn open (a resumed
        // invoke's first frame is the deferred call's tool_result, before
        // system/init; the defer-resume capture) opens the turn it lands
        // in, named by this frame's uuid. The resumed invoke's assistant frames
        // then join it and its result closes it. Through 11a4bb6 its tool.done
        // had no turn and reduce() parked from the first event. Where that result
        // folds relative to the PREVIOUS invoke's open tool block is candidate
        // 20's bar question, not decided here.
        let opensWithToolResult = false;
        for (const b of content) if (b.type === "tool_result") opensWithToolResult = true;
        if (msg.parent_tool_use_id === null && openTopTurnId === undefined && opensWithToolResult) {
          const opened = topTurnId(msg.uuid, undefined);
          a.openTurn(opened, msg.session_id == null ? (options.threadId ?? opened) : threadOf(msg.session_id, opened));
        }
        let toolTurnId: string | undefined;
        if (msg.parent_tool_use_id !== null) {
          const parentToolUseId = msg.parent_tool_use_id;
          const run = openRuns.get(parentToolUseId);
          if (run !== undefined) {
            toolTurnId = run.turnId;
          } else if (opensWithToolResult || !closedRuns.has(parentToolUseId)) {
            // A run that already CLOSED reopens only for a frame that carries a
            // tool_result, because that frame's tool.done needs a nested turn to
            // land in. A closed run's nested frame with no tool_result emits
            // nothing into a nested turn (it rides the `kind: "user"` carry
            // above), so it reopens nothing. The live case: after a client
            // interrupt the CLI sends a stopped subagent's "[Request interrupted
            // by user]" text frame, carrying its parent_tool_use_id, after
            // task_updated / task_notification has already closed that run as
            // turn.abort{stopped}. Through 0.12.11 / 1.0.0-rc.7 that frame
            // opened an empty second run, which flush then closed as
            // turn.abort{stream-truncated}. A run this invoke never opened still
            // opens on any nested user frame: a subagent's first frame is its
            // prompt, a text-only user frame, and a run that fails before any
            // assistant frame (subagent-fail-sonnet5) has no other opener for
            // its turn.error.
            //
            // A run that CLOSED, or one this invoke never opened (the stream
            // started mid-run: a background agent spanning invokes, a resume):
            // open a fresh run named by this frame, so its tool.done lands in a
            // turn that subagent.start opened (INV-TURN) and B-strict closes.
            // Through 0.7.0 (whose cross-invoke fix covered the fallback stem
            // only) the never-opened case named the synthetic
            // `turn_<parent_tool_use_id>` label instead ("park loudly"): a turn
            // nobody opened, whose id REPEATED across the invokes one Reducer
            // folds (§8.0 "Ids across invokes"), and it parked.
            toolTurnId = nestedTurnId(parentToolUseId, undefined, msg.uuid);
            openRun(parentToolUseId, toolTurnId, `turn_${parentToolUseId}`);
          }
        } else {
          toolTurnId = openTopTurnId;
        }
        // tool_use_result sibling (SDK-injected rich MCP result): carries
        // structuredContent (incl. render-cache markers) + _meta.ui the block-level
        // arm never sees. Applies only when the message has exactly ONE tool_result
        // block (the sibling is message-level; multi-result attribution is ambiguous —
        // skipped, and the census will surface it if a multi-result sibling ever occurs).
        const rawMsg = isJsonObject(msg) ? msg : undefined;
        const sibling =
          rawMsg !== undefined && isJsonObject(rawMsg["tool_use_result"])
            ? rawMsg["tool_use_result"]
            : undefined;
        const siblingSc =
          sibling?.["structuredContent"] !== undefined
            ? JsonValue.parse(sibling["structuredContent"])
            : undefined;
        const siblingMeta =
          sibling !== undefined && isJsonObject(sibling["_meta"])
            ? AgMeta.parse(sibling["_meta"])
            : undefined;
        // The Agent tool's Output (AgentOutput, sdk-tools.d.ts): the subagent's
        // run report ("the completed shape is the subagent's final report ...
        // plus run totals — render from it instead of parsing the tool_result
        // text"), or the background launch ack (status async_launched, isAsync,
        // outputFile). Recognized by its `agentId` on the result of a call this
        // invoke saw as an Agent (or Task) tool_use (`agentCallIds`). It rides the Agent call's
        // tool.done host-only `_meta` under "anthropic/agentOutput", verbatim
        // minus `content` (already the tool.done content) and `prompt` (already
        // the tool input). Its `usage` is the subagent's own and stays out of
        // AgUsage (B-strict: the parent's accounting already includes it).
        // The subagent captures surfaced every one of these
        // fields as a census drop.
        const agentOutput =
          sibling !== undefined && typeof sibling["agentId"] === "string"
            ? carryVerbatim(Object.fromEntries(Object.entries(sibling).filter(([k]) => k !== "content" && k !== "prompt")))
            : undefined;
        const siblingHasUi = siblingMeta !== undefined && siblingMeta["ui"] !== undefined;
        // 0.3.257 sibling: `resourceLinks` — the MCP result's `resource_link`
        // content blocks (files returned by reference: {uri, name, title?,
        // description?, mimeType?, size?, annotations?}; at most 50 links /
        // 64 KiB serialized), collected by the CLI from the raw result BEFORE it
        // renders the text the model reads. `tool_use_result` is typed `unknown`
        // (runtime-only shape, like structuredContent above), so the array is
        // validated at the opaque boundary by JsonValue.parse — no cast. The
        // tool.done `content` stays model-faithful (the rendered text, and no
        // resource-link block: §8.0 item 31's rendering-only case); the list
        // rides the adopted tool.done's host-only `_meta` as a host record
        // (RESOURCE_LINKS_META_KEY, SPEC §2.1), verbatim, under the same
        // single-result attribution rule as the sibling's other fields.
        const siblingResourceLinks =
          sibling !== undefined && Array.isArray(sibling["resourceLinks"])
            ? JsonValue.parse(sibling["resourceLinks"])
            : undefined;
        // A `for...of` count, not `.filter(...).length`: array-method
        // callback parameter inference degrades to implicit `any` on this content shape
        // post-0.3.199.
        let toolResultCount = 0;
        for (const b of content) if (b.type === "tool_result") toolResultCount++;
        const applySibling = sibling !== undefined && toolResultCount === 1;
        // Retraction (§8 item 19): this frame's own uuid may later be named by a retraction
        // (a refused leg's tombstoned tool_results, per the field's own doc) —
        // collect every adopted messageId this frame produces below.
        const resultMessageIds: string[] = [];
        const nonExecutionById = readNonExecutionKinds(msg);
        const toolResultMetaById = readToolResultMetaEntries(msg);
        for (const block of content) {
          if (block.type === "tool_result") {
            if (typeof block.tool_use_id !== "string") {
              unreadable();
              continue;
            }
            // A harness-stamped denial (see isDenialKind) records as "denied"
            // with no isError, and the native block message stays in `content`,
            // so the model-facing reason survives (§2.2 draft.4: isError and
            // errorText belong to outcome "error"). Before this, the same call
            // folded "error" here and then "denied" again from the result's
            // permission_denials (the resume-deny leg).
            // Second key (same basis): when no kind is stamped, a
            // live `permission_denied` notice already seen for this id is the
            // harness's own denial record (the CLI emits it at decision time,
            // always before this result). No kind is stamped on a frame holding
            // more than one tool_result (2.1.280's stamper returns [] unless
            // exactly one), nor by a CLI that predates the stamp. A stamped kind
            // stays the primary key, so "interrupted" with a notice is still an
            // error.
            const kind = nonExecutionById.get(block.tool_use_id);
            const denied =
              block.is_error === true &&
              (kind !== undefined ? isDenialKind(kind) : deniedLiveByToolUseId.has(block.tool_use_id));
            const outcome: ToolOutcome = denied ? "denied" : block.is_error === true ? "error" : "ok";
            // After a rebuild a successful result's text is gone (see `rememberFrame`): state
            // that a later frame reads must not depend on it.
            const toolContent =
              block.content === undefined ? [] : toolResultContentToAgBlocks(block.content, unreadable);
            // `structuredContent` is not declared on `ToolResultBlockParam` in the
            // static SDK type, but the Claude Agent SDK injects it at runtime (spec §9
            // / MCP outputSchema). Use isJsonObject to widen `block` to the opaque
            // JSON-object boundary and extract the field via JsonValue.parse — no cast.
            const blockAsObj = isJsonObject(block) ? block : undefined;
            const sc =
              blockAsObj?.["structuredContent"] !== undefined
                ? JsonValue.parse(blockAsObj["structuredContent"])
                : undefined;
            const resultMessageId = `${block.tool_use_id}:result`;
            resultMessageIds.push(resultMessageId);
            closedToolCallIds.add(block.tool_use_id);
            // This tool.done closes the call, so the result's permission_denials
            // carrier skips it. The live `permission_denied` notice for the id
            // (the CLI emits it from its canUseTool wrapper at decision time,
            // always before this tool_result) rides here instead, the same
            // `_meta` record the carrier gives it, so D drops nothing.
            const liveFields = liveDenialMeta(deniedLiveByToolUseId.get(block.tool_use_id));
            const doneFields: Parameters<StreamAssembler["toolDone"]>[0] = {
              toolCallId: block.tool_use_id,
              content: toolContent,
              outcome,
              ...(denied ? {} : { isError: block.is_error === true }),
              turnId: toolTurnId,
              // SPEC §5 tool.done adoption: the Claude SDK
              // closes the assistant message (message.end) BEFORE this tool_result
              // arrives, so a messageId-less toolDone here has no open message to
              // attach to and parks the fold (a reference host's fold-identity check caught
              // this on a real claude tool conversation). A stable derived
              // messageId engages the reducer's adoption path instead: the result
              // lands in its OWN dedicated role:"tool" message.
              messageId: resultMessageId,
              // §2.1 routing: MCP-Apps structuredContent (sibling with _meta.ui)
              // is surface data → uiData; base-MCP structuredContent → the model
              // channel. The sibling's copy is authoritative over the block-level
              // one (it carries the full payload incl. cache markers).
              ...(applySibling && siblingHasUi && siblingSc !== undefined
                ? { uiData: siblingSc }
                : {}),
              ...(applySibling && !siblingHasUi && siblingSc !== undefined
                ? { structuredContent: siblingSc }
                : sc !== undefined
                  ? { structuredContent: sc }
                  : {}),
              ...(applySibling && siblingHasUi && sc !== undefined ? { structuredContent: sc } : {}),
              // The facet's harness keys ride the same `_meta`, MERGED into the MCP
              // sibling's `_meta` (never replacing it), so they fold with the
              // tool-result block: the Agent run report ("anthropic/agentOutput"),
              // the CLI's `tool_result_meta` entry ("anthropic/toolResultMeta"),
              // and the draft.5 host records, the MCP `resourceLinks` list and the
              // live denial's context. The "anthropic/" namespace is the
              // harness's own: see `mergeHarnessMeta`. This tool.done carries no
              // `providerMetadata`: nothing on it round-trips to the provider.
              ...(() => {
                const report = applySibling && agentCallIds.has(block.tool_use_id) ? agentOutput : undefined;
                const entry = toolResultMetaById.get(block.tool_use_id);
                const links = applySibling ? siblingResourceLinks : undefined;
                const merged = mergeHarnessMeta(applySibling ? siblingMeta : undefined, {
                  ...(report !== undefined ? { "anthropic/agentOutput": report } : {}),
                  ...(entry !== undefined ? { "anthropic/toolResultMeta": entry } : {}),
                  ...(links !== undefined ? { [RESOURCE_LINKS_META_KEY]: links } : {}),
                  ...(liveFields !== undefined ? { [PERMISSION_DENIED_META_KEY]: liveFields } : {}),
                });
                return merged !== undefined ? { _meta: merged } : {};
              })(),
            };
            // A top-level "user-rejected" result may be a call a client Stop cut
            // off while it ran, not a refusal: held until a frame that
            // continues the turn, or the turn's result, shows which (see
            // `heldStopToolDones`).
            if (denied && kind === "user-rejected" && msg.parent_tool_use_id === null) {
              heldStopToolDones.push({ fields: doneFields, frame: msg });
            } else {
              a.toolDone(doneFields);
            }
          }
        }
        // Retraction (§8 item 19): record this frame's uuid → the adopted messageId(s) it
        // produced, so a later retraction naming this uuid can translate it.
        registerUuid(msg.uuid, resultMessageIds, toolTurnId);
      }
      return;
    }

    if (msg.type === "result") errorReported = msg.is_error || msg.subtype !== "success";
    // The CLI sends system/init again when it starts the host's next prompt.
    if (msg.type === "system" && msg.subtype === "init") errorReported = false;

    if (msg.type === "result" && msg.subtype === "success") {
      // INV-MSG: the turn is closing — seal the open assistant message first
      // (message.end has always preceded the turn close). A background run's
      // message that still streams belongs to its own turn and stays open.
      closeUnstreamedMessages();
      closePendingMessage(null);
      // B-strict: a subagent run still open (a background or unreported sub-run)
      // is NOT closed by its parent's result; it closes when the framework
      // reports it, or at flush.
      const turnId = closingTopTurnId(msg.uuid, msg.session_id, msg.user_message_uuid);
      // A held Stop candidate's tool.done, decided by this result (see
      // `heldStopToolDones`), while the turn is still open.
      releaseHeldToolDones(msg);
      // Since 0.6.3 (claude-agent-sdk 0.3.280): `subtype: "success"` does NOT mean the turn
      // succeeded. Upstream's SDKResultMessage doc: "subtype "success" carries
      // the final assistant text in result — or, with is_error true, the error
      // text when the turn ended on an API error". The CLI sets is_error from
      // the turn's last assistant frame being its synthetic API-error message
      // (rate_limit / overloaded after retries ran out, billing_error,
      // authentication_failed, …). Such a turn closes as an ERROR, never as a
      // success, and exactly once:
      //  - if that assistant frame reached this facet, it stashed the turn's
      //    error close (`stashedTurnErrors`); this frame emits it, with this
      //    frame's usage — whatever is_error says, since that frame already
      //    decided the turn's outcome;
      //  - otherwise, with is_error true, this frame is the only evidence of
      //    the error, and the close is a turn.error built from the result
      //    itself (see below).
      // Strict `=== true`: is_error is typed boolean, but the frame is only
      // discriminant-validated, and false/absent must stay on the success path
      // byte-for-byte. The stash entry is consumed either way.
      const stashedError = takeStashedTurnError(turnId);
      // Shape-guarded once for every close below (SPEC §8.0; see guardedTurnUsage).
      const turnUsage = guardedTurnUsage(msg);
      const apiErrorTurn = msg.is_error === true;
      const safety: AgSafety[] | undefined =
        msg.stop_reason === "refusal" ? [{ category: "refusal", blocked: true }] : undefined;
      // structured_output (when a response schema is in effect) overrides the plain
      // string result — it is the authoritative typed outcome payload (spec §4).
      const structuredOutput =
        msg.structured_output !== undefined ? JsonValue.parse(msg.structured_output) : undefined;
      // Emit permission_denials as tool.start + tool.done denied pairs, inside a
      // dedicated carrier message: the assistant message is already sealed, and
      // INV-MSG forbids attaching to sealed messages / closed turns.
      // An API-error turn's denials take this same carrier, at the same
      // point — its close is deferred to this frame (below), so the turn is
      // still open here, like every other turn. The list is read through the
      // shape guard the error arm uses (`readPermissionDenials`): a malformed
      // entry is skipped, so both arms skip the same entries.
      emitDenialsCarrier(turnId, readPermissionDenials(msg, unreadable), msg.session_id);
      // Before the close: a reader may stop at the turn's terminal.
      reportUnreadable();
      if (resultSignalsInterruption(msg)) {
        // SPEC §8.0 item 17 (see `resultSignalsInterruption`), checked before
        // every other close on this arm: the turn was interrupted, so it closes
        // with one turn.abort, whatever is_error, a stashed error frame, a
        // refusal or a parked call would otherwise decide. The stash, refusal
        // and stop_details entries are consumed (and so dropped). turn.abort has
        // no finishReason slot, so stop_reason rides result-meta, as on an error
        // close. turn.abort carries no usage either. The last round's usage
        // stays on its message.end, as item 17 allows; the result's turn total
        // is not carried.
        refusedTurns.delete(turnId);
        stopDetailsByTurn.delete(turnId);
        closeInterruptedTurn(turnId, msg);
        return;
      }
      // 0.3.220: fast_mode_disabled_reason + per-model canonicalModel/provider
      // ride `ext.anthropic.result-meta` before the close (no core home on
      // turn.done — see resultMetaPayload's doc). It is emitted on an
      // API-error turn too, before its close like on every other turn.
      // A refusal close: the stash came from a refusal frame, or (no frame
      // decided it) this is_error result itself says stop_reason "refusal".
      const refusedByFrame = stashedError !== undefined && refusedTurns.delete(turnId);
      const refusedByResult = stashedError === undefined && apiErrorTurn && msg.stop_reason === "refusal";
      const refusalClose = refusedByFrame || refusedByResult;
      const resultMeta = resultMetaPayload(msg, !refusalClose && (stashedError !== undefined || apiErrorTurn));
      if (resultMeta !== undefined) {
        a.emitExt("anthropic", "result-meta", resultMeta);
      }
      if (refusalClose) {
        // The refusal close: turn.done, whose finishReason carries the block
        // signal (SPEC §4) and whose outcome keeps the error the CLI reports
        // (outcome.type is the facet's choice). The fields are the frame's
        // stashed ones, or on a result-only refusal this result's own (as its
        // turn.error close would carry), never an invented code. The closing
        // response's stop_details rides messageMetadata, as on every turn.done.
        const fields = stashedError ?? resultErrorFields(msg);
        const refusalDetails = stopDetailsByTurn.get(turnId);
        stopDetailsByTurn.delete(turnId);
        a.closeTurnDone(turnId, {
          outcome: { type: "error", message: fields.message, code: fields.code, retriable: fields.retriable },
          finishReason: "refusal",
          ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
          safety: [{ category: "refusal", blocked: true }],
          ...(refusalDetails !== undefined
            ? { messageId: refusalDetails.messageId, messageMetadata: { stop_details: refusalDetails.value } }
            : {}),
        });
        return;
      }
      if (stashedError !== undefined) {
        // The assistant error frame decided this close; this frame adds the
        // turn's usage, the same mapping turn.done would have carried (SPEC §4:
        // turn.error `usage` is "accrued billing on the interrupted turn"), so
        // the fold keeps the cost of every round the turn ran before failing.
        a.closeTurnError(turnId, {
          ...stashedError,
          ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
        });
        return;
      }
      if (apiErrorTurn) {
        // No assistant error frame preceded this result (a producer that did
        // not yield it, or a normalizer that never saw it), so this result is
        // the turn's only close. code = the server's api_error_code when the
        // CLI copied one through; else the CLI's own terminal_reason when it
        // names a cause other than a normal completion; else the generic
        // "api_error".
        // message = the result text (on an API error, its text), or the code
        // when that text is empty. retriable = the HTTP status says rate limit
        // or server failure (see `apiErrorStatusRetriable`); usage = the turn's
        // accrued usage, as above.
        // The terminal_reason step (facet-local, 2026-09-23): the
        // CLI also sets is_error on a result that is NOT an API error. The
        // resume-unavailable leg (defer-tool-sonnet5-resume-unavailable) is a resumed invoke whose deferred
        // tool's MCP server is gone: terminal_reason "tool_deferred_unavailable",
        // result "", no status, no api_error_code. Through a5ac025 it closed
        // turn.error{message: "", code: "api_error"}, claiming an API failure
        // that never happened. `code` is free-form (SPEC :618), so this fills
        // existing fields from the frame's own value; a live API error
        // (terminal_reason "api_error", api-error-auth) is unchanged.
        // SDK 0.3.337: a finished run that auto mode marked as an error closes
        // with its own fields (see `autoModeUncheckedFields`). Every other
        // result keeps the fields above. structured_output is not carried on
        // either close: turn.error has no outcome slot for it, and the CLI
        // (2.1.337) takes it from the turn's StructuredOutput tool call, which
        // the stream already carries as a tool call.
        const fields = autoModeUncheckedFields(msg) ?? resultErrorFields(msg);
        a.closeTurnError(turnId, {
          message: fields.message,
          code: fields.code,
          ...(fields.retriable !== undefined ? { retriable: fields.retriable } : {}),
          ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
        });
        return;
      }
      const stopDetails = stopDetailsByTurn.get(turnId);
      stopDetailsByTurn.delete(turnId);
      // draft.5 §8.0 item 32: a result that parks a tool call (`deferred_tool_use`
      // present, stop_reason "tool_deferred", not an error) is a paused turn
      // waiting on an approval. push() emits one hitl.ask{kind:"approval"} for the
      // parked call (askId `approval_<call id>`, the form the openai facet mints
      // for its approval asks), then closes the turn paused with that ask and
      // finishReason "paused", with no finishReasonRaw (the native reason is
      // exactly what "paused" names). The result-meta deferredToolUse carry stays.
      // A later invoke that resumes the call opens its own turn, minted from its
      // own frames (INV-XINV). Never keyed on terminal_reason. An is_error result
      // never reaches here: it closed above, as turn.error or, for a refusal, as
      // turn.done, and so did a turn an API-error frame decided; the deferred
      // tool found unavailable on resume ("tool_deferred_unavailable") is such
      // an is_error close.
      const deferredCall = readDeferredCall(msg);
      const stop: unknown = msg.stop_reason;
      if (deferredCall !== undefined && stop === "tool_deferred") {
        const ask = { askId: `approval_${deferredCall}`, kind: "approval" as const, toolCallId: deferredCall };
        a.emit({ type: "hitl.ask", turnId, ...ask });
        a.closeTurnDone(turnId, {
          outcome: { type: "paused", asks: [ask] },
          finishReason: "paused",
          ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
          safety,
          ...(stopDetails !== undefined
            ? { messageId: stopDetails.messageId, messageMetadata: { stop_details: stopDetails.value } }
            : {}),
        });
        return;
      }
      const finishReasonRaw = stopReasonRaw(msg.stop_reason);
      a.closeTurnDone(turnId, {
        outcome: { type: "success", result: structuredOutput ?? msg.result },
        finishReason: mapStopReason(msg.stop_reason),
        ...(finishReasonRaw !== undefined ? { finishReasonRaw } : {}),
        ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
        safety,
        ...(stopDetails !== undefined
          ? { messageId: stopDetails.messageId, messageMetadata: { stop_details: stopDetails.value } }
          : {}),
      });
      return;
    }

    if (msg.type === "result") {
      // At this point msg.subtype can only be an error variant (success handled above).
      // INV-MSG: seal the open assistant message before the turn close.
      closeUnstreamedMessages();
      closePendingMessage(null);
      const turnId = closingTopTurnId(msg.uuid, msg.session_id);
      releaseHeldToolDones(msg);
      // Consume any stashed assistant-error close for this turnId — this
      // frame emits it (below). Each turn has its own id now, so an entry can
      // only ever be this turn's.
      const stashedError = takeStashedTurnError(turnId);
      refusedTurns.delete(turnId);
      // Guard `errors` and `subtype` defensively: `isSDKMessage` only checks
      // `typeof v.subtype === "string"` for the result arm — it does NOT validate
      // the `errors` array. A malformed message (missing errors, wrong subtype) must
      // not throw (SPEC §8.0: graceful, never throws).
      const errors = Array.isArray(msg.errors) ? msg.errors : [];
      const subtype = typeof msg.subtype === "string" ? msg.subtype : "error_unknown";
      // Since claude-agent-sdk 0.3.274: a known startup failure says why the CLI refused to
      // start, and upstream frames it as "offer the fix instead of a retry" —
      // so a PRESENT reason decides retriable (false, except the values upstream
      // itself calls retriable; see `startupFailureRetriable`). An ABSENT reason
      // keeps the old rule, byte-identical for every older producer.
      const startupFailureReason = readStartupFailureReason(msg);
      const retriable =
        startupFailureReason !== undefined
          ? startupFailureRetriable(startupFailureReason)
          : !SPENT_LIMITS.has(subtype);
      // Denials ride the SAME carrier as on the success arm, at the same point,
      // through the same shape guard (a malformed entry is skipped; SPEC §8.0:
      // never throw).
      emitDenialsCarrier(turnId, readPermissionDenials(msg, unreadable), msg.session_id);
      // Before the close: a reader may stop at the turn's terminal.
      reportUnreadable();
      if (resultSignalsInterruption(msg)) {
        // SPEC §8.0 item 17, checked before the retriable rule and the stashed
        // close (both consumed above): the turn closes with one turn.abort, not
        // turn.error. This is the arm a client interrupt reaches:
        // error_during_execution with terminal_reason "aborted_streaming" or
        // "aborted_tools". Through 0.12.11 / 1.0.0-rc.7 it closed as
        // turn.error{retriable: true}.
        closeInterruptedTurn(turnId, msg);
        return;
      }
      // 0.3.220: fast_mode_disabled_reason exists on BOTH result arms — the
      // error variant gets the SAME `ext.anthropic.result-meta` carry as the
      // success arm above (turn.error carries no metadata slot at all).
      const resultMeta = resultMetaPayload(msg, true);
      if (resultMeta !== undefined) {
        a.emitExt("anthropic", "result-meta", resultMeta);
      }
      if (stashedError !== undefined) {
        // An assistant error frame already decided this turn's close —
        // emit THAT one (the first error that ended the turn), once, never a
        // second turn.error for the same turnId (INV-TURN), with this frame's
        // usage (the success arm's mapping). This arm is only
        // discriminant-validated, so the usage trio is shape-guarded first
        // (SPEC §8.0: a malformed frame must not throw); absent ⇒ no usage key.
        // The guard (`guardedTurnUsage`) covers every property `mapTurnUsage`
        // dereferences — `usage: {}` or a null modelUsage entry would otherwise
        // throw here, after the stash was already consumed.
        const usage = guardedTurnUsage(msg);
        a.closeTurnError(turnId, { ...stashedError, ...(usage !== undefined ? { usage } : {}) });
        return;
      }
      // The usage of the run up to the stop, mapped as on every other close. A run that never
      // called the model reports zeros, which count nothing, so its close carries none.
      const usage = calledNoModel(msg) ? undefined : guardedTurnUsage(msg);
      a.closeTurnError(turnId, {
        message: errors.length > 0 ? errors.join("; ") : subtype,
        code: subtype,
        retriable,
        ...(usage !== undefined ? { usage } : {}),
      });
      return;
    }

    if (msg.type === "system" && msg.subtype === "informational") {
      // spec draft.2 (§8.0 item 21, resolving the fixture-drift ratchet's
      // FLAGSHIP finding): the first-class `notice` home this frame waited
      // for since 2026-07-03. `content`/`level`/`prevent_continuation?` are
      // genuinely conversation/UX-relevant (transcript notices, an
      // explanation for why a turn halted, e.g. a Stop hook denial) — a
      // persisted, user-facing, non-conversational row (the §3 admission
      // test), never model input. The draft.1 `ext.anthropic.informational`
      // carry is RETIRED (superseded, not layered — one carrier per concept,
      // §0.6); note `tool_use_id` was NOT carried by that route, so this
      // promotion is strictly more lossless. Wrapper siblings ride the text
      // block's host-only `_meta` (camelCased per the facet's carry
      // convention; draft.5 §8.0 item 21 — draft.2 through draft.4 placed them
      // in `providerMetadata`, which §12 reserves for values that round-trip to
      // the provider, and a notice is never model input).
      // The open turn, or (between turns) the one this notice opens; the next
      // assistant frame then joins it and its result closes it.
      if (typeof msg.uuid !== "string" || typeof msg.content !== "string") {
        unreadable();
        return;
      }
      const turnId = topTurnId(msg.uuid, undefined);
      const noticeMeta = AgMeta.parse({
        level: msg.level,
        ...(msg.prevent_continuation !== undefined ? { preventContinuation: msg.prevent_continuation } : {}),
        ...(msg.tool_use_id !== undefined ? { toolUseId: msg.tool_use_id } : {}),
      });
      a.openMessage({ id: msg.uuid, role: "notice", turnId, threadId: threadOf(msg.session_id, turnId), noticeSource: "framework" });
      a.contentBlock(msg.uuid, { type: "text", text: msg.content, _meta: noticeMeta });
      a.closeMessage(msg.uuid);
      return;
    }

    if (msg.type === "system" && msg.subtype === "model_refusal_fallback") {
      // Refusal-fallback retraction: the end-of-turn authoritative eviction record —
      // "the complete audit record for the turn" per the field's own doc.
      // Idempotent with the earlier `supersedes`-triggered eviction above (see
      // `retractUuids`'s doc); also the ONLY retraction path when a consumer
      // never observed (or a normalizer instance never processed) the
      // superseding assistant frame's own `supersedes` field directly.
      // INV-MSG: a retraction can name the still-open message — seal it first so
      // `message.end` never trails its own `message.remove`.
      closeUnstreamedMessages();
      closePendingMessage(null);
      const uuids = Array.isArray(msg.retracted_message_uuids) ? msg.retracted_message_uuids : [];
      retractUuids(uuids);
      // The 2026-09-23 re-cut: only the retraction has a core home.
      // A notice yields 0..N `message.remove`s, so there is no single event to
      // hang the rest on. The rest of the frame is the switch itself: `trigger`, `direction`
      // ('retry'; 'revert'/'sticky' are "no longer emitted" per 0.3.280),
      // `scope` ('session'|'local', absent ⇒ 'session' on older CLIs),
      // `original_model`/`fallback_model`, `request_id`, `api_refusal_category`
      // /`_explanation`, `refused_user_message_uuid` (the edit-and-retry target)
      // and the human-readable `content`. Through 0.6.3 it was dropped. It now
      // rides the uniform carry beside its `model_refusal_no_fallback` sibling
      // (SPEC §8 item 22 / §12), the WHOLE frame verbatim, AFTER the removes
      // (the frame is itself "emitted AFTER the retraction"). Item 22 says a
      // mapped frame goes to its home "instead" of the bulk carry. A ruling
      // of 2026-09-23 (SPEC blob bef014c) holds that the clause covers frames
      // whose content that home already conveys, and `message.remove` conveys
      // only the retraction. So the residual fields fall under item 22's
      // no-drop MUST, and the whole frame rides. (A clarifying
      // line for item 22 is queued for review.) `ext.*` is live-only
      // and non-folding, so the second copy of `retracted_message_uuids`
      // cannot double-fold. This is the only producer for the candidate
      // `turn.model-switch` event. Synthetic-only (needs a classifier refusal).
      a.emitExt("anthropic", "frame", { kind: msg.subtype, frame: carryVerbatim(msg) });
      return;
    }

    if (msg.type === "system" && msg.subtype === "permission_denied") {
      // Fixture-drift ratchet finding: this standalone LIVE denial notice is
      // the SAME fact the already-handled `SDKResultMessage.permission_denials[]`
      // aggregate turns into a tool.start+tool.done{denied} pair inside the
      // `<turnId>:denials` carrier (above) — do NOT emit a
      // second pair here (a double fold). Record this frame's
      // richer diagnostic fields only; the aggregate handler consumes them.
      //
      // `decision_reason_code` (CLI 2.1.280, @internal — UNDECLARED in sdk.d.ts
      // at 0.3.280, so read through the JSON boundary, never cast): "A
      // closed-set code for a reason a host can act on, beside
      // decision_reason_type (whose values are unchanged)":
      // 'outside_reads_blocked' (permissions.blockReadsOutsideWorkingDirectories
      // refused the path), 'memory_paused' (/pause-memory has memory paused),
      // 'classifier_transcript_too_long' (the auto-mode classifier's transcript
      // exceeded its context window). "Absent for every other reason; new values
      // are additive" — carried as a string, not enum-gated, camelCased beside
      // its `decisionReasonType` sibling. Fixture-only: the capture harness
      // produces no denials.
      const rawDenied: unknown = msg;
      const decisionReasonCode =
        isJsonObject(rawDenied) && typeof rawDenied["decision_reason_code"] === "string"
          ? rawDenied["decision_reason_code"]
          : undefined;
      if (typeof msg.tool_use_id !== "string" || typeof msg.message !== "string") unreadable();
      deniedLiveByToolUseId.set(msg.tool_use_id, {
        message: msg.message,
        ...(msg.decision_reason_type !== undefined ? { decisionReasonType: msg.decision_reason_type } : {}),
        ...(decisionReasonCode !== undefined ? { decisionReasonCode } : {}),
        ...(msg.decision_reason !== undefined ? { decisionReason: msg.decision_reason } : {}),
        ...(msg.agent_id !== undefined ? { agentId: msg.agent_id } : {}),
      });
      return;
    }

    if (msg.type === "stream_event") {
      // workspace#7: partial-assistant frames (includePartialMessages: true) —
      // token-granular deltas mapped onto the same lifecycles the complete arm
      // produces; see `driveStreamEvent`.
      driveStreamEvent(msg);
      return;
    }

    // Fixture-drift ratchet (2026-07-03 follow-up; 20 arms as of 0.3.319):
    // the carried arms with genuine consumer-facing content and no existing
    // AgJSON home — uniform lossless carry (see `anthropicFrameKind` doc
    // comment above for the full per-arm reasoning, SPEC §8 item 22).
    const carriedKind = anthropicFrameKind(msg);
    if (carriedKind !== undefined) {
      // B-strict: a background sub-run's outcome arrives as task_notification,
      // correlated to its run by tool_use_id (or by task_id through the
      // task_started frame that named it).
      const raw: unknown = msg;
      if (isJsonObject(raw) && raw["type"] === "system" && typeof raw["task_id"] === "string") {
        const taskId = raw["task_id"];
        const named = typeof raw["tool_use_id"] === "string" ? raw["tool_use_id"] : undefined;
        if (raw["subtype"] === "task_started" && named !== undefined) toolUseIdByTaskId.set(taskId, named);
        if (raw["subtype"] === "task_notification") {
          const runKey = named ?? toolUseIdByTaskId.get(taskId);
          const status = raw["status"];
          if (runKey !== undefined && openRuns.has(runKey)) {
            if (status === "completed") closeRun(runKey, { kind: "success" });
            else if (status === "failed") closeRun(runKey, { kind: "error", message: typeof raw["summary"] === "string" && raw["summary"] !== "" ? raw["summary"] : "subagent failed", code: "failed" });
            else if (status === "stopped") closeRun(runKey, { kind: "aborted", reason: "stopped" });
          }
        }
      }
      // The carry rides after the home events this frame produced (a correlated
      // task_notification's nested terminal and subagent.done), SPEC §8.0 item 22.
      a.emitExt("anthropic", "frame", { kind: carriedKind, frame: carryVerbatim(msg) });
      return;
    }

    // A top-level type the union does not declare (see KNOWN_TOP_LEVEL_TYPES):
    // carried whole, never silently dropped. `msg.type` is typed as the union's
    // literals, but the frame is only discriminant-validated at runtime.
    const topLevelType: string = msg.type;
    if (!KNOWN_TOP_LEVEL_TYPES.has(topLevelType)) {
      a.emitExt("anthropic", "frame", { kind: topLevelType, frame: carryUnread(msg) });
      return;
    }

    // A `system` frame whose subtype has no branch above and is not one the
    // facet studied and left uncarried (see STUDIED_UNCARRIED_SYSTEM_SUBTYPES):
    // carried whole, never silently dropped (SPEC §8.0 "MUST NOT silently drop
    // a native event it cannot map"; §8 item 22 names the subtype as the frame
    // kind). The CLI adds subtypes without a d.ts entry, so the next one is
    // carried the day it ships. A subtype that is not a string rides as kind
    // "system".
    if (msg.type === "system") {
      const raw: unknown = msg;
      const subtype = isJsonObject(raw) ? raw["subtype"] : undefined;
      const kind = typeof subtype === "string" ? subtype : "system";
      if (!STUDIED_UNCARRIED_SYSTEM_SUBTYPES.has(kind)) {
        a.emitExt("anthropic", "frame", { kind, frame: carryUnread(msg) });
        return;
      }
    }

    // The studied uncarried variants (the system subtypes above, tool_progress,
    // rate_limit_event) carry no AgJSON-relevant content on this seam → no
    // events.
  }

  /** The stream has ended (flush, or a host error): seal and close all that hangs below the
   *  top-level turn. No content is minted (INV-FLUSH (3)). */
  function endOpenWork(): void {
    // INV-MSG: nothing can continue the deferred message now — seal it with
    // its real usage rather than leaving INV-FLUSH to synthesize a bare
    // `message.end`.
    for (const source of [...pendingBySource.keys()]) closePendingMessage(source, true);
    // A tool.done still held (see `heldStopToolDones`) is not emitted: a
    // flush emits no tool.done. Its tool_result frame rides the `kind:
    // "user"` frame carry instead, verbatim, before every close below
    // (INV-FLUSH (3) allows the graceful-degradation carries there).
    const carriedHeldFrames = new Set<unknown>();
    for (const { frame } of heldStopToolDones.splice(0)) {
      if (carriedHeldFrames.has(frame)) continue;
      carriedHeldFrames.add(frame);
      a.emitExt("anthropic", "frame", { kind: "user", frame: carryVerbatim(frame) });
    }
    heldStopMarker = undefined;
    // B-strict: every subagent run still open closes here with its nested
    // terminal (turn.abort{stream-truncated}, or its stashed API error) and
    // its subagent.done, innermost first.
    abortOpenRuns();
  }

  /**
   * `{type: "__host_error__", code?, message}`, pushed by the host when `query()` throws (SPEC
   * §8.0 host obligation 1). It closes the open turn, or a turn it opens, as turn.error.
   *
   * The SDK also throws AFTER it delivered an error result ("Claude Code returned an error
   * result: …", live at 0.3.348 for max turns and an unknown resume id). That failure already
   * closed its turn, so a second terminal would report it twice: the event then rides
   * ext.anthropic.frame, visible and not folded. Decided on structure, never on the text.
   *
   * It must not be pushed for a cancel of the host's own: the SDK throws then too (live at
   * 0.3.348 and 0.3.358), and flush alone closes the turn as turn.abort.
   */
  function driveHostError(event: { readonly [k: string]: JsonValue }): void {
    if (openTopTurnId === undefined && errorReported) {
      // Only the members the other branch reads, so nothing else the host attached goes out.
      const frame: { [k: string]: JsonValue } = { type: CLAUDE_HOST_ERROR_TYPE };
      for (const k of ["code", "message"]) if (typeof event[k] === "string") frame[k] = publicErrorText(event[k]);
      a.emitExt("anthropic", "frame", { kind: CLAUDE_HOST_ERROR_TYPE, frame });
      return;
    }
    endOpenWork();
    // The app wrote this text for its users, so it goes out, without known forms of keys.
    const code = publicErrorCode(event["code"]);
    const message = typeof event["message"] === "string" && event["message"] !== "" ? publicErrorText(event["message"]) : (code ?? "the run threw an error");
    const turnId = closingTopTurnId(undefined, lastSessionId);
    stashedTurnErrors.delete(turnId);
    refusedTurns.delete(turnId);
    a.closeTurnError(turnId, { message, ...(code !== undefined ? { code } : {}) });
    errorReported = true;
  }

  return {
    push(original: JsonValue): AgEvent[] {
      framesSeen++;
      limit = readLimit();
      // A refusing hook's command and the words of a failure first, so that no copy of them is mapped below.
      const native = failureWords(options.carryAgentInstructions === true ? original : withoutHookCommand(original));
      // `native` is already plain JSON: withAtomicPush (createClaudeNormalizer)
      // ran core's toJsonValueSafe on it before this push (SPEC:933; a JSON
      // frame is the same reference, anything else its JSON form).
      const frame = native;
      // A held Stop candidate (see `heldStopToolDones`): the marker frame keeps
      // it held for the turn's result to decide. A frame that continues the
      // turn releases it unchanged before that frame is handled; a result
      // decides it, and any other frame leaves it held.
      if (heldStopToolDones.length > 0) {
        const marker = heldStopMarker === undefined ? interruptForToolUseMarker(frame) : undefined;
        if (marker !== undefined) heldStopMarker = marker;
        else if (continuesTopLevelTurn(frame)) releaseHeldToolDones();
      }
      if (isJsonObject(frame) && frame["type"] === CLAUDE_HOST_ERROR_TYPE) {
        driveHostError(frame);
        return a.drain();
      }
      if (isJsonObject(frame) && typeof frame["session_id"] === "string") lastSessionId = frame["session_id"];
      if (!isSDKMessage(frame)) {
        // Graceful guard (SPEC §8.0): route the raw payload through the lossless
        // vendor channel rather than throwing. Nest under `native` so a payload
        // that carries its own `type` key (the common malformed-SDKMessage shape
        // that lands here) does NOT clobber the `ext.anthropic.unparsed` event type
        // (emitExt spreads object payloads at the top level).
        // A copy: `frame` IS the host's object when it was already JSON, and
        // this raw channel would otherwise emit it by reference. JsonValue.parse
        // copies and, like every other carry here, drops an own "__proto__"
        // (2026-09-24, matching the openai facet's ddde89d and the 0.6.6
        // reserved-key rule a76277c: an emitted map carries no own __proto__).
        a.emitExt("anthropic", "unparsed", { native: carryUnread(frame) });
        return a.drain();
      }
      drive(frame);
      reportUnreadable();
      return a.drain();
    },
    flush(): AgEvent[] {
      endOpenWork();
      // A turn whose assistant error frame stashed its close but whose
      // result frame never arrived still closes as that turn.error (no usage:
      // only a result carries the turn's), never as INV-FLUSH's synthesized
      // turn.abort — the outcome the frame's own close used to produce.
      for (const [turnId, stashed] of stashedTurnErrors) {
        a.closeTurnError(turnId, { ...stashed });
      }
      stashedTurnErrors.clear();
      refusedTurns.clear();
      return a.flush();
    },
  };
}

// What a rebuild needs of a frame (core's `remember`): of a tool result's text only
// that there was one. No later frame is compared with it, and a rebuild drops its
// output. A failed result stays whole: it can be held and sent with a later frame
// (see `heldStopToolDones`). The call's id stays at any length, because state is keyed
// by it. Short strings stay, because `tool_use_result` also says whether a subagent runs
// in the background. The limit only says how much text to keep: what makes this safe is
// that nothing reads a successful result's text later.
const REMEMBERED_STRING = 200;
function withoutLongStrings(v: JsonValue): JsonValue {
  if (typeof v === "string") return v.length > REMEMBERED_STRING ? "" : v;
  if (Array.isArray(v)) return v.map(withoutLongStrings);
  return isJsonObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withoutLongStrings(x)])) : v;
}
function rememberFrame(frame: unknown): unknown {
  if (!isJsonObject(frame) || frame["type"] !== "user") return frame;
  const message = frame["message"];
  const content = isJsonObject(message) ? message["content"] : undefined;
  if (!isJsonObject(message) || !Array.isArray(content)) return frame;
  const isResult = (b: JsonValue): b is { readonly [k: string]: JsonValue } => isJsonObject(b) && b["type"] === "tool_result";
  const shortened = (b: { readonly [k: string]: JsonValue }): JsonValue => ({
    ...b,
    ...Object.fromEntries(Object.entries(b).filter(([k]) => k !== "tool_use_id").map(([k, x]) => [k, withoutLongStrings(x)])),
  });
  const failed = (b: JsonValue): boolean => isJsonObject(b) && b["is_error"] === true;
  if (!content.some(isResult) || content.some(failed)) return frame;
  return {
    ...frame,
    message: { ...message, content: content.map((b) => (isResult(b) ? shortened(b) : b)) },
    ...(frame["tool_use_result"] !== undefined ? { tool_use_result: withoutLongStrings(frame["tool_use_result"]) } : {}),
  };
}

/**
 * Build the Claude-facet normalizer: the inner normalizer wrapped in core's
 * withAtomicPush (the guard ruling, 2026-09-24, binding). push() never
 * throws (SPEC:933):
 *  - each native is first read as plain JSON (core toJsonValueSafe): a host
 *    may hand in the in-process object, whose members need not be JSON (an
 *    undefined member, a Date, NaN, a BigInt, a function, a cycle); a JSON
 *    frame passes by reference, anything else folds exactly as its JSON form,
 *    which is what every capture already is (the SDK itself parses the CLI's
 *    NDJSON, so no 0.3.280 SDK frame needs it);
 *  - an envelope-valid but malformed frame (a required field missing or
 *    mistyped below the isSDKMessage discriminants: 61 single-point fuzz
 *    mutants of the corpus's 25 frame shapes threw, from ~17 sites, most after
 *    the frame had emitted) no longer throws: its partial batch is discarded
 *    with its state (the inner is rebuilt and re-driven from the journal) and
 *    one core `error {message: "normalizer error", code: <constructor name>}`
 *    takes the next seq. Over every committed native it fires zero times
 *    (e2e agents/claude-agent-sdk/guard.corpus.test.ts).
 * The fallback id stem is held HERE, outside the rebuild's factory: drawn at
 * most once, and only when a fallback id is first needed, so the common path
 * never touches randomness (core's atomic-guard differential runs with it
 * poisoned) and a rebuild re-reads the same stem.
 */
export function createClaudeNormalizer(options: ClaudeNormalizerOptions = {}): Normalizer {
  checkTargetRevision(options.target, ACCEPTED_REVISIONS);
  checkCarryErrorText(options.carryErrorText);
  const instructions: unknown = options.carryAgentInstructions;
  if (instructions !== undefined && typeof instructions !== "boolean") throw new UnsupportedOptionError("carryAgentInstructions", "true or false");
  let stem = options.invokeId;
  const invokeStem = (): string => (stem ??= `claude_${mintInvokeNonce()}`);
  const guarded = withAtomicPush(() => createInnerClaudeNormalizer(options, invokeStem), { remember: rememberFrame, errorMessages: options.carryErrorText === true });
  if (options.carryAgentInstructions === true) return guarded;
  return { push: (native) => withoutAddedText(guarded.push(native)), flush: () => withoutAddedText(guarded.flush()) };
}

export default createClaudeNormalizer;
export { mapStopReason };

export { PACKAGE } from "./version.js";
