/**
 * `@silverprotocol/vercel-ai` — AgJSON normalizer for the Vercel AI SDK.
 *
 * Normalizes the `streamText` result's `fullStream` (v7: also `result.stream`)
 * — the `TextStreamPart` union — into AgJSON events. fullStream is the
 * in-process analog of the other three facets' inputs and the only Vercel
 * surface carrying typed usage (`finish-step.usage` / `finish.totalUsage`).
 *
 * DESIGN: docs/plans/2026-07-14-vercel-ai-facet-brief.md (private workspace)
 * — event mapping table + decision sheet. Every wire shape below was
 * captured from REAL ai@7.0.26 fullStream output (keyless MockLanguageModelV3
 * runs, 2026-07-20), which corrected the survey in three places:
 *  - `text-delta`/`reasoning-delta` carry `text`; `tool-input-delta` carries
 *    `delta` (asymmetric on the real wire);
 *  - `start-step` carries NO response id — `{request, warnings}` only. The
 *    step's response identity (`id`, `modelId`) surfaces at
 *    `finish-step.response`, so message ids are minted synthetically at open
 *    (`msg_<turnId>_s<k>`) and the response identity lands as a
 *    `message.metadata` event at close;
 *  - fullStream `finishReason` is a flat string with a sibling
 *    `rawFinishReason` (the `{unified, raw}` object form exists only on the
 *    model-spec chunk grammar).
 *
 * Anchoring: one `streamText` invocation = ONE turn. The threadId is
 * the host's `threadId` option, else the fixed placeholder `"vercel"` (the
 * fullStream carries no thread id). One message PER
 * STEP: opened at `start-step`, sealed at `finish-step` with that step's
 * `usage`; `turn.done.usage` = `finish.totalUsage` VERBATIM (never summed,
 * `cumulative` absent). `step.start`/`step.done` ride as fold-neutral live
 * markers.
 *
 * Errors have three arms (all empirically captured):
 *  A. in-band `error` part with a later `finish` — non-terminal advisory
 *     `error` event, then the turn closes via `turn.error` (finishReason
 *     `"error"`) or `turn.done` (provider recovered and finished normally);
 *  B. in-band `error` part and the stream just ENDS (doStream rejection:
 *     `[start, error]`, no finish) — `flush()` self-seals the turn as
 *     `turn.error` with the stashed message;
 *  C. a raw throw out of `for await (fullStream)` (transport failure) — the
 *     HOST wraps iteration and pushes a `{type: VERCEL_HOST_ERROR, message}`
 *     sentinel (OpenAIHostError pattern), which closes message + turn.
 * Since ai@7.0.80 every provider mid-stream `error` payload reaches fullStream
 * wrapped in a `StreamProviderError` (own enumerable `type`/`code`/
 * `statusCode`/`isRetryable`/`data`; `data` = the raw provider frame). Arms A/B
 * project its `code`/`type` and `isRetryable` onto the AgJSON `code` /
 * `retriable` fields (see `errFields`); pre-7.0.80 string/plain-Error payloads
 * normalize byte-identically. Two more 7.0.66→7.0.90 runtime changes are
 * facet-NEUTRAL, recorded here only: 7.0.70 stops automatic tool execution
 * after finishReason length/content-filter/error/other (the step still closes
 * via finish-step/finish, so message + turn seal normally; a resultless tool
 * call rides as tool.start/args with no tool.done — carried as-is), and 7.0.76
 * renames a text id that an earlier step's TEXT used, and the same for reasoning.
 * It does not compare the two kinds, and an older ai (6.0.0) renames nothing.
 * Providers that number a step's blocks from 0 whatever their kind (Anthropic,
 * Google, Bedrock, Cohere) therefore still repeat an id: thinking 0 in one step,
 * text 0 in the next (seen live at ai 6.0.353 and 7.1.7). Block ids must be
 * unique within an invoke (SPEC INV-BLOCK), so a repeated one is emitted under a
 * derived id, `<message id>:<id>`; the first use keeps the SDK's id.
 * ai@7.0.94 (changeset 36b3364) added streamText-side enforcement of
 * `toolChoice` `required`/`tool`: when a step does not satisfy it, the SDK
 * enqueues an IN-BAND `error` part carrying a `ToolChoiceViolationError` right
 * after the model's terminal chunk. No new part type — the enforcement is only
 * a new PRODUCER of the existing `error` part. Both shapes are FIXTURE-ONLY:
 * the e2e capture agent never sets `toolChoice`, so neither can fire live.
 *  - shape A, zero qualifying tool calls ⇒ `error`,
 *    `finish-step{finishReason:'error'}`, `finish{finishReason:'error',
 *    totalUsage}`: the arm-A2 close, which forwards `totalUsage` onto
 *    `turn.error.usage` (the step really did burn tokens before violating).
 *    Unchanged on fullStream by ai@7.0.108;
 *  - shape B, a call to a DIFFERENT tool ⇒ since ai@7.0.108 (changeset
 *    ccf98e7) the violating step's internal `model-call-end` carries
 *    finishReason `'error'`, which the tool executor treats as
 *    execution-not-allowed: the wrong tool is NOT executed, the loop does not
 *    continue, and the run converges on the shape-A close — `tool-call`,
 *    `error`, `finish-step{error}`, `finish{error, totalUsage}` ⇒
 *    tool.start/args/assembled with NO tool.done (the 7.0.70 resultless-call
 *    shape above), the advisory `error`, then `turn.error` with usage. The
 *    existing arms already produce that; no facet code is specific to it.
 *    HISTORICAL (ai 7.0.94–7.0.107 only): the wrong tool still executed and a
 *    second step ran, so the run closed `turn.done{stop}`; `stashedError` is
 *    cleared at every `finish`, so the advisory did not leak into that close.
 *
 * Tool approval (ai>=7.0.102, changeset 8b92ba9): an automatically DENIED call
 * (`toolApproval` resolving `'denied'`) now also enqueues `tool-output-denied`
 * inside the step, after the `tool-approval-request{isAutomatic}` /
 * `tool-approval-response{approved:false, reason}` pair. That part HAS an
 * AgJSON home (SPEC §8 item 22 routes such frames to it): `tool.done
 * {outcome:"denied"}` (ToolOutcome; SPEC Pattern 4), content = the denial
 * `reason` the model receives, when the preceding approval response carried
 * one. streamText's initial pass also emits `tool-output-denied` for approvals
 * denied in a PREVIOUS call; that id has no tool.start in this turn, and it
 * settles as a bare tool.done exactly like the initial pass's prior-call
 * `tool-result` / `tool-error`. All three settle a PRIOR-CALL id (one with no
 * tool.start in this invoke) the same way (draft.5, the c20 leg, §10 item 47): the
 * tool.done names its own message, `messageId: "<turnId>:<toolCallId>:result"`
 * (a server can use a call id again in a later reply), and the invoke's own turn,
 * so the result folds into a role:"tool" message of this turn even though it arrives before the first start-step. Through 0.7.x it
 * had no messageId and the Reducer parked it. Fixture-only: the capture agent
 * sets no `toolApproval`.
 *
 * Waiting for a person (SPEC §6 Pattern 4, §7): a `tool-approval-request` that
 * the host's policy did not answer itself (`isAutomatic` is not true) is one
 * `hitl.ask {kind:"approval"}`, and a run that finishes with one unanswered
 * closes `turn.done {outcome:"paused", asks}`, not success.
 *  - `askId` is the SDK's `approvalId`: the SDK finds the answer by it and throws
 *    on any other.
 *  - The pause is read from the unanswered ask, never from the finish reason (a
 *    tool the PROVIDER runs asks under `stop`) nor from `stoppedBy` (ai>=7.0.181
 *    only). `finishReason` is `"paused"` for `stop` and `tool-calls`; a reply cut
 *    short (`length`, `content-filter`, `other`) keeps its own reason. The SDK
 *    takes an answer to such a request too.
 *  - A run the SDK reports as errored, interrupted or aborted keeps that close. An
 *    older ai reports some of those as `other` (6.0.0 a failed reply, all before
 *    7.0.149 a cut-off one), and they pause like any other.
 *  - For a tool the provider runs, the ask's `metadata` says so
 *    (`vercel/providerExecuted`). Its approved result comes back under a NEW call
 *    id, because that is how the SDK reports it.
 *  - The request's `signature` (ai 7) is in no event: whoever holds it can replay
 *    the approval, and the host has it in its native history. Leaving it out is
 *    this package's choice.
 *  - A request that became an ask has no `ext.vercel.frame`: the ask is its home.
 *  - No ask, frame only: an automatic request; one whose `approvalId` is not a
 *    non-empty string; and a repeated `approvalId`.
 *
 * Lossless posture (Tenet 6): `push()` never throws. Unknown part types ride
 * `ext.vercel.frame{kind, frame}` (v7 adds `custom`, `reasoning-file`,
 * `tool-approval-response`: a denying response's `reason` is
 * only READ, for the `tool-output-denied` close above, and the part itself
 * still rides the frame carry; also v0-DEFERRED: `source`, `file`, `raw` —
 * carried, not yet mapped to first-class blocks). A finish's `stoppedBy`
 * rides `ext.vercel.stopped-by{stoppedBy}` before the close. Guard failures ride
 * `ext.vercel.unparsed{native}`. `ai` is an OPTIONAL peer, never imported.
 */

import type { AgCitation, AgEvent, AgFinishReason, AgOpaque, AgOpaqueKind, AgPausedAsk, AgUsage, JsonValue, Normalizer, ReadLimit } from "@silverprotocol/core";
import { AgProviderMeta, StreamAssembler, checkCarryErrorText, publicErrorCode, publicErrorText, toJsonValueSafe, readLimit, AGJSON_VERSION, checkTargetRevision } from "@silverprotocol/core";
import { cleanedRaw, cleanedResult, saysError, unreadable, downloadFailed, failure, withoutFailureText, withoutKnownKeys, withoutKnownKeysInFrame, withoutSignedRequests } from "./failure-text.js";
import { isFailedMcpResult, type McpResult, readMcpResult } from "./mcp-result.js";

// ─── host-boundary sentinel (error arm C) ────────────────────────────────────

/** Sentinel `type` the HOST pushes when `for await (fullStream)` itself throws
 *  (transport failure — bypasses even streamText's `onError`). Wrap iteration:
 *  `try { for await (const p of stream) out.push(...n.push(p)) } catch (e) {
 *     out.push(...n.push({ type: VERCEL_HOST_ERROR, message: "stream failed" })) }`
 *  `message` is emitted as the host writes it, without known keys: write a text of
 *  your own, not the thrown error's, which can quote a URL or a remote answer whole.
 *  An error object in its place, or marked with this type and pushed itself, counts as a
 *  failure the framework worded. A `code` goes out too, if it is one. */
export const VERCEL_HOST_ERROR = "__host_error__";

// ─── input contract — structural projection of the fullStream envelope ───────

/** The one invariant every `TextStreamPart` shares: a string `type` discriminant. */
export interface VercelStreamPart {
  type: string;
  [k: string]: unknown;
}

/** JSON-materialize ANY input without ever throwing (Tenet 6). Core's
 *  toJsonValueSafe keeps JSON semantics per node and degrades only the node
 *  that cannot be JSON (a cycle → "[Circular]", a BigInt → its string), so a
 *  live value never collapses whole. The earlier `String(v)` fallback turned
 *  an entire tool output into "[object Object]". toJsonValueSafe returns
 *  plain input BY REFERENCE, so the result is copied: withoutProtoKeys builds
 *  a new array or object at every node, so an emitted event never shares an
 *  object with the host's part (0.6.7's toJsonValue was a deep copy too), and
 *  a host that reuses or mutates its tool input, output or frame after push()
 *  cannot change an event already emitted. No global structuredClone.
 *  An Error in it keeps its name and codes, and its message only with `errorMessages`. */
function safeJson(v: unknown, errorMessages: boolean): JsonValue {
  return withoutProtoKeys(toJsonValueSafe(v, { errorMessages }));
}

/** `v` with every member named `__proto__` dropped at any depth, its siblings
 *  kept, as a new value: a JSON object can hold such a member as data, and the
 *  facet emits none, as core's ingest copy keeps none. */
function withoutProtoKeys(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutProtoKeys);
  if (typeof v === "object" && v !== null) {
    const out: { [k: string]: JsonValue } = {};
    for (const [k, x] of Object.entries(v)) if (k !== "__proto__") out[k] = withoutProtoKeys(x);
    return out;
  }
  return v;
}

/** True for a non-null, non-array object carrying a string `type` (guard idiom
 *  shared with the OpenAI facet — envelope-only; arm payloads are validated by
 *  the drive switch per-arm, widen-don't-cast). */
function isVercelStreamPart(v: unknown): v is VercelStreamPart {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    typeof (v as { type?: unknown }).type === "string"
  );
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** @ai-sdk/mcp puts the name of its client on every call and result of its tools. */
const isFromMcp = (part: { [k: string]: unknown }): boolean => typeof rec(part["toolMetadata"])?.["clientName"] === "string";

/**
 * The result of a tool that came from an MCP client. `@ai-sdk/mcp` marks every one of its parts with
 * `toolMetadata.clientName`; the shape alone is not enough, because an ordinary tool can return an object of
 * the same shape.
 */
function mcpToolResult(part: { [k: string]: unknown }, output: JsonValue, carryReason: boolean): McpResult | undefined {
  return isFromMcp(part) ? readMcpResult(output, carryReason) : undefined;
}
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** The provider credit-token keys (either spelling) a verbatim carry deletes. */
const CREDIT_TOKEN_KEYS = new Set(["fallback_credit_token", "fallbackCreditToken"]);

/**
 * `v` with every provider credit-token key deleted at any depth, and every
 * member named `__proto__` (an assignment by that name would set the copy's
 * prototype); everything else is kept verbatim (SPEC §13.10: a provider credit
 * token is never emitted). Anthropic's refusal stop details can hold one, in the API's
 * snake_case or a provider's camelCase spelling. From @anthropic-ai/sdk 1.25.0 they can
 * also hold a `resumption` object whose `token` continues the turn, so the `token` key of
 * an object (or of each object in an array) under a `resumption` key is deleted too. Any
 * other key named `token` is kept.
 */
function withoutCreditTokens(v: JsonValue): JsonValue {
  if (Array.isArray(v)) return v.map(withoutCreditTokens);
  if (typeof v === "object" && v !== null) {
    const out: { [k: string]: JsonValue } = {};
    for (const [k, x] of Object.entries(v)) {
      if (CREDIT_TOKEN_KEYS.has(k) || k === "__proto__") continue;
      const kept = withoutCreditTokens(x);
      // The signature of an approval request, as a part or on a tool part of a UI message: a credential.
      if (k === "signature" && v["type"] === "tool-approval-request") continue;
      if (k === "approval" && typeof kept === "object" && kept !== null && !Array.isArray(kept)) delete kept["signature"];
      if (k === "resumption") {
        for (const o of Array.isArray(kept) ? kept : [kept]) if (typeof o === "object" && o !== null && !Array.isArray(o)) delete o["token"];
      }
      out[k] = kept;
    }
    return out;
  }
  return v;
}

const rec = (v: unknown): { [k: string]: unknown } | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as { [k: string]: unknown }) : undefined;

/**
 * The part's AI SDK `providerMetadata` bag, verbatim, as AgProviderMeta — or
 * undefined when the part has none. Never throws (Tenet 6): a circular or
 * unserializable bag degrades to a string in safeJson, and only a
 * materialized object is carried.
 */
function partProviderMeta(part: VercelStreamPart, carryReason: boolean, limit: ReadLimit): AgProviderMeta | undefined {
  if (part["providerMetadata"] === undefined) return undefined;
  const meta = rec(withoutKnownKeys(withoutCreditTokens(safeJson(part["providerMetadata"], carryReason)), limit));
  if (meta === undefined) return undefined;
  const parsed = AgProviderMeta.safeParse(meta);
  return parsed.success ? parsed.data : undefined;
}

/** The text of an error this facet has no text for. */
const UNKNOWN_ERROR_TEXT = "Unknown error";

/** The AI SDK's own marker on its download error, the one its `DownloadError.isInstance` tests. */
const DOWNLOAD_ERROR = "AI_DownloadError";
const DOWNLOAD_ERROR_MARKER = Symbol.for(`vercel.ai.error.${DOWNLOAD_ERROR}`);

/** How many values the walk below reads, and how many characters errText compares, before each gives up. Far above any
 *  real error; they stop one built to be endless, such as a `cause` that is a new error on every read. */
const WALK_STEPS = 50_000;
const WALK_CHARS = 50_000_000;

type Bag = { readonly [k: string]: unknown };

/** The AI SDK download errors (@ai-sdk/provider-utils) in `roots`: themselves, and those in their `error`, `cause`,
 *  `lastError` (AI_RetryError) and `errors`, at any depth, cycle-safe. Never throws. `whole` is false when the roots
 *  were not read to the end (a read threw, or the budget ran out): one may then be missing from `found`. */
function downloadErrorsIn(...roots: unknown[]): { found: Bag[]; whole: boolean } {
  const found: Bag[] = [];
  try {
    const seen = new Set<unknown>();
    const todo = [...roots];
    let steps = 0;
    while (todo.length > 0) {
      if (++steps > WALK_STEPS) return { found, whole: false };
      const bag = rec(todo.pop());
      if (bag === undefined || seen.has(bag)) continue;
      seen.add(bag);
      if (Reflect.get(bag, DOWNLOAD_ERROR_MARKER) === true || bag["name"] === DOWNLOAD_ERROR) found.push(bag);
      const { error, lastError, cause, errors } = bag;
      for (const next of [error, lastError, cause]) if (next !== undefined) todo.push(next);
      if (!Array.isArray(errors)) continue;
      const count = errors.length;
      if (todo.length + count > WALK_STEPS) return { found, whole: false }; // never part of a list: the rest could hold one
      for (let i = 0; i < count; i++) todo.push(errors[i]);
    }
    return { found, whole: true };
  } catch {
    return { found, whole: false };
  }
}

/**
 * Render any error-ish value to a message string, never throwing.
 *  - The AI SDK's download error: a fixed text with the HTTP status, if it has
 *    one. So does a value whose own text repeats the `url` or the message of
 *    one it holds.
 *  - Any other Error: its own message. A string: itself.
 *  - Any other object: its `message`, its `error.message` or its `error`, when
 *    that is a string, else a fixed text. The value is never written out whole:
 *    a thrown object can hold the request that failed.
 *  - A value that was not read to the end, unless one of the above download
 *    errors was found: the neutral fixed text, never its own.
 * LIMITS. A download error is known by the SDK's marker or by its `name`, which
 * a JSON copy keeps. A copy that keeps neither (its text alone, `String(e)`,
 * `structuredClone(e)`, a new Error of its message, an abort reason, which the
 * SDK itself turns to a string) is not known for one, and its text is emitted
 * as any other. "Repeats" is exact: a value that quotes the URL in another
 * spelling keeps its text.
 */
function errText(v: unknown): string {
  try {
    if (typeof v === "string") return v;
    const bag = rec(v);
    if (bag === undefined) return typeof v === "object" && v !== null || typeof v === "function" ? UNKNOWN_ERROR_TEXT : String(v);
    // Each member is read once: a second read could differ from the one that was checked.
    const { message, error } = bag;
    const text = str(message) ?? (v instanceof Error ? undefined : str(rec(error)?.["message"]) ?? str(error));
    const { found, whole } = downloadErrorsIn(v, error);
    let budget = WALK_CHARS;
    for (const d of found) {
      if (d !== bag) {
        if (text === undefined) break;
        if ((budget -= text.length) < 0) return UNKNOWN_ERROR_TEXT;
        if (![d["url"], d["message"]].some((t) => typeof t === "string" && t !== "" && text.includes(t))) continue;
      }
      return downloadFailed(num(d["statusCode"]));
    }
    return whole && text !== undefined ? text : UNKNOWN_ERROR_TEXT;
  } catch {
    return UNKNOWN_ERROR_TEXT;
  }
}

/** The AI SDK's parts that this package sends whole and that hold content. */
const KNOWN_CONTENT = new Set(["source", "file", "reasoning-file", "steering-message", "raw", "tool-approval-request", "tool-approval-response"]);

/** A native for a raw carry: as is, less the provider tokens withoutCreditTokens deletes, and with a part's `error`, or a
 *  value that is an Error itself, reduced to its name, code and text. The text is the fixed one unless the app asked for
 *  reasons, and a value that can't be read to the end is reduced like an error. LIMIT: one held under another member (not `error`, `cause`, `lastError` or `errors`) rides with it. */
function carried(v: unknown, carryReason: boolean): JsonValue {
  const plain = (e: unknown) => {
    const { found, whole } = downloadErrorsIn(e);
    return whole && found.length === 0;
  };
  const brief = (e: unknown): JsonValue => {
    const { message, code } = errFields("request", e, carryReason);
    return { name: publicErrorCode(errName(e)) ?? "Error", message, ...(code !== undefined ? { code } : {}) };
  };
  try {
    const bag = rec(v);
    if (v instanceof Error) return brief(v);
    if (bag === undefined) return plain(v) ? withoutCreditTokens(unreadable(safeJson(v, carryReason), carryReason)) : brief(v);
    // Live download errors first: as JSON they no longer say what they are. Each member is read once.
    const members = Object.entries(bag);
    if (!plain(Object.fromEntries(members.filter(([k]) => !saysError(k))))) return brief(v);
    const reduced = (x: unknown): unknown => (Array.isArray(x) ? x.map(reduced) : plain(x) ? x : brief(x));
    const json = safeJson(Object.fromEntries(members.map(([k, x]) => [k, saysError(k) ? reduced(x) : x])), carryReason);
    return KNOWN_CONTENT.has(str(bag["type"]) ?? "") ? withoutKnownKeysInFrame(withoutCreditTokens(json), readLimit()) : withoutCreditTokens(unreadable(json, carryReason));
  } catch {
    // Not readable: reduced whole, below.
  }
  return brief(v);
}

/** An `Error` of this realm or of another one. */
const isError = (v: unknown): boolean => v instanceof Error || Object.prototype.toString.call(v) === "[object Error]";

/** An error's own name, never throwing. */
function errName(v: unknown): string {
  try {
    return str(rec(v)?.["name"]) ?? "Error";
  } catch {
    return "Error";
  }
}

/** The AgJSON `error` / `turn.error` payload fields this facet populates. */
interface ErrorFields {
  message: string;
  code?: string;
  retriable?: boolean;
}

/**
 * Project an error-ish value to `ErrorFields`, never throwing. `message` is
 * the fixed text, or `errText(v)` cleaned when the app asked for reasons.
 *
 * `code` / `retriable` are populated only when `v` is an Error or plain object
 * exposing the `StreamProviderError` fields ai>=7.0.80 wraps every provider
 * mid-stream `error` payload in (own enumerable `type`, `code`, `statusCode`,
 * `isRetryable`, `data`; @ai-sdk/openai emits them for Responses `error` SSE
 * events and `response.failed`):
 *  - `code` = `publicErrorCode(code)` — the provider-defined code (string or number,
 *    stringified), if it is one. `type` is deliberately NOT a fallback: on the real wire it
 *    is the SSE envelope name (`'error'` for an OpenAI Responses error frame),
 *    not an error classification, and would masquerade as a code;
 *  - `retriable` = `isRetryable`. NOTE: the AI SDK INFERS `isRetryable` from
 *    `statusCode` (408/409/429/>=500) — or from well-known message text — when
 *    the provider frame omits it, so `retriable` is an SDK judgement, not
 *    necessarily a provider assertion. Carried verbatim; consumers wanting the
 *    provider's own word must read the raw frame.
 * A value without those fields projects to `{message}` alone, so pre-7.0.80
 * payloads (and plain Errors / strings) carry no other member.
 */
function errFields(what: "request" | "tool", v: unknown, carryReason: boolean): ErrorFields {
  const text = errText(v);
  const out: ErrorFields = failure(what, text, undefined, carryReason);
  try {
    const bag = rec(v); // an Error instance is an object too — own props read as-is
    if (bag === undefined) return out;
    const { code, isRetryable } = bag;
    Object.assign(out, failure(what, text, code, carryReason));
    if (typeof isRetryable === "boolean") out.retriable = isRetryable;
  } catch {
    // A member that throws when read is left out; the message stands.
  }
  return out;
}

// ─── wire → AgJSON value mapping ─────────────────────────────────────────────

/** fullStream `LanguageModelUsage` (flat tokens + detail bags — verified
 *  ai@7.0.26) → AgUsage. `cumulative` deliberately ABSENT (totalUsage is
 *  carried verbatim on the turn-terminal — `turn.done` or `turn.error`; per-step
 *  usage rides message.end). Spec §4
 *  (draft.3): `outputTokens` is reasoning-INCLUSIVE upstream (ai normalizes
 *  every provider — Google included since v6 — to total + {text, reasoning}
 *  details), so it is copied verbatim and `outputTokenDetails.reasoningTokens`
 *  lands on `reasoningTokens` as the breakdown; `totalTokens` is copied from
 *  the framework wire (ai synthesizes it), never computed here. */
function mapUsage(v: unknown): AgUsage | undefined {
  const u = rec(v);
  if (u === undefined) return undefined;
  const inDet = rec(u["inputTokenDetails"]);
  const outDet = rec(u["outputTokenDetails"]);
  const out: AgUsage = {
    ...(num(u["inputTokens"]) !== undefined ? { inputTokens: num(u["inputTokens"]) } : {}),
    ...(num(u["outputTokens"]) !== undefined ? { outputTokens: num(u["outputTokens"]) } : {}),
    ...(num(u["totalTokens"]) !== undefined ? { totalTokens: num(u["totalTokens"]) } : {}),
    ...(num(inDet?.["cacheReadTokens"]) !== undefined
      ? { cacheReadTokens: num(inDet?.["cacheReadTokens"]) }
      : {}),
    ...(num(inDet?.["cacheWriteTokens"]) !== undefined
      ? { cacheWriteTokens: num(inDet?.["cacheWriteTokens"]) }
      : {}),
    ...(num(outDet?.["reasoningTokens"]) !== undefined
      ? { reasoningTokens: num(outDet?.["reasoningTokens"]) }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** fullStream finishReason strings → AgFinishReason. `"error"` never reaches
 *  this map — it routes to `turn.error` in the `finish` arm. */
function mapFinishReason(v: unknown): AgFinishReason {
  switch (str(v)) {
    case "stop":
      return "stop";
    case "tool-calls":
      return "tool_call";
    case "length":
      return "token_limit";
    case "content-filter":
      return "safety_blocked";
    case "other":
      return "other";
    default:
      return "unknown";
  }
}

/**
 * `turn.done.finishReasonRaw` (draft.4, SPEC §8.0 graceful degradation, §10
 * item 23): the native reason verbatim, set ONLY when the mapping fell back
 * to `"other"`/`"unknown"`. A real mapping sets nothing.
 * The native value is the provider's `rawFinishReason` on the `finish` part,
 * which is what ai itself could not map when it reports `"other"`. With no
 * `rawFinishReason`, an unrecognized unified `finishReason` (a future ai
 * value, mapped to `"unknown"`) is carried instead; a bare unified `"other"`
 * carries nothing, since it would only repeat the fallback.
 */
function fallbackFinishReasonRaw(
  mapped: AgFinishReason,
  part: { [k: string]: unknown },
): string | undefined {
  if (mapped !== "other" && mapped !== "unknown") return undefined;
  const raw = str(part["rawFinishReason"]);
  if (raw !== undefined) return publicErrorText(raw);
  const unified = mapped === "unknown" ? str(part["finishReason"]) : undefined;
  return unified === undefined ? undefined : publicErrorText(unified);
}

// ─── factory ──────────────────────────────────────────────────────────────────

/** A provider's replay value for a reasoning block (SPEC §5, the `reasoning.opaque` row). */
type Seal = { kind: AgOpaqueKind; value: string; provider: string };

/** `providerMetadata.<provider>` members that hold one, and what each is. */
const END_SEALS: ReadonlyArray<readonly [string, AgOpaqueKind]> = [
  ["reasoningEncryptedContent", "encrypted"],
  ["signature", "signature"],
  ["thoughtSignature", "signature"],
  ["redactedData", "redacted"],
];
const STREAM_SEALS = END_SEALS.filter(([member]) => member !== "reasoningEncryptedContent");

/** The seals a part's metadata holds, or undefined. Google gives one value under two provider names; it goes out once.
 *  Should a bag hold two different ones, the fold keeps the last. */
function sealsOf(part: { [k: string]: unknown }, members: typeof END_SEALS): Seal[] | undefined {
  const out: Seal[] = [];
  for (const [provider, entry] of Object.entries(rec(part["providerMetadata"]) ?? {})) {
    if (provider === "__proto__") continue;
    for (const [member, kind] of members) {
      const value = str(rec(entry)?.[member]);
      if (value === undefined || (value === "" && kind !== "encrypted")) continue;
      if (member === "thoughtSignature" && out.some((s) => s.value === value)) continue;
      out.push({ kind, value, provider });
    }
  }
  return out.length > 0 ? out : undefined;
}

/** Gemini's `thoughtSignature` on a part, under whichever provider name it came. */
function thoughtSignature(part: { [k: string]: unknown }): string | undefined {
  return sealsOf(part, [["thoughtSignature", "signature"]])?.[0]?.value;
}

/** What Google reads back from a signed tool result. */
const RESULT_MEMBERS = ["thoughtSignature", "serverToolCallId", "serverToolType"];

/** The named members of the provider bags that hold a `thoughtSignature`, as `providerMetadata`; nothing else a
 *  provider put beside it. */
function signedMeta(part: { [k: string]: unknown }, members: readonly string[]): { providerMetadata?: AgProviderMeta } {
  const signed = Object.entries(rec(part["providerMetadata"]) ?? {}).flatMap(([provider, entry]) => {
    const bag = rec(entry);
    if (provider === "__proto__" || !str(bag?.["thoughtSignature"])) return [];
    const kept = members.flatMap((m) => {
      const v = str(bag?.[m]);
      return v === undefined ? [] : [[m, v] as const];
    });
    return [[provider, Object.fromEntries(kept)] as const];
  });
  return signed.length > 0 ? { providerMetadata: AgProviderMeta.parse(Object.fromEntries(signed)) } : {};
}

/** Ask `metadata` key: the PROVIDER runs this call (a hosted MCP tool). An answer goes to the SDK like any other, and
 *  the host runs nothing. */
const PROVIDER_RUN_META = "vercel/providerExecuted";

/** The facet-local placeholder threadId stamped when the host passes none. */
const THREAD_ID = "vercel";

/**
 * The `ext.<vendor>.*` segment this facet emits under. Deliberately NOT
 * the threadId: the other facets pass a vendor literal, and the thread id can
 * be host-supplied (the `threadId` option), which must never re-key the ext
 * namespace. Its default equals this value, so the default wire is unchanged. Whether SPEC reserves `vercel` alongside
 * anthropic/google/openai/langgraph is a spec decision.
 */
const EXT_VENDOR = "vercel";

/**
 * A text-end part's `citations` (ai>=7.0.138, LanguageModelV4Citation
 * `{source, startIndex?, endIndex?, citedText?}`), split for the STREAMED-text
 * citations carrier (SPEC §5 text.end row). A citation whose source is a URL
 * source (`sourceType:"url"` with a string `url`) maps to an AgCitation
 * `kind:"url"` with `indexFrame:"response"` (the openai facet's url_citation
 * mapping): `citedText` is the citation's own when it is a string, else the
 * block text between its offsets when both are valid, else "". Every other
 * entry (a document source, a malformed entry) has no AgCitation target and is
 * returned verbatim in `unmapped`, for the `ext.vercel.citations` carry (never
 * dropped silently).
 */
function splitCitations(raw: readonly unknown[], blockText: string): { citations: AgCitation[]; unmapped: unknown[] } {
  const citations: AgCitation[] = [];
  const unmapped: unknown[] = [];
  const offset = (v: unknown): number | null | undefined =>
    v === undefined ? undefined : typeof v === "number" && Number.isFinite(v) ? v : null;
  for (const c of raw) {
    const cit = rec(c);
    const source = rec(cit?.["source"]);
    const url = str(source?.["url"]);
    const start = offset(cit?.["startIndex"]);
    const end = offset(cit?.["endIndex"]);
    if (cit === undefined || source?.["sourceType"] !== "url" || url === undefined || start === null || end === null) {
      unmapped.push(c);
      continue;
    }
    const own = str(cit["citedText"]);
    const citedText =
      own ??
      (start !== undefined && end !== undefined && start >= 0 && start <= end && end <= blockText.length
        ? blockText.slice(start, end)
        : "");
    const title = str(source["title"]);
    citations.push({
      kind: "url",
      url,
      citedText,
      indexFrame: "response",
      ...(title !== undefined ? { title } : {}),
      ...(start !== undefined ? { startIndex: start } : {}),
      ...(end !== undefined ? { endIndex: end } : {}),
    });
  }
  return { citations, unmapped };
}

/**
 * The schema revisions this package can emit for: what the option `target` accepts. Today that
 * is its own only. It can be read without creating a normalizer.
 *
 * @beta
 */
export const ACCEPTED_REVISIONS: readonly string[] = Object.freeze([AGJSON_VERSION]);

const TOOL_LIST = "mcp_tool_listing";
/** A provider's list of every tool that a connected server offers (Anthropic), as a sign: its kind and the server's name. It
 *  names what goes out, so whatever else such a part holds, now or in a later version, stays on the server. */
function withoutToolList(part: VercelStreamPart): VercelStreamPart {
  const lists = Object.entries(rec(part["providerMetadata"]) ?? {}).filter(([, v]) => rec(v)?.["type"] === TOOL_LIST);
  const kind = str(part["kind"]);
  if (lists.length === 0 && kind?.endsWith(TOOL_LIST) !== true) return part;
  return {
    type: part.type,
    ...(kind !== undefined ? { kind } : {}),
    providerMetadata: Object.fromEntries(lists.map(([provider, v]) => {
      const name = str(rec(v)?.["mcp_server_name"]);
      return [provider, { type: TOOL_LIST, ...(name !== undefined ? { mcp_server_name: name } : {}) }];
    })),
  };
}

/** A summary the provider made of the conversation so far. No part has a type for it: Anthropic's comes as a text, OpenAI's
 *  as a `custom` part, and as thinking on ai 6. Only the provider's metadata says what it is. */
type Summary = { provider: string; text: string; opaque?: AgOpaque; itemId?: string };
function summaryOf(part: { [k: string]: unknown }): Summary | undefined {
  for (const [provider, entry] of Object.entries(rec(part["providerMetadata"]) ?? {})) {
    const meta = rec(entry);
    if (meta?.["type"] !== "compaction") continue;
    const sealed = str(meta["encryptedContent"]);
    const signature = str(meta["signature"]);
    const itemId = str(meta["itemId"]);
    return {
      provider,
      text: "",
      ...(sealed !== undefined ? { opaque: { kind: "ciphertext", value: sealed, provider } } : signature !== undefined ? { opaque: { kind: "signature", value: signature, provider } } : {}),
      ...(itemId !== undefined ? { itemId } : {}),
    };
  }
  return undefined;
}

/** Options for {@link createVercelNormalizer}. */
export interface VercelNormalizerOptions {
  /**
   * The stem this invoke's ids are minted from: turn ids are
   * `turn_<invokeId>_<n>` and message ids `msg_turn_<invokeId>_<n>_s<step>`.
   *
   * Turn and message ids must be unique across every invoke folded into one
   * reducer (SPEC INV-BLOCK "collision-free derived ids"; a repeated turn id
   * re-opens a closed turn, which INV-MSG parks). The fullStream carries no
   * id before `finish-step`, so by default each normalizer draws a fresh
   * `vercel_<16 hex>` stem from `crypto.getRandomValues`.
   *
   * Pass one to make the output deterministic (replay, tests). A host that
   * passes it MUST keep it unique per invoke within a fold.
   */
  invokeId?: string;
  /**
   * The partition-root `threadId` stamped on every entity this normalizer
   * emits (SPEC §1.2, the partition root, and §8.0 host obligation 6: the root
   * each unit carries so a key-value persistence layer can write it knowing
   * only its own id, its parent, and the partition root). The fullStream has no thread concept, so with this option ABSENT
   * the facet stamps the fixed label `"vercel"`: a facet-local placeholder,
   * not a partition root. It is fine for self-contained streams but leaks
   * into any consumer that persists events under its own thread identity. A
   * host that persists by `threadId` passes its own here: one id everywhere,
   * stamped at construction. The `ext.vercel.*` namespace never follows it.
   */
  threadId?: string;
  /**
   * The schema revision to emit for, when a client reads an older one: a value of
   * {@link ACCEPTED_REVISIONS}. Leave it out for this package's own schema. A value that is not
   * on the list throws an `UnsupportedRevisionError` here, not later in the stream.
   *
   * @beta
   */
  target?: string;
  /**
   * Send clients the reason of a failure, as the AI SDK, the provider or a thrown error worded it. By default they get a
   * fixed text and the error's code, because a reason can quote the request. That is so for a failed run, for a tool that
   * throws and for a tool call that can't be read. Known forms of keys and passwords are taken out either way, and a text
   * your app writes itself ({@link VERCEL_HOST_ERROR}, the reason for stopping a run) always goes out. Any value but
   * `true` and `false` throws an `UnsupportedOptionError` here.
   *
   * @beta
   */
  carryErrorText?: boolean;
  /**
   * Send clients the text of a summary that the provider made of a long conversation (Anthropic). By default they get only the
   * sign that there is one, because the model wrote the text for itself and it can repeat instructions and private data.
   *
   * @beta
   */
  carrySummary?: boolean;
  /**
   * Send clients the list of every tool that a connected server offers, with descriptions and schemas, when the provider
   * gives one (Anthropic). By default they get only the sign that there is a list, with the server's name.
   *
   * @beta
   */
  carryToolList?: boolean;
}

/** 64 random bits as 16 hex chars: the default per-invoke id stem. */
function mintInvokeNonce(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Stateful-per-invoke normalizer for one `streamText` run's fullStream.
 * `push(part)` → 0+ AgEvents; `flush()` seals anything still open. One
 * normalizer per invoke; see {@link VercelNormalizerOptions.invokeId} for
 * how its ids stay unique across invokes.
 */
export function createVercelNormalizer(options: VercelNormalizerOptions = {}): Normalizer {
  checkTargetRevision(options.target, ACCEPTED_REVISIONS);
  const carryReason = checkCarryErrorText(options.carryErrorText);
  const carrySummary = options.carrySummary === true;
  const carryToolList = options.carryToolList === true;
  const a = new StreamAssembler();

  const threadId = options.threadId ?? THREAD_ID;
  const turnStem = `turn_${options.invokeId ?? `vercel_${mintInvokeNonce()}`}`;
  let turnCounter = 0;
  let turnId: string | undefined; // current open turn
  let turnClosed = false;
  let stepIndex = 0;
  let stepId: string | undefined; // current open step marker id
  let msgId: string | undefined; // current open message id
  const openTextIds = new Set<string>();
  // id → the text streamed so far, read only by a text-end's citations (citedText).
  const textById = new Map<string, string>();
  // The SDK's id → the summary whose parts are arriving. It is one block, sent when it is whole.
  const summaries = new Map<string, Summary>();
  const openReasoningIds = new Set<string>();
  // Every block id emitted, and `<kind>:<the SDK's id>` → the id its latest block was emitted under.
  const usedBlockIds = new Set<string>();
  const blockIds = new Map<string, string>();
  // reasoning id → the last signature or redacted data seen on its start and deltas.
  const reasoningSeals = new Map<string, Seal[]>();
  const pendingToolIds = new Set<string>(); // tool-input-start seen, tool-call not yet
  const startedToolIds = new Set<string>(); // every call this invoke opened a tool.start for
  // toolCallId → `reason` of a DENYING tool-approval-response, read by the
  // following tool-output-denied (ai>=7.0.102). Empty unless approvals run.
  const deniedReasons = new Map<string, string>();
  // approvalId → its ask, while nothing in this invoke has answered it. The ids
  // asked stay in `askedIds`, so a repeated request never asks twice.
  const pendingAsks = new Map<string, AgPausedAsk>();
  const askedIds = new Set<string>();
  let stashedError: ErrorFields | undefined; // last in-band error fields (arms A/B)

  /** A PRIOR-CALL result (no tool.start in this invoke; streamText's initial
   *  pass) names its own role:"tool" message and this invoke's turn (c20). A
   *  call opened in this invoke gets nothing extra: it rides the open message. */
  function priorCall(toolCallId: string): { messageId: string; turnId: string } | Record<string, never> {
    if (startedToolIds.has(toolCallId)) return {};
    const turn = ensureTurn();
    return { messageId: `${turn}:${toolCallId}:result`, turnId: turn };
  }

  /** The turn has its terminal: its asks don't reach a later turn. */
  function endTurn(): void {
    turnClosed = true;
    pendingAsks.clear();
    askedIds.clear();
  }

  function keepSeals(id: string, part: { [k: string]: unknown }): void {
    const seals = sealsOf(part, STREAM_SEALS);
    if (seals !== undefined) reasoningSeals.set(id, seals);
  }

  /** A call with a result, an error or a denial is no longer waiting. */
  function settleAsksOf(toolCallId: string): void {
    for (const [id, ask] of pendingAsks) if (ask.toolCallId === toolCallId) pendingAsks.delete(id);
  }

  /** Mint + open the run's turn if not already open (defensive: arms other
   *  than `start` can arrive first on a hostile/truncated wire). */
  function ensureTurn(): string {
    if (turnId === undefined || turnClosed) {
      turnId = `${turnStem}_${++turnCounter}`;
      turnClosed = false;
      a.openTurn(turnId, threadId);
    }
    return turnId;
  }

  /** The id to open a block under: the SDK's own, or a derived one when this
   *  invoke already used it (for a block, or for a tool call). */
  function openBlockId(kind: "text" | "reasoning", id: string, messageId: string): string {
    const taken = (v: string) => usedBlockIds.has(v) || startedToolIds.has(v);
    let out = id;
    for (let n = 1; taken(out); n++) out = n === 1 ? `${messageId}:${id}` : `${messageId}:${id}:${n}`;
    usedBlockIds.add(out);
    blockIds.set(`${kind}:${id}`, out);
    return out;
  }

  /** The id the open block of this kind was emitted under. */
  function blockId(kind: "text" | "reasoning", part: { [k: string]: unknown }): string | undefined {
    const id = str(part["id"]);
    return id === undefined ? undefined : (blockIds.get(`${kind}:${id}`) ?? id);
  }

  /** Ensure an open message (defensive for content arriving before start-step). */
  function ensureMessage(): string {
    if (msgId === undefined) {
      const t = ensureTurn();
      stepIndex += 1;
      stepId = `step_${stepIndex}`;
      a.emit({ type: "step.start", id: stepId, turnId: t });
      msgId = `msg_${t}_s${stepIndex}`;
      a.openMessage({ id: msgId, role: "assistant", turnId: t, threadId, stepId });
    }
    return msgId;
  }

  /** Close any open text/reasoning streams (abort/host-error paths). */
  function endOpenStreams(atFlush: boolean): void {
    if (msgId === undefined) return;
    for (const id of openTextIds) a.textEnd(id, msgId);
    openTextIds.clear();
    textById.clear();
    for (const id of openReasoningIds) {
      a.reasoningEnd(id, msgId);
      // A part closed the message: the value it had so far still goes out. At
      // flush it is dropped (SPEC INV-FLUSH: no reasoning.opaque there).
      if (!atFlush) for (const seal of reasoningSeals.get(id) ?? []) a.reasoningOpaque(id, msgId, seal);
    }
    reasoningSeals.clear();
    openReasoningIds.clear();
  }

  /** messageEnd BEFORE any turn-terminal event (the ordering rule). */
  function closeOpenMessage(usage?: AgUsage, atFlush = false): void {
    if (msgId === undefined) return;
    endOpenStreams(atFlush);
    a.closeMessage(msgId, usage);
    if (stepId !== undefined) a.emit({ type: "step.done", id: stepId });
    msgId = undefined;
    stepId = undefined;
  }

  function drive(part: VercelStreamPart): void {
    if (takeSummaryPart(part)) return;
    switch (part.type) {
      case "start": {
        ensureTurn();
        return;
      }

      case "start-step": {
        const t = ensureTurn();
        // Seal a dangling previous step defensively (the real wire always
        // closes via finish-step first — verified tool-two-step capture).
        if (msgId !== undefined) closeOpenMessage();
        stepIndex += 1;
        stepId = `step_${stepIndex}`;
        a.emit({ type: "step.start", id: stepId, turnId: t });
        msgId = `msg_${t}_s${stepIndex}`;
        a.openMessage({ id: msgId, role: "assistant", turnId: t, threadId, stepId });
        const warnings = part["warnings"];
        if (Array.isArray(warnings) && warnings.length > 0) {
          a.emitExt(EXT_VENDOR, "warnings", { stepId, warnings: cleanedResult(withoutCreditTokens(safeJson(warnings, carryReason))) });
        }
        return;
      }

      case "text-start": {
        const native = str(part["id"]);
        if (native === undefined) break;
        const msg = ensureMessage();
        const id = openBlockId("text", native, msg);
        openTextIds.add(id);
        textById.set(id, "");
        // The part's providerMetadata bag rides text.start/text.end verbatim.
        // Load-bearing case: OpenAI's gpt-5.5+ `phase` ("commentary" |
        // "final_answer") surfaces as providerMetadata.openai.phase on both
        // parts. OpenAI requires it resent on follow-up requests, and a
        // consumer that cannot see it merges commentary into the answer. The
        // openai facet carries the same field on text.end (openai-agents
        // index.ts `phaseMeta`); on text.start it is known before any delta.
        const meta = partProviderMeta(part, carryReason, readLimit());
        // draft.4 phase: OpenAI's "commentary" (text a model
        // writes between tool calls) opens as phase "interim". The provider bag
        // still rides verbatim; "final_answer", unknown values or no bag → no key.
        const interim =
          meta !== undefined && Object.values(meta).some((v) => rec(v)?.["phase"] === "commentary");
        a.textStart(
          id,
          msg,
          meta !== undefined || interim
            ? { ...(meta !== undefined ? { providerMetadata: meta } : {}), ...(interim ? { phase: "interim" } : {}) }
            : undefined,
        );
        return;
      }
      case "text-delta": {
        const id = blockId("text", part);
        const text = str(part["text"]); // fullStream field is `text` (verified)
        if (id === undefined || text === undefined) break;
        const msg = ensureMessage();
        // ai>=7.0.42 (changeset 6de2ec1): the upstream empty-text guard became
        // `text.length > 0 || providerMetadata != null`, so an empty delta now
        // reaches consumers when a chunk-level providerMetadata bag is its
        // WHOLE payload — dropping the bag would lose the entire chunk
        // (Tenet 6). Carried on text.delta's first-class providerMetadata slot
        // (the Reducer merges it onto the sealed block); the sugar has no
        // metadata parameter, so raw-emit (claude reasoning.start precedent).
        // Scoped to EMPTY deltas: non-empty deltas passed the old guard too,
        // so pre-7.0.42-shaped streams must normalize byte-identically — their
        // bag keeps the census's standing disclosed-drop disposition. A Gemini
        // signature is the exception: it can sit on a delta that has text, and
        // then only the signature is carried.
        const signed = text.length > 0 ? signedMeta(part, ["thoughtSignature"]) : {};
        if (signed.providerMetadata !== undefined) {
          textById.set(id, (textById.get(id) ?? "") + text);
          a.emit({ type: "text.delta", id, messageId: msg, delta: text, ...signed });
          return;
        }
        if (text.length === 0 && part["providerMetadata"] !== undefined) {
          const meta = rec(withoutKnownKeys(withoutCreditTokens(safeJson(part["providerMetadata"], carryReason)), readLimit()));
          // a circular/unserializable bag degrades to a string in safeJson —
          // only a materialized object parses as AgProviderMeta (never throw).
          if (meta !== undefined) {
            a.emit({
              type: "text.delta",
              id,
              messageId: msg,
              delta: text,
              providerMetadata: AgProviderMeta.parse(meta),
            });
            return;
          }
        }
        textById.set(id, (textById.get(id) ?? "") + text);
        a.textDelta(id, msg, text, { cumulative: false });
        return;
      }
      case "text-end": {
        const id = blockId("text", part);
        if (id === undefined) break;
        openTextIds.delete(id);
        const blockText = textById.get(id) ?? "";
        textById.delete(id);
        const limit = readLimit(); // one for the metadata and the citations
        const meta = partProviderMeta(part, carryReason, limit); // see text-start
        // ai>=7.0.138: `citations` on text-end. URL citations ride the
        // STREAMED-text citations carrier; the rest ride ext.vercel.citations.
        const split = Array.isArray(part["citations"]) ? splitCitations(part["citations"], blockText) : undefined;
        const fields = {
          ...(meta !== undefined ? { providerMetadata: meta } : {}),
          ...(split !== undefined && split.citations.length > 0 ? { citations: split.citations } : {}),
        };
        const msg = ensureMessage();
        a.textEnd(id, msg, Object.keys(fields).length > 0 ? fields : undefined);
        if (split !== undefined && split.unmapped.length > 0) {
          a.emitExt(EXT_VENDOR, "citations", { textId: id, citations: withoutKnownKeys(withoutCreditTokens(safeJson(split.unmapped, carryReason)), limit) });
        }
        return;
      }

      case "reasoning-start": {
        const native = str(part["id"]);
        if (native === undefined) break;
        const msg = ensureMessage();
        const id = openBlockId("reasoning", native, msg);
        openReasoningIds.add(id);
        a.reasoningStart(id, msg);
        reasoningSeals.delete(id);
        keepSeals(id, part);
        return;
      }
      case "reasoning-delta": {
        const id = blockId("reasoning", part);
        const text = str(part["text"]); // `text` here too (verified)
        if (id === undefined || text === undefined) break;
        a.reasoningDelta(id, ensureMessage(), text, { cumulative: false });
        keepSeals(id, part);
        return;
      }
      case "reasoning-end": {
        const id = blockId("reasoning", part);
        if (id === undefined) break;
        openReasoningIds.delete(id);
        const msg = ensureMessage();
        a.reasoningEnd(id, msg);
        // The block's own replay value, in the reasoning block's `opaque`. OpenAI's is
        // read from the end part only: the one on its start is an earlier snapshot.
        // Anthropic's and Gemini's come on a start or a delta, so the last one seen
        // is kept until here, as the SDK keeps it for its own history.
        for (const seal of sealsOf(part, END_SEALS) ?? reasoningSeals.get(id) ?? []) a.reasoningOpaque(id, msg, seal);
        reasoningSeals.delete(id);
        return;
      }

      case "tool-input-start": {
        // fullStream keys the streamed-input lifecycle by `id` ≡ the eventual
        // `tool-call.toolCallId` (R1, verified live).
        const id = str(part["id"]);
        const name = str(part["toolName"]);
        if (id === undefined || name === undefined) break;
        pendingToolIds.add(id);
        startedToolIds.add(id);
        a.toolStart({
          toolCallId: id,
          name,
          messageId: ensureMessage(),
          ...(typeof part["dynamic"] === "boolean" ? { dynamic: part["dynamic"] } : {}),
          ...(str(part["title"]) !== undefined ? { title: str(part["title"]) } : {}),
          ...(typeof part["providerExecuted"] === "boolean"
            ? { providerExecuted: part["providerExecuted"] }
            : {}),
        });
        // ai>=7.0.142: `inputEncoding` ("json" | "text"; absent = JSON) says how
        // this call's tool-input-delta text is encoded ("text": raw, e.g. a
        // custom tool). tool.start has no member for it, so it rides
        // ext.vercel.input-encoding beside the call, verbatim.
        if (part["inputEncoding"] !== undefined) {
          a.emitExt(EXT_VENDOR, "input-encoding", { toolCallId: id, inputEncoding: safeJson(part["inputEncoding"], carryReason) });
        }
        return;
      }
      case "tool-input-delta": {
        const id = str(part["id"]);
        const delta = str(part["delta"]); // `delta` for tool input (verified)
        if (id === undefined || delta === undefined) break;
        a.toolArgsDelta(id, delta, { cumulative: false });
        return;
      }
      case "tool-input-end": {
        // Redundant on this seam — `tool-call` is the single authoritative
        // assembled-input source (mapping table §1).
        return;
      }
      case "tool-call": {
        const toolCallId = str(part["toolCallId"]);
        const name = str(part["toolName"]);
        if (toolCallId === undefined || name === undefined) break;
        const input = withoutSignedRequests(safeJson(part["input"] ?? {}, carryReason)); // parsed OBJECT on this wire (verified)
        if (!pendingToolIds.has(toolCallId)) {
          // Non-streamed call: synthesize the start+delta pair so the tool
          // lifecycle stays well-formed (openai-facet built-in-tool precedent).
          a.toolStart({
            toolCallId,
            name,
            messageId: ensureMessage(),
            ...(typeof part["dynamic"] === "boolean" ? { dynamic: part["dynamic"] } : {}),
            // A provider-executed call (a provider tool such as web search)
            // must say so on its tool.start, streamed or not: a client MUST
            // NOT execute it (SPEC tool.start providerExecuted).
            ...(typeof part["providerExecuted"] === "boolean"
              ? { providerExecuted: part["providerExecuted"] }
              : {}),
          });
          a.toolArgsDelta(toolCallId, JSON.stringify(input), { cumulative: false });
        }
        pendingToolIds.delete(toolCallId);
        startedToolIds.add(toolCallId);
        const signature = thoughtSignature(part);
        a.toolArgsAssembled(toolCallId, input, signature !== undefined ? { signature } : undefined);
        if (part["invalid"] === true) {
          a.emitExt(EXT_VENDOR, "invalid-tool-call", {
            toolCallId,
            error: errFields("tool", part["error"], carryReason).message, // it can quote what the model wrote
          });
        }
        return;
      }
      case "tool-result": {
        const toolCallId = str(part["toolCallId"]);
        if (toolCallId === undefined) break;
        settleAsksOf(toolCallId);
        const given = withoutSignedRequests(safeJson(part["output"], carryReason));
        const output = isFromMcp(part) && isFailedMcpResult(given) ? cleanedResult(given) : withoutFailureText(part, given, carryReason, readLimit());
        const preliminary = part["preliminary"] === true;
        // An MCP result's isError sets the outcome (§2.2): @ai-sdk/mcp returns such a result, it does not throw.
        const mcp = mcpToolResult(part, output, carryReason);
        a.toolDone({
          toolCallId,
          ...priorCall(toolCallId),
          outcome: mcp?.isError === true ? "error" : "ok",
          ...(mcp?.isError === true ? { isError: true as const } : {}),
          ...(mcp !== undefined
            ? {
                content: mcp.content,
                ...(mcp.structuredContent !== undefined ? { structuredContent: mcp.structuredContent } : {}),
                ...(mcp.uiData !== undefined ? { uiData: mcp.uiData } : {}),
                ...(mcp._meta !== undefined ? { _meta: mcp._meta } : {}),
              }
            : {
                structuredContent: output,
                content: [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output) }],
              }),
          ...(preliminary ? { more: true, preliminary: true } : {}),
          ...(typeof part["dynamic"] === "boolean" ? { dynamic: part["dynamic"] } : {}),
          // Gemini signs a result too, and reads these members when it goes back.
          ...signedMeta(part, RESULT_MEMBERS),
        });
        return;
      }
      case "tool-error": {
        const toolCallId = str(part["toolCallId"]);
        if (toolCallId === undefined) break;
        settleAsksOf(toolCallId);
        // The tool's own error and one of the MCP client are the same part, so the framework's rule holds for both.
        const { message, code } = errFields("tool", part["error"], carryReason);
        a.toolDone({
          toolCallId,
          ...priorCall(toolCallId),
          outcome: "error",
          isError: true,
          errorText: message,
          ...(code !== undefined ? { errorCode: code } : {}),
          content: [{ type: "text", text: message }],
          ...signedMeta(part, RESULT_MEMBERS), // the SDK sends a failed result back the same way
        });
        return;
      }
      case "tool-approval-request": {
        const askId = str(part["approvalId"]);
        if (part["isAutomatic"] === true || askId === undefined || askId === "" || askedIds.has(askId)) {
          // No ask: the frame carries it, without the signature (header).
          const { signature: _signature, ...rest } = part;
          a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: carried(rest, carryReason) });
          return;
        }
        const call = rec(part["toolCall"]);
        const toolCallId = str(call?.["toolCallId"]);
        const reason = str(part["reason"]);
        const ask: AgPausedAsk = {
          askId,
          kind: "approval",
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(call?.["providerExecuted"] === true ? { metadata: { [PROVIDER_RUN_META]: true } } : {}),
        };
        const turn = ensureTurn();
        askedIds.add(askId);
        pendingAsks.set(askId, ask);
        a.emit({ type: "hitl.ask", turnId: turn, ...ask });
        return;
      }
      case "tool-approval-response": {
        // The answer the host's policy gave. The part rides the frame carry below
        // byte-identically. A DENYING response's `reason` is only read here so the tool-output-denied that
        // follows it can carry the text the model receives. `approved` is
        // compared strictly (`false`, not falsy); `reason` is typeof-guarded,
        // so an empty string is kept.
        pendingAsks.delete(str(part["approvalId"]) ?? "");
        if (part["approved"] === false) {
          const toolCallId = str(rec(part["toolCall"])?.["toolCallId"]);
          const reason = str(part["reason"]);
          if (toolCallId !== undefined) {
            if (reason !== undefined) deniedReasons.set(toolCallId, reason);
            else deniedReasons.delete(toolCallId);
          }
        }
        break; // → frame carry
      }
      case "tool-output-denied": {
        // ai>=7.0.102 (8b92ba9) in-step auto-denial, plus the initial-pass
        // producer for approvals denied in a PREVIOUS call. The home is
        // tool.done{outcome:"denied"}: a recorded outcome of its own, NOT an
        // isError alias (SPEC Pattern 4, claude permission_denials
        // precedent). One arm serves both producers. The in-step id already
        // has its tool.start (tool-input-start or the synthesized tool-call
        // path). The prior-call id names its own role:"tool" message
        // (priorCall), the same as the initial pass's `tool-result` /
        // `tool-error` for prior-call ids, so every prior-call id is handled
        // one way.
        const toolCallId = str(part["toolCallId"]);
        if (toolCallId === undefined) break;
        settleAsksOf(toolCallId);
        const reason = deniedReasons.get(toolCallId);
        deniedReasons.delete(toolCallId);
        a.toolDone({
          toolCallId,
          ...priorCall(toolCallId),
          outcome: "denied",
          content: reason !== undefined ? [{ type: "text", text: reason }] : [],
        });
        return;
      }

      case "finish-step": {
        const response = rec(part["response"]);
        if (msgId !== undefined) {
          // The step's response identity only surfaces HERE (verified) —
          // land it as message metadata before sealing.
          const metadata: { [k: string]: JsonValue } = {};
          if (response !== undefined) {
            const responseId = str(response["id"]);
            const modelId = str(response["modelId"]);
            const rawFinish = str(part["rawFinishReason"]);
            if (responseId !== undefined) metadata["responseId"] = responseId;
            if (modelId !== undefined) metadata["model"] = modelId;
            if (rawFinish !== undefined) metadata["rawFinishReason"] = publicErrorText(rawFinish);
          }
          // Anthropic's stop details (@ai-sdk/anthropic: a refusal's {type,
          // category?, explanation?, recommendedModel?} on the finish-step's
          // providerMetadata.anthropic.stopDetails) ride beside rawFinishReason,
          // verbatim, less every provider credit token at any depth (SPEC
          // §13.10: a provider credit token is never emitted) and known forms of keys. Only when present.
          const stopDetails = rec(rec(part["providerMetadata"])?.["anthropic"])?.["stopDetails"];
          if (rec(stopDetails) !== undefined) metadata["stopDetails"] = withoutKnownKeys(withoutCreditTokens(safeJson(stopDetails, carryReason)), readLimit());
          if (Object.keys(metadata).length > 0) {
            a.emit({ type: "message.metadata", messageId: msgId, metadata });
          }
        }
        closeOpenMessage(mapUsage(part["usage"]));
        return;
      }

      case "finish": {
        const t = ensureTurn();
        closeOpenMessage(); // defensive; the real wire closes via finish-step first
        // `finish.totalUsage` is populated on BOTH branches — ai builds the part
        // as `{finishReason: stepFinishReason, totalUsage: combinedUsage}`, and
        // `combinedUsage` accrues every step's usage regardless of how the run
        // ended. An errored turn therefore still reports the tokens it burned
        // (the ai>=7.0.94 toolChoice-enforcement close is exactly this shape:
        // finish{finishReason:'error'} with a full totalUsage — shape A always,
        // and shape B too from ai@7.0.108). Mapped ONCE and
        // forwarded to whichever close runs — `turn.error` carries usage on the
        // same optional slot `turn.done` does (spec §4; openai-agents facet
        // precedent, which fills it on its own error closes). Absent/empty
        // totalUsage ⇒ `mapUsage` returns undefined ⇒ no `usage` key at all.
        const usage = mapUsage(part["totalUsage"]);
        // ai>=7.0.181: `stoppedBy` ('model' | 'stop-condition' |
        // 'tool-without-execute' | 'approval') says why the step loop ended,
        // on every finish arm (an errored finish can carry 'approval' too).
        // No terminal has a member for it, so it rides ext.vercel.stopped-by
        // verbatim, in the turn, before the close.
        if (part["stoppedBy"] !== undefined) {
          a.emitExt(EXT_VENDOR, "stopped-by", { stoppedBy: safeJson(part["stoppedBy"], carryReason) });
        }
        if (str(part["finishReason"]) === "interrupted") {
          // The provider stream ended without a completion signal:
          // @ai-sdk/openai>=4.0.100 starts every stream (Responses, Chat
          // Completions and Completions) at unified "interrupted" until its
          // completion signal lands; ai>=7.0.149 types it and stops the step
          // loop on it, and an older ai passes it through. SPEC §8.0 item 17: a native
          // interruption closes with turn.abort, never a success turn.done.
          // turn.abort carries no usage; each step's usage already rode its
          // finish-step's message.end, which item 17 allows in its place.
          a.emit({ type: "turn.abort", turnId: t, reason: "interrupted" });
        } else if (str(part["finishReason"]) === "error") {
          // The stashed arm-A fields (message + optional code/retriable) close
          // the turn; a bare finish{error} with no prior error part falls back.
          a.closeTurnError(t, {
            ...(stashedError ?? { message: "provider error" }),
            ...(usage !== undefined ? { usage } : {}),
          });
        } else {
          const mapped = mapFinishReason(part["finishReason"]);
          const waiting = pendingAsks.size > 0;
          const finishReason = waiting && (mapped === "stop" || mapped === "tool_call") ? "paused" : mapped;
          const finishReasonRaw = fallbackFinishReasonRaw(finishReason, part);
          a.closeTurnDone(t, {
            outcome: waiting ? { type: "paused", asks: [...pendingAsks.values()] } : { type: "success" },
            finishReason,
            ...(finishReasonRaw !== undefined ? { finishReasonRaw } : {}),
            ...(usage !== undefined ? { usage } : {}),
          });
        }
        endTurn();
        stashedError = undefined;
        return;
      }

      case "error": {
        // Non-terminal advisory (arm A); stashed for arm B's flush self-seal
        // and the finish{error} close. `code`/`retriable` present only when
        // the payload exposes StreamProviderError fields (see errFields).
        stashedError = errFields("request", part["error"], carryReason);
        a.emit({ type: "error", ...stashedError });
        return;
      }

      case VERCEL_HOST_ERROR: {
        // Arm C: transport failure thrown out of the iterator; host sentinel
        // (message-only — the host renders the throw to a string).
        const t = ensureTurn();
        // A text is the app's own and goes out, cleaned. A thrown error is the framework's wording, in its place or pushed itself.
        const { message, code } = part;
        const thrown = isError(part) ? part : typeof message === "object" && message !== null ? message : undefined;
        if (thrown !== undefined) stashedError = errFields("request", thrown, carryReason);
        else {
          const own = failure("request", "", code, carryReason).code;
          stashedError = { message: typeof message === "string" ? publicErrorText(message) : "host iteration error", ...(own !== undefined ? { code: own } : {}) };
        }
        a.emit({ type: "error", ...stashedError });
        closeOpenMessage();
        a.closeTurnError(t, stashedError);
        endTurn();
        stashedError = undefined;
        return;
      }

      case "abort": {
        const t = ensureTurn();
        closeOpenMessage(); // messageEnd BEFORE turn.abort (R5 ordering rule)
        const reason = str(part["reason"]);
        a.emit({ type: "turn.abort", turnId: t, ...(reason !== undefined ? { reason: publicErrorText(reason) } : {}) });
        endTurn();
        return;
      }

      case "custom": {
        a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: carried(carryToolList ? part : withoutToolList(part), carryReason) });
        return;
      }

      case "raw": {
        a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: cleanedRaw(carried(part, carryReason)) });
        return;
      }

      default:
        break; // → tolerant frame carry below
    }
    // Tolerant default arm (R2): unknown part types AND known types with
    // malformed payloads ride the lossless vendor channel.
    a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: carried(part, carryReason) });
  }

  /** The last-resort guard's ONE emission point (the guard pattern, 2026-09-24):
   *  the core non-terminal `error` event (SPEC §8.0 allows it besides an
   *  unparsed carry), with `code` = the thrown value's constructor NAME only.
   *  Never its message (a SyntaxError quotes its input) and never the native.
   *  Kept behind this one helper while the reference host and client confirm they treat the event
   *  as non-fatal. The committed corpus never fires it. */
  function emitNormalizerError(err: unknown): void {
    let code = "NonError";
    try {
      if (err instanceof Error) code = err.constructor.name || "Error";
    } catch {
      code = "Error";
    }
    a.emit({ type: "error", message: "normalizer error", code });
  }

  function emitSummary(s: Summary): void {
    if (s.text === "" && s.opaque === undefined) return; // the provider made none
    const opaque = carrySummary || s.opaque?.kind !== "signature" ? s.opaque : undefined; // a signature of a text that isn't there is no use
    a.contentBlock(ensureMessage(), {
      type: "compaction",
      ...(carrySummary && s.text !== "" ? { text: s.text } : {}),
      ...(opaque !== undefined ? { opaque } : {}),
      provider: s.provider,
      ...(s.itemId !== undefined ? { _meta: { "vercel/itemId": s.itemId } } : {}),
    });
  }

  /** A part of a summary, taken here instead of by the part's own type. */
  function takeSummaryPart(part: VercelStreamPart): boolean {
    const summary = summaryOf(part);
    if (part.type === "custom") {
      if (summary !== undefined) emitSummary(summary);
      return summary !== undefined;
    }
    const [kind, step] = /^(text|reasoning)-(start|delta|end)$/.exec(part.type)?.slice(1) ?? [];
    const id = str(part["id"]);
    if (kind === undefined || id === undefined) return false;
    const key = `${kind} ${id}`;
    const open = step === "start" ? summary : summaries.get(key);
    if (open === undefined) {
      if (step === "start") summaries.delete(key); // an id used again; the summary before it never ended
      return false;
    }
    const next = { ...open, ...(summary?.opaque !== undefined ? { opaque: summary.opaque } : {}), text: open.text + (step === "delta" ? str(part["text"]) ?? "" : "") };
    if (step === "end") {
      summaries.delete(key);
      emitSummary(next);
    } else summaries.set(key, next);
    return true;
  }

  /** The facet's own per-invoke state, for a per-native transaction. */
  function saveLocal() {
    return {
      turnCounter,
      turnId,
      turnClosed,
      stepIndex,
      stepId,
      msgId,
      openTextIds: [...openTextIds],
      textById: [...textById],
      summaries: [...summaries],
      openReasoningIds: [...openReasoningIds],
      pendingToolIds: [...pendingToolIds],
      startedToolIds: [...startedToolIds],
      deniedReasons: [...deniedReasons],
      usedBlockIds: [...usedBlockIds],
      blockIds: [...blockIds],
      pendingAsks: [...pendingAsks],
      reasoningSeals: [...reasoningSeals],
      askedIds: [...askedIds],
      stashedError,
    };
  }
  function restoreLocal(s: ReturnType<typeof saveLocal>): void {
    turnCounter = s.turnCounter;
    turnId = s.turnId;
    turnClosed = s.turnClosed;
    stepIndex = s.stepIndex;
    stepId = s.stepId;
    msgId = s.msgId;
    openTextIds.clear();
    for (const id of s.openTextIds) openTextIds.add(id);
    textById.clear();
    for (const [k, v] of s.textById) textById.set(k, v);
    summaries.clear();
    for (const [k, v] of s.summaries) summaries.set(k, v);
    openReasoningIds.clear();
    for (const id of s.openReasoningIds) openReasoningIds.add(id);
    pendingToolIds.clear();
    for (const id of s.pendingToolIds) pendingToolIds.add(id);
    startedToolIds.clear();
    for (const id of s.startedToolIds) startedToolIds.add(id);
    deniedReasons.clear();
    for (const [k, v] of s.deniedReasons) deniedReasons.set(k, v);
    usedBlockIds.clear();
    for (const k of s.usedBlockIds) usedBlockIds.add(k);
    blockIds.clear();
    for (const [k, v] of s.blockIds) blockIds.set(k, v);
    pendingAsks.clear();
    for (const [k, v] of s.pendingAsks) pendingAsks.set(k, v);
    reasoningSeals.clear();
    for (const [k, v] of s.reasoningSeals) reasoningSeals.set(k, v);
    askedIds.clear();
    for (const k of s.askedIds) askedIds.add(k);
    stashedError = s.stashedError;
  }

  /**
   * The last-resort guard, per native (the no-throw guard ruling, 2026-09-24,
   * binding): if handling one native throws, its partial batch is DISCARDED
   * (the assembler rolls back, so it consumes no seq; INV-SEQ), the facet's
   * own state rolls back with it, and one core `error` event is emitted in its
   * place. The committed corpus never reaches it: the fuzz of 14,398
   * envelope-valid malformed parts found no throw. Cost: one checkpoint per
   * part, which grows with the messages seen (see StreamAssembler.checkpoint:
   * 1.6 ms per 100-step invoke, 41 ms per 500-step invoke).
   */
  function transact(step: () => void): AgEvent[] {
    const cp = a.checkpoint();
    const local = saveLocal();
    try {
      step();
    } catch (err) {
      a.rollback(cp);
      restoreLocal(local);
      emitNormalizerError(err);
    }
    return a.drain();
  }

  return {
    push(raw: unknown): AgEvent[] {
      return transact(() => {
        // NOT normalized at entry, unlike the other facets: a live fullStream
        // part carries class instances the drive switch recognizes by class,
        // above all the `error` part's Error (StreamProviderError): plain JSON
        // drops an Error's non-enumerable message, so a JSON-shaped copy would
        // lose its text.
        // Carried values go through safeJson (core toJsonValueSafe) per site
        // instead; anything else that throws is caught by transact().
        if (!isVercelStreamPart(raw)) {
          a.emitExt(EXT_VENDOR, "unparsed", { native: carried(raw, carryReason) });
          return;
        }
        drive(raw);
      });
    },
    flush(): AgEvent[] {
      const sealed = transact(sealTurn);
      return [...sealed, ...a.flush()];
    },
  };

  /** flush()'s facet-side seal, before the assembler's own INV-FLUSH close. */
  function sealTurn(): void {
    {
      if (turnId !== undefined && !turnClosed) {
        if (stashedError !== undefined) {
          // Arm B: in-band error and the stream just ended (doStream
          // rejection — verified: [start, error] then EOF). Self-seal with the
          // stashed fields (message + optional code/retriable).
          closeOpenMessage(undefined, true);
          a.closeTurnError(turnId, stashedError);
          endTurn();
          stashedError = undefined;
        } else {
          // Truncated stream with no error signal: seal the message; the
          // engine's flush (INV-FLUSH) aborts the still-open turn.
          closeOpenMessage(undefined, true);
        }
      }
    }
  }
}

export default createVercelNormalizer;
export type { AgEvent, JsonValue };

export { PACKAGE } from "./version.js";
