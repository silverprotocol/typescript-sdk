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
 * `usage`; `turn.done.usage` = `finish.totalUsage` VERBATIM (absent at a good
 * end if a step reported no count at all; never summed,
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
 *    only). `finishReason` is `"paused"` for `stop` (Anthropic's `pause_turn` too) and `tool-calls`; a reply cut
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
 * `push()` never throws. What this version doesn't know goes out by its name, in `ext.vercel.unparsed` (core's unreadNotice):
 * a part of an unknown type or `custom` kind, a known part with a value nobody can use, and a member that the SDK or a known
 * provider added (members.ts). Its content only with `carryOriginal`. Known parts without an event of their own ride
 * `ext.vercel.frame{kind, frame}`: `custom`, `reasoning-file`, `raw`, `steering-message` and `tool-approval-response` (a denying
 * response's `reason` is also read, for the `tool-output-denied` close above). A `source` part is a `source` event and a `file`
 * part a block with its bytes. A finish's `stoppedBy` rides `ext.vercel.stopped-by{stoppedBy}` before the close. `ai` is an
 * OPTIONAL peer, never imported.
 */

import type { AgEvent, AgInputToolResult, AgFinishReason, AgOpaque, AgOpaqueKind, AgSourcePayload, JsonValue, KnownMembers, Normalizer, ReadLimit } from "@silverprotocol/core";
import { AgCitation, AgPausedAsk, AgProviderMeta, AgUsage, HOST_ASK, HOST_ASK_END, HOST_CANCELLED, HOST_COMPLETE, HOST_ERROR, HOST_STARTED, HOST_TOOL_RESULT, RESULT_UNKNOWN, StreamAssembler, TOOL_VIEW_KEY, type ToolViewOptions, withToolViews, type GrantModeOptions, withGrantModes, checkCarryOptions, publicErrorCode, publicAskText, publicErrorText, publicTitle, sameArguments, memberFilter, readHostReport, unreadNotice, toJsonValueSafe, readLimit, AGJSON_VERSION, checkTargetRevision } from "@silverprotocol/core";
import { writtenRequest } from "./same-request.js";
import { anyName, cleanedRaw, cleanedResult, isLikeCode, replacedTexts, withoutCopies, linkOf, publicName, isFailedServerCall, serverCallFailure, saysError, unreadable, ownError, downloadFailed, failure, withoutCredentials, withoutFailureText, withoutKnownKeys, withoutKnownKeysInFrame, withoutKnownKeysInGrounding, withoutProtoKeys, withoutSignedRequests } from "./failure-text.js";
import { ASKS_AGAIN } from "./input.js";
import { withNotShown } from "./not-shown.js";
import { questionOf, type VercelQuestionTools } from "./question.js";
import { CITATIONS, CUSTOM_KINDS, FRAMES, GOES_BACK, GROUNDING, INPUT_ENCODING, isKnownProvider, KNOWN_PARTS, knownOf, namesACost, PROVIDERS, STOP_DETAILS, STOPPED_BY, WARNINGS, withoutCost } from "./members.js";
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
export const VERCEL_HOST_ERROR = HOST_ERROR;

/** What {@link stepLimit} gives. @beta */
export interface VercelStepLimit {
  /** For `streamText({ stopWhen })`, alone or in a list. */
  stopWhen: (options: { steps: readonly unknown[] }) => boolean;
  /** Whether the run ended here while it would have gone on. Asked once for each run, by the normalizer. */
  wasReached: () => boolean;
}
/**
 * Your limit on the steps of a run. Give its `stopWhen` to `streamText` and the whole to `createVercelNormalizer({ stepLimit })`:
 * a run that it ends closes as an error with the code `step_limit`, the same with every framework. The AI SDK's stream says
 * only that a condition was met, and a condition can as well be the end that you wanted. One for each run.
 *
 * @beta
 */
export function stepLimit(maxSteps: number): VercelStepLimit {
  let isReached = false; // the SDK asks the condition only when the run would go on
  return {
    stopWhen: ({ steps }) => (isReached = steps.length >= maxSteps),
    wasReached: () => {
      const was = isReached;
      isReached = false;
      return was;
    },
  };
}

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
  if (!parsed.success) return undefined;
  for (const [provider, bag] of Object.entries(meta)) {
    const id = str(rec(bag)?.["itemId"]);
    // The cleaner has just read this id and left it as it was, so nobody has to ask again.
    if (id !== undefined && id === rec(rec(part["providerMetadata"])?.[provider])?.["itemId"] && !id.includes("[removed]")) [lastId, isLastUnchanged] = [id, true];
  }
  return parsed.data;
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

/** The MCP client's name when the app gave it none: it names no server. */
const UNNAMED_MCP_CLIENT = "ai-sdk-mcp-client";

/** What a person sees on a tool's card beside its name: the tool's title, and the name the app gave to its MCP server. */
function cardOf(part: { [k: string]: unknown }): { title?: string; serverName?: string } {
  const title = str(part["title"]);
  const server = str(rec(part["toolMetadata"])?.["clientName"]);
  return { ...(title !== undefined ? { title } : {}), ...(server !== undefined && server !== "" && server !== UNNAMED_MCP_CLIENT ? { serverName: publicErrorText(server) } : {}) };
}

/** The view that an MCP server declares on its tool (MCP Apps); from `@ai-sdk/mcp` 2 on, the SDK gives it with each part of
 *  a call. Only of an MCP tool: an app can give a tool of its own any metadata. */
function viewOf(part: { [k: string]: unknown }): { toolMetadata?: { [TOOL_VIEW_KEY]: { resourceUri: string } } } {
  const { clientName, app } = rec(part["toolMetadata"]) ?? {};
  const resourceUri = str(rec(app)?.["resourceUri"]);
  const fits = typeof clientName === "string" && resourceUri !== undefined && resourceUri !== "" && resourceUri.length <= 2_048 && publicErrorText(resourceUri) === resourceUri; // as core limits the app's own; one with a key in it is not for clients
  return fits ? { toolMetadata: { [TOOL_VIEW_KEY]: { resourceUri } } } : {};
}

/** An id that can go out as it is, or nothing. By its `itemId` a provider's package finds a text, a thinking, a call or a summary again; without it, some leave one out.
 *  The ids are far shorter than this. A longer one, or one that a cleaner would change, is left out: a wrong id is worse than none. */
const ITEM_ID_CHARS = 512;
const asItemId = (v: unknown): string | undefined => (typeof v === "string" && v !== "" && v.length <= ITEM_ID_CHARS && isUnchangedId(v) ? v : undefined);
/** A model's name without known forms of keys. Every step of a run has the same one, so the last answer is kept. */
let lastName: readonly [given: string, clean: string] = ["", ""];
const modelNameOf = (name: string): string => (name === lastName[0] ? lastName : (lastName = [name, publicErrorText(name)]))[1];
/** The last id that was looked at, and what came of it: one part asks for the same id several times, and so does the next part. */
let lastId = "";
let isLastUnchanged = false;
function isUnchangedId(id: string): boolean {
  if (id === lastId) return isLastUnchanged;
  isLastUnchanged = !id.includes("[removed]") && publicErrorText(id) === id;
  lastId = id;
  return isLastUnchanged;
}
function itemIdOf(provider: string, part: VercelStreamPart): { itemId?: string } {
  const itemId = provider !== "__proto__" ? asItemId(rec(rec(part["providerMetadata"])?.[provider])?.["itemId"]) : undefined;
  return itemId === undefined ? {} : { itemId };
}

/** The `itemId` of a thinking, as `providerMetadata`. */
function thinkingIdOf(part: VercelStreamPart): AgProviderMeta | undefined {
  const bags = Object.keys(rec(part["providerMetadata"]) ?? {}).map((provider) => [provider, itemIdOf(provider, part)] as const).filter(([, kept]) => kept.itemId !== undefined);
  return bags.length > 0 ? AgProviderMeta.parse(Object.fromEntries(bags)) : undefined;
}

/** What goes out of the provider's metadata on a call: the `namespace` its tool is in, the `caller` when a program the
 *  model wrote made the call and not the model itself, the `itemId`, and what names a provider's own tool. */
function originOf(part: VercelStreamPart, meta: AgProviderMeta | undefined): AgProviderMeta | undefined {
  const out: { [k: string]: JsonValue } = {};
  for (const [provider, entry] of Object.entries(meta ?? {})) {
    const { caller, namespace } = rec(entry) ?? {};
    const kept = { ...itemIdOf(provider, part), ...serverToolOf(entry), ...(typeof namespace === "string" ? { namespace } : {}), ...(str(rec(caller)?.["type"]) !== undefined && rec(caller)?.["type"] !== "direct" ? { caller: withoutCredentials(caller as JsonValue) } : {}) };
    if (Object.keys(kept).length > 0) out[provider] = kept;
  }
  return Object.keys(out).length > 0 ? AgProviderMeta.parse(out) : undefined;
}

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

/** A source part's payload, or undefined for one that names neither a link nor a document. */
function sourceOf(part: { [k: string]: unknown }, limit: ReadLimit): AgSourcePayload | undefined {
  const title = str(part["title"]);
  const url = str(part["url"]);
  if (part["sourceType"] === "url" && url !== undefined) return { url: linkOf(url, limit), ...(title !== undefined ? { title: publicName(title, url, limit) } : {}) };
  if (part["sourceType"] !== "document") return undefined;
  const mediaType = str(part["mediaType"]);
  const filename = str(part["filename"]);
  return { type: "document", ...(mediaType !== undefined ? { mediaType } : {}), ...(title !== undefined ? { title: publicTitle(title) } : {}), ...(filename !== undefined ? { filename: publicTitle(filename) } : {}) };
}

/** A file the model made, with its bytes. The SDK's own file object holds them twice, once as an array of numbers. */
function fileBlock(v: unknown): { type: "image" | "audio" | "file"; source: { type: "base64"; mediaType: string; data: string } } | undefined {
  const file = v as { base64?: unknown; mediaType?: unknown } | null | undefined;
  const data = str(file?.base64);
  const mediaType = str(file?.mediaType);
  if (data === undefined || mediaType === undefined) return undefined;
  const type = mediaType.startsWith("image/") ? "image" : mediaType.startsWith("audio/") ? "audio" : "file";
  return { type, source: { type: "base64", mediaType, data } };
}

/** How many ids of blocks a run remembers. */
const KEPT_BLOCKS = 5_000;

/** The names under which Google's providers give their metadata. */
const GOOGLE_KEYS = ["google", "googleVertex", "vertex"];

/** What a source part and one of Google's grounding chunks have in common: the SDK's Google provider makes the one from the
 *  other, without saying which. A chunk of which it makes no source has none. */
const sourceKey = (source: { [k: string]: unknown }): string => JSON.stringify(source["sourceType"] === "url" ? [source["url"]] : [source["title"], source["filename"]]);
function chunkKey(chunk: unknown): string | undefined {
  const [web, image, doc, maps] = ["web", "image", "retrievedContext", "maps"].map((kind) => rec(rec(chunk)?.[kind]));
  const uri = str(doc?.["uri"]) ?? "";
  const url = web !== undefined ? web["uri"] : image !== undefined ? image["sourceUri"] : doc === undefined ? maps?.["uri"] : /^https?:\/\//.test(uri) ? uri : undefined;
  if (typeof url === "string") return sourceKey({ sourceType: "url", url });
  const at = uri !== "" ? uri : str(doc?.["fileSearchStore"]);
  return at === undefined ? undefined : sourceKey({ title: str(doc?.["title"]) ?? "Unknown Document", filename: at.split("/").pop() });
}

/** Which piece of the text rests on which sources, as in every package. `rest`: what names a chunk that is no source of this
 *  step, stands in another text or has another form; it keeps Google's names. */
function supportsOf(supports: JsonValue, chunks: unknown, sources: ReadonlyMap<string, string | null>, isFor: (text: string) => boolean): { citations: AgCitation[]; rest: JsonValue[] } {
  const citations: AgCitation[] = [];
  const rest: JsonValue[] = [];
  const ids = (Array.isArray(chunks) ? chunks : []).map((chunk) => sources.get(chunkKey(chunk) ?? "") ?? undefined);
  for (const support of Array.isArray(supports) ? supports : []) {
    const { segment, groundingChunkIndices: chunkAt, confidenceScores } = (rec(support) ?? {}) as { [k: string]: JsonValue };
    const { startIndex, endIndex, text } = (rec(segment) ?? {}) as { [k: string]: JsonValue };
    const read = AgCitation.safeParse({
      kind: "offset", unit: "byte", startIndex: startIndex ?? 0, endIndex: endIndex ?? 0, bounds: "[start,end)",
      sourceIds: Array.isArray(chunkAt) ? chunkAt.map((i) => (typeof i === "number" ? ids[i] : undefined)) : undefined,
      ...(Array.isArray(confidenceScores) && confidenceScores.length > 0 ? { confidenceScores } : {}),
      citedText: text ?? "", indexFrame: "response",
    });
    const at = read.data as { startIndex: number; endIndex: number } | undefined;
    if (read.success && at!.startIndex >= 0 && at!.startIndex <= at!.endIndex && isFor(read.data.citedText)) citations.push(read.data);
    else rest.push(support);
  }
  return { citations, rest };
}

/** What Gemini searched for, and which piece of the answer rests on which page, by the page's place among the answer's
 *  grounding chunks. It comes with the end of the step, after the text. Google's own member names. */
function groundingGiven(part: VercelStreamPart): { [k: string]: unknown } | undefined {
  const given = rec(part["providerMetadata"]);
  return GOOGLE_KEYS.map((key) => rec(rec(given?.[key])?.["groundingMetadata"])).find((v) => v !== undefined);
}
const chunksOf = (part: VercelStreamPart): unknown => groundingGiven(part)?.["groundingChunks"];
function groundingOf(part: VercelStreamPart, carryReason: boolean): JsonValue | undefined {
  const found = groundingGiven(part);
  const kept = Object.fromEntries(["webSearchQueries", "imageSearchQueries", "retrievalQueries", "groundingSupports"].flatMap((k) => (Array.isArray(found?.[k]) && found[k].length > 0 ? [[k, found[k]]] : [])));
  return Object.keys(kept).length > 0 ? withoutKnownKeysInGrounding(withoutCreditTokens(safeJson(kept, carryReason)), readLimit()) : undefined;
}

/** What Google wants shown beside an answer from its search: HTML, which the SDK gives with the end of the step.
 *  Vertex repeats it under a second name. */
function searchDisplayOf(part: { [k: string]: unknown }): string | undefined {
  const meta = rec(part["providerMetadata"]);
  for (const name of GOOGLE_KEYS) {
    const html = str(rec(rec(rec(meta?.[name])?.["groundingMetadata"])?.["searchEntryPoint"])?.["renderedContent"]);
    if (html !== undefined && html !== "") return html;
  }
  return undefined;
}

/** What the SDK still gives of a run that the app stopped, and of which no notice tells: text, thinking, a call's input as it
 *  is written, and the ends of the steps and of the run. */
const CUT_WITHOUT_SIGN = /^(?:abort|ping|finish|start-step|finish-step|reset-step|text-\w+|reasoning-\w+|tool-input-\w+)$/;

/** Whether an `abort` part has only the runtime's own words for `controller.abort()`. ai 7 puts the error's name in front of
 *  them, ai 6 doesn't. What an app gives to `abort()`, and a time limit, have other words, and those stay. */
function isPlainStop(reason: string): boolean {
  const controller = new AbortController();
  controller.abort();
  const { name, message } = controller.signal.reason as Error;
  return reason === message || reason === `${name}: ${message}`;
}

/** The parts that the SDK gives only while a run goes on. A result can also belong to a call that is already there. */
const RUN_PART = /^(?:start|start-step|finish-step|reset-step|finish|text-\w+|reasoning-\w+|tool-input-\w+|tool-call|tool-approval-request|source|file|custom|steering-message)$/;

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
 * With its default of two retries the SDK throws an error of its own around the last one it got (`lastError`), and that one
 * says these things. A refused request has the provider's code in its answer: `data.error.code`.
 * A value without those fields projects to `{message}` alone, so pre-7.0.80
 * payloads (and plain Errors / strings) carry no other member.
 */
function errFields(what: "request" | "tool", v: unknown, carryReason: boolean, text = errText(v)): ErrorFields {
  const out: ErrorFields = failure(what, text, undefined, carryReason);
  try {
    const bag = rec(v); // an Error instance is an object too — own props read as-is
    if (bag === undefined) return out;
    const { code, isRetryable, lastError } = bag;
    if (typeof isRetryable === "boolean") out.retriable = isRetryable;
    const last = what === "request" ? rec(lastError) : undefined;
    const told = [bag, ...(last !== undefined ? [last] : [])];
    const given = code ?? last?.["code"] ?? (what === "request" ? told.map((one) => rec(rec(one["data"])?.["error"])?.["code"]).find((one) => typeof one === "string") : undefined);
    Object.assign(out, failure(what, text, given, carryReason));
    const again = last?.["isRetryable"];
    if (out.retriable === undefined && typeof again === "boolean") out.retriable = again;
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

/** Two steps' usage together. A member that one of them lacks is left out: a sum without it would be too low. */
function addUsage(sum: AgUsage, next: AgUsage): AgUsage {
  const out: { [k: string]: number } = {};
  for (const [name, value] of Object.entries(next)) {
    const had = (sum as { [k: string]: unknown })[name];
    if (typeof value === "number" && typeof had === "number") out[name] = had + value;
  }
  return out;
}

/** `told`, and what an app reports for more work. A total that it doesn't report is left out, too. `isUnknown`: a step broke off, so
 *  every count that the app doesn't report is. */
function withMore(told: AgUsage, more: AgUsage, isUnknown: boolean): AgUsage {
  if (isUnknown) return addUsage(told, more);
  const { totalTokens: _total, ...counts } = told;
  return { ...counts, ...addUsage(told, more) };
}

/** What an app reports beside an error, in AgJSON's form or in the SDK's own (`step.usage`). */
function reportedUsage(v: unknown): AgUsage | undefined {
  const own = AgUsage.safeParse(v);
  // A count below zero is none: it would take from the steps' own.
  const all = Object.fromEntries(Object.entries({ ...mapUsage(v), ...(own.success ? own.data : {}) }).filter(([, x]) => typeof x !== "number" || x >= 0));
  return Object.keys(all).length > 0 ? all : undefined;
}

/** fullStream finishReason strings → AgFinishReason. `"error"` never reaches
 *  this map — it routes to `turn.error` in the `finish` arm. The SDK says `length`
 *  for a full context window, `content-filter` for the model's refusal and `stop` for a reply that
 *  Anthropic paused, too; only Anthropic's own reason tells them apart. */
function mapFinishReason(v: unknown, raw?: unknown): AgFinishReason {
  if (v === "length" && raw === "model_context_window_exceeded") return "context_window_exceeded";
  if (v === "content-filter" && raw === "refusal") return "refusal";
  if (v === "stop" && raw === "pause_turn") return "pause_turn";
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

/** Of a turn that waits: `paused`, unless its reply was cut short or blocked. Then that stands. `pause_turn` says that nobody has to answer. */
function whileWaiting(reason: AgFinishReason): AgFinishReason {
  return reason === "stop" || reason === "tool_call" || reason === "pause_turn" ? "paused" : reason;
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
  ["redactedContent", "redacted"], // Amazon Bedrock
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

/** By these two Google's package sends a step of a tool that Google runs back as such a step; without them it would go back as
 *  an ordinary call or result. */
function serverToolOf(bag: unknown): { [name: string]: string } {
  return Object.fromEntries(["serverToolCallId", "serverToolType"].flatMap((name) => {
    const v = asItemId(rec(bag)?.[name]);
    return v === undefined ? [] : [[name, v]];
  }));
}

/** The provider bags of a part with their `thoughtSignature`, as `providerMetadata`, and on a result with what names a
 *  provider's own tool; nothing else that a provider put beside it. */
function signedMeta(part: { [k: string]: unknown }, isResult = false): { providerMetadata?: AgProviderMeta } {
  const signed = Object.entries(rec(part["providerMetadata"]) ?? {}).flatMap(([provider, bag]) => {
    if (provider === "__proto__") return [];
    const signature = str(rec(bag)?.["thoughtSignature"]);
    const kept = { ...(signature ? { thoughtSignature: signature } : {}), ...(isResult ? serverToolOf(bag) : {}) };
    return Object.keys(kept).length === 0 ? [] : [[provider, kept] as const];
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

/** What an app reports beside the SDK's stream, in one form for every package. */
const REPORTS: ReadonlySet<string> = new Set([HOST_ASK, HOST_ASK_END, HOST_CANCELLED, HOST_COMPLETE, HOST_STARTED, HOST_TOOL_RESULT]);

/** A citation of a place in a document that the model was given: characters, pages or blocks. Only Anthropic's metadata says
 *  the place. `documentIndex` counts the documents of the request. */
function documentCitation(source: { [k: string]: unknown } | undefined): AgCitation | undefined {
  const at = rec(rec(source?.["providerMetadata"])?.["anthropic"]);
  if (source?.["sourceType"] !== "document" || at === undefined) return undefined;
  const title = str(source["title"]);
  const head = { citedText: at["cited_text"], documentIndex: at["document_index"], ...(title !== undefined ? { title: publicTitle(title) } : {}) };
  const read = AgCitation.safeParse(
    at["type"] === "char_location" ? { kind: "char", ...head, startCharIndex: at["start_char_index"], endCharIndex: at["end_char_index"], indexFrame: "source" }
    : at["type"] === "page_location" ? { kind: "page", ...head, startPage: at["start_page_number"], endPage: at["end_page_number"] }
    : at["type"] === "content_block_location" ? { kind: "block", ...head, startBlockIndex: at["start_block_index"], endBlockIndex: at["end_block_index"] }
    : undefined);
  return read.success ? read.data : undefined;
}

/**
 * A text-end part's `citations` (ai>=7.0.138, LanguageModelV4Citation
 * `{source, startIndex?, endIndex?, citedText?}`), split for the STREAMED-text
 * citations carrier (SPEC §5 text.end row). A citation whose source is a URL
 * source (`sourceType:"url"` with a string `url`) maps to an AgCitation
 * `kind:"url"` with `indexFrame:"response"` (the openai facet's url_citation
 * mapping): `citedText` is the citation's own when it is a string, else the
 * block text between its offsets when both are valid, else "". A document
 * source whose metadata gives Anthropic's place in the document maps as
 * {@link documentCitation} says. Every other entry has no AgCitation target and is
 * returned verbatim in `unmapped`, for the `ext.vercel.citations` carry (never
 * dropped silently).
 */
function splitCitations(raw: readonly unknown[], blockText: string, limit: ReadLimit): { citations: AgCitation[]; unmapped: unknown[] } {
  const citations: AgCitation[] = [];
  const unmapped: unknown[] = [];
  const offset = (v: unknown): number | null | undefined =>
    v === undefined ? undefined : typeof v === "number" && Number.isFinite(v) ? v : null;
  for (const c of raw) {
    const cit = rec(c);
    const source = rec(cit?.["source"]);
    const inDocument = documentCitation(source);
    if (inDocument !== undefined) {
      citations.push(inDocument);
      continue;
    }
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
      url: linkOf(url, limit),
      citedText,
      indexFrame: "response",
      ...(title !== undefined ? { title: publicName(title, url, limit) } : {}),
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

/** A summary the provider made of the conversation so far. No part has a type for it: Anthropic's comes as a text, OpenAI's
 *  as a `custom` part, and as thinking on ai 6. Only the provider's metadata says what it is. */
type Summary = { provider: string; text: string; opaque?: AgOpaque; itemId?: string };
function summaryOf(part: { [k: string]: unknown }): Summary | undefined {
  for (const [provider, entry] of Object.entries(rec(part["providerMetadata"]) ?? {})) {
    const meta = rec(entry);
    if (meta?.["type"] !== "compaction") continue;
    const sealed = str(meta["encryptedContent"]);
    const signature = str(meta["signature"]);
    const itemId = asItemId(meta["itemId"]);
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
export interface VercelNormalizerOptions extends ToolViewOptions, GrantModeOptions {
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
  /**
   * Send clients also the members of a provider's metadata that are named as a cost, on a text, a source, a file or a
   * `custom` part. By default they are left out. Not looked for: a cost inside a member that goes back to its provider.
   * One that stands deeper in what this version doesn't know needs `carryOriginal`, too.
   *
   * @beta
   */
  carryCost?: boolean;
  /**
   * Send clients the content of what this version doesn't know: a part, or a member that a provider or the SDK added. By
   * default they get only its name, in `ext.vercel.unparsed`. With this a part stands there too, in `native`, and a member
   * in its place, both without known forms of keys. It can hold anything that the provider writes.
   *
   * @beta
   */
  carryOriginal?: boolean;
  /**
   * Hold back the close of a successful run until your app pushes `{ type: "__host_complete__", result? }`. Its `result`
   * becomes the turn's `outcome.result`: the place for an answer that the SDK checked against your schema
   * (`result.output`), which is not in its stream. Push {@link VERCEL_HOST_ERROR} instead if the answer doesn't fit. Without
   * either, `flush()` closes the turn as the SDK ended it.
   *
   * @beta
   */
  hostCompletion?: boolean;
  /**
   * The name of the model that you give to `streamText`, for the `model` of each message. The AI SDK's stream names a model only
   * at the end of a step, which stays in the message's metadata. Leave it out if a run can change its model.
   *
   * @beta
   */
  modelId?: string;
  /** Your limit on the steps, from {@link stepLimit}. @beta */
  stepLimit?: VercelStepLimit;
  /**
   * Your tools without `execute` that ask the person something, each with a function that makes the question from the call's
   * arguments. When the run stops for such a call, the question goes out as one `hitl.ask`, and the turn waits for it. Give {@link createVercelInput} the same tools: its `answers()` takes the answer.
   *
   * @beta
   */
  questionTools?: VercelQuestionTools;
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
  // The tools of results whose call was in an earlier run, for the app's word on their view. One name for each such call, kept
  // until the run ends, as the ids of calls are.
  const earlier = new Map<string, { name: string; serverName?: string }>();
  const toolOf = (toolCallId: string) => earlier.get(toolCallId);
  const made = { ownValue: false };
  return withGrantModes(withValuesOnce(withToolViews(normalizerOf(options, earlier, made), options, toolOf), made), options, toolOf);
}

/**
 * What a tool returned goes out once, in `content`: a text as a text, every other value as one `data` block, whoever runs the
 * tool. A view that is named for the tool has its data in `uiData` by now, a text too. An MCP tool's result stays as its server
 * sent it, where the SDK hands it on in MCP's form. `ownValue` is set while the part is read: the event then has the value in `structuredContent` too, for the view.
 */
function withValuesOnce(normalizer: Normalizer, made: { ownValue: boolean }): Normalizer {
  return {
    push(native) {
      made.ownValue = false;
      const events = normalizer.push(native);
      if (!made.ownValue) return events;
      return events.map((ev) => {
        if (ev.type !== "tool.done") return ev;
        const { structuredContent: _, ...once } = ev;
        return once;
      });
    },
    flush: () => normalizer.flush(),
  };
}

function normalizerOf(options: VercelNormalizerOptions, earlier: Map<string, { name: string; serverName?: string }>, made: { ownValue: boolean }): Normalizer {
  checkTargetRevision(options.target, ACCEPTED_REVISIONS);
  const { carryErrorText: carryReason, carrySummary, carryToolList, carryCost, carryOriginal } = checkCarryOptions(options); // the others of the family have nothing to carry here
  const hostCompletion = options.hostCompletion === true;
  const ofModel = typeof options.modelId === "string" && options.modelId !== "" ? { model: options.modelId } : {};
  const a = new StreamAssembler();

  const threadId = options.threadId ?? THREAD_ID;
  const turnStem = `turn_${options.invokeId ?? `vercel_${mintInvokeNonce()}`}`;
  let turnCounter = 0;
  let questionCounter = 0;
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
  // What takes back the additions of the current part to the three collections that only grow (usedBlockIds, blockIds,
  // startedToolIds). Copying them for each part would make every step of a long run slower than the last.
  const undo: Array<() => void> = [];
  function remember(ids: Set<string>, id: string): void {
    if (ids.has(id)) return;
    ids.add(id);
    undo.push(() => ids.delete(id));
  }
  // The words of the failures that clients got a fixed text for, so that no later part passes them on.
  const said = new Set<string>();
  function kept(text: string, shown: string | undefined): void {
    if (carryReason || text === "" || text === shown || text === UNKNOWN_ERROR_TEXT || isLikeCode(text)) return;
    remember(said, text);
    const cleaned = publicErrorText(text); // as it stands where known forms of keys are taken out
    if (cleaned !== "[removed]") remember(said, cleaned);
  }
  /** {@link errFields}, and the words are remembered. */
  function errorOf(what: "request" | "tool", v: unknown): ErrorFields {
    const text = errText(v); // once: an error can be long to read
    const fields = errFields(what, v, carryReason, text);
    kept(text, fields.message);
    return fields;
  }
  // The first block ids emitted, and `<kind>:<the SDK's id>` → the id its latest block was emitted under. Both have a limit:
  // of what grows with a run, only the ids of tool calls and of requests to the user stay whole.
  let moreBlocks = 0;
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
  const usedAskIds = new Map<string, string | undefined>(); // the id of every question so far, of all turns, and its request, written (empty: the app told it)
  let lastEnd: "success" | "paused" | "failed" | undefined; // how the last turn closed; `failed`: with an error, or stopped
  let isStopped = false; // the app has stopped, and no turn has opened since
  let isCut = false; // the app has stopped a run, and the SDK's next run has not begun: what still comes is of the stopped one
  let lastWasRun = false; // the last turn that closed had a part of the SDK in it
  let aRunHasEnded = false; // a turn with a part of the SDK in it has closed
  let hasRun = false; // a part of the SDK came for the open turn, and not only reports of the app
  let completed: { result: JsonValue | undefined } | undefined; // the app said that the run is done, before the SDK's last part
  const turnOf = new Map<string, string>(); // tool call → the turn that it began in
  const doneCalls = new Set<string>(); // the calls that have their last result
  // The calls of this run that have no result yet, in the order in which they began. `isLeft`: whole, and not one that the
  // provider or the SDK runs. `input`: as it went out. Each goes with its result, so the copy that every part makes stays small.
  const calls = new Map<string, { isLeft: boolean; step: number; name?: string; input?: string; given?: unknown; byProvider?: boolean }>();
  // The calls whose result, or that they may have run, the app has reported.
  const toldOf = new Set<string>();
  // With `hostCompletion`: how the turn closes once the app has said that the run is done.
  /** The end of a text that Google may still say something of, with the end of the step. */
  let lateEnd: { id: string; fields: { providerMetadata?: AgProviderMeta }; text: string; isOnly: boolean } | undefined;
  let texts = 0; // of this step
  let resets = 0; // how often a step of this run began again
  /** The sources of this step: what each says → its id, or `null` for two that say the same. */
  const stepSources = new Map<string, string | null>();
  /** The usage of the open turn's finished steps; `{}` once one of them had none. */
  let used: AgUsage | undefined;
  /** Whether a step of the open turn broke off: it cost something, and nobody has said how much. */
  let hasCutStep = false;
  /** Whether a step of the open turn ended without any count. */
  let hasEmptyStep = false;
  let held: { finishReason: AgFinishReason; finishReasonRaw?: string; usage?: AgUsage } | undefined;
  let stashedError: ErrorFields | undefined; // last in-band error fields (arms A/B)

  /** A call begins. Under an id that an earlier call had, it is a new one. */
  function began(id: string): void {
    remember(startedToolIds, id);
    if (toldOf.has(id)) toldOf.delete(id); // copied whole by saveLocal()
    if (doneCalls.delete(id)) undo.push(() => doneCalls.add(id));
    const before = turnOf.get(id);
    turnOf.set(id, ensureTurn());
    undo.push(() => (before === undefined ? turnOf.delete(id) : turnOf.set(id, before)));
  }

  /** A call has its last result. The app can have said before that nobody knows it: a reader has that one, and takes no other. */
  function isTooLate(id: string): boolean {
    if (!toldOf.has(id)) {
      remember(doneCalls, id);
      calls.delete(id);
      return false;
    }
    tooLate(id);
    return true;
  }
  function tooLate(id: string): void {
    const short = publicErrorCode(id);
    a.emit({ type: "error", message: `The call ${short === undefined ? "" : `${short} `}has a result already. The one that came now is left out.`, code: "too_late" });
  }
  /** Whether the card has these arguments of a call. `undefined`: this run has no card of it. */
  function isOnCard(toolCallId: string | undefined, input: unknown): boolean | undefined {
    const shown = calls.get(toolCallId ?? "")?.input;
    return shown === undefined ? undefined : sameArguments(withoutSignedRequests(safeJson(input ?? {}, carryReason)), JSON.parse(shown));
  }
  /** The arguments that a call ran with, where the card has others: a person can have changed them. Of a call of an earlier
   *  run always, since this run doesn't know what the card has. */
  function ranWith(part: VercelStreamPart): { executedInput?: JsonValue } {
    if (part["input"] === undefined) return {};
    const id = str(part["toolCallId"]) ?? "";
    const isOfThisRun = !turnClosed && turnId !== undefined && turnOf.get(id) === turnId;
    const emitted = calls.get(id)?.input;
    const executedInput = withoutSignedRequests(safeJson(part["input"], carryReason));
    const ran = JSON.stringify(executedInput);
    return isOfThisRun && (emitted === undefined || emitted === ran || sameArguments(executedInput, JSON.parse(emitted))) ? {} : { executedInput };
  }
  /** The calls of this run that the SDK leaves to the app: whole, not the provider's, and with no result. In the order in
   *  which they began. A call that an open question names stands there. */
  function openCalls(): { toolCallId: string }[] {
    const asked = new Set([...pendingAsks.values()].map((ask) => ask.toolCallId));
    return [...calls].flatMap(([id, { isLeft }]) => (isLeft ? [id] : [])).filter((id) => !asked.has(id)).map((toolCallId) => ({ toolCallId }));
  }
  function paused(open = openCalls()): { type: "paused"; asks: AgPausedAsk[]; openCalls?: { toolCallId: string }[] } {
    return { type: "paused", asks: [...pendingAsks.values()], ...(open.length > 0 ? { openCalls: open } : {}) };
  }

  /** A PRIOR-CALL result (no tool.start in the open turn: streamText's initial
   *  pass, or a call of an earlier turn) names its own role:"tool" message and
   *  the open turn (c20). A call of the open turn gets nothing extra: it rides
   *  the open message. */
  function priorCall(toolCallId: string): { messageId: string; turnId: string } | Record<string, never> {
    if (!turnClosed && turnId !== undefined && turnOf.get(toolCallId) === turnId) return {};
    const turn = ensureTurn();
    return { messageId: `${turn}:${toolCallId}:result`, turnId: turn };
  }

  function noteTool(toolCallId: string, part: VercelStreamPart): void {
    const name = str(part["toolName"]);
    if (name === undefined || (!turnClosed && turnId !== undefined && turnOf.get(toolCallId) === turnId)) return;
    const { serverName } = cardOf(part);
    earlier.set(toolCallId, { name, ...(serverName !== undefined ? { serverName } : {}) });
  }

  /** The run ended well. The SDK counts a step without any count as 0: its total would look whole, so there is none then. */
  function closeWell(turn: string, { usage, ...close }: NonNullable<typeof held>, result?: JsonValue): void {
    const outcome = { type: "success" as const, ...(result !== undefined ? { result } : {}) };
    a.closeTurnDone(turn, { outcome, ...close, ...(usage !== undefined && !hasEmptyStep ? { usage } : {}) });
  }

  /** The turn has its terminal: its asks don't reach a later turn. */
  function endTurn(): void {
    turnClosed = true;
    deniedReasons.clear();
    held = undefined;
    used = undefined;
    hasCutStep = false;
    hasEmptyStep = false;
    pendingAsks.clear();
    askedIds.clear();
    calls.clear();
    aRunHasEnded ||= hasRun;
    lastWasRun = hasRun;
    hasRun = false;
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
  function ensureTurn(isQuestion = false): string {
    if (turnId === undefined || turnClosed) {
      // A question of the app's own is counted for itself: the ids of a run are the same with and without one before it.
      turnId = isQuestion ? `${turnStem}_q${++questionCounter}` : `${turnStem}_${++turnCounter}`;
      turnClosed = false;
      isStopped = false;
      completed = undefined;
      used = undefined;
      hasCutStep = false;
      hasEmptyStep = false;
      a.openTurn(turnId, threadId);
    }
    return turnId;
  }

  /** The id to open a block under: the SDK's own, or a derived one when this
   *  invoke already used it (for a block, or for a tool call). */
  function openBlockId(kind: "text" | "reasoning", id: string, messageId: string): string {
    const taken = (v: string) => usedBlockIds.has(v) || startedToolIds.has(v);
    let out = id;
    if (usedBlockIds.size < KEPT_BLOCKS) {
      for (let n = 1; taken(out); n++) out = n === 1 ? `${messageId}:${id}` : `${messageId}:${id}:${n}`;
      remember(usedBlockIds, out);
    } else out = `${messageId}:${id}:${KEPT_BLOCKS + ++moreBlocks}`; // new without a look at the others
    const key = `${kind}:${id}`;
    const before = blockIds.get(key);
    blockIds.set(key, out);
    undo.push(() => (before === undefined ? blockIds.delete(key) : blockIds.set(key, before)));
    if (blockIds.size > KEPT_BLOCKS)
      for (const [old, emitted] of blockIds) {
        if (old === key || openTextIds.has(emitted) || openReasoningIds.has(emitted)) continue;
        blockIds.delete(old);
        undo.push(() => blockIds.set(old, emitted));
        break;
      }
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
      a.openMessage({ id: msgId, role: "assistant", ...ofModel, turnId: t, threadId, stepId });
    }
    return msgId;
  }

  function endLateText(citations: AgCitation[] = []): void {
    if (lateEnd === undefined || msgId === undefined) return;
    const { id } = lateEnd;
    const fields = { ...lateEnd.fields, ...(citations.length > 0 ? { citations } : {}) };
    lateEnd = undefined;
    a.textEnd(id, msgId, Object.keys(fields).length > 0 ? fields : undefined);
  }

  /** Close any open text/reasoning streams (abort/host-error paths). */
  function endOpenStreams(atFlush: boolean): void {
    endLateText();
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

  // A cost has an option of its own, also inside an original.
  const unread = { carryErrorText: carryReason, carryOriginal, ownError, ...(carryCost ? {} : { hide: withoutCost }) };
  const filter = memberFilter(unread);
  /** `value` with the members that this package knows. The others are told by their name, before the event that `value` is for. */
  function listed(frame: string, value: JsonValue, known: KnownMembers): JsonValue {
    const read = filter(frame, value, known, { unlisted: "name" });
    for (const notice of read.notices) a.emitExt(EXT_VENDOR, "unparsed", { ...notice });
    return read.value;
  }
  /** A provider's metadata, for each provider by what is known of it. */
  function bagsOf(meta: { [k: string]: JsonValue }): { [k: string]: JsonValue } {
    return Object.fromEntries(Object.entries(meta).flatMap(([name, given]) => {
      // An id that the cleaner has changed is left out. The reply's own (`id`) stands in Anthropic's first part.
      const all: JsonValue = rec(given) === undefined ? given : Object.fromEntries(Object.entries(given as { [k: string]: JsonValue }).filter(([k, v]) => (k !== "itemId" && k !== "id") || typeof v !== "string" || asItemId(v) !== undefined));
      // This package knows what a cost is and leaves it out until the app asks for it, so no notice tells of one.
      const bag: JsonValue = carryCost || rec(all) === undefined ? all : Object.fromEntries(Object.entries(all as { [k: string]: JsonValue }).filter(([k]) => !namesACost(k)));
      const costs = carryCost ? Object.fromEntries(Object.keys(rec(bag) ?? {}).filter(namesACost).map((k) => [k, true as const])) : undefined;
      const known = knownOf(name);
      const read = rec(listed("providerMetadata", { [name]: bag }, { [name]: costs === undefined ? known : { ...known, ...costs } }))?.[name];
      if (read === undefined) return [];
      const members = rec(read) as { [k: string]: JsonValue } | undefined;
      return [[name, members === undefined ? (read as JsonValue) : Object.fromEntries(Object.entries(members).map(([k, v]) => [k, GOES_BACK[k] === true ? withoutCredentials(v) : v]))]];
    }));
  }
  /** {@link partProviderMeta}, by what is known of each provider. */
  function metaOf(part: VercelStreamPart, limit = readLimit(), meta = partProviderMeta(part, carryReason, limit)): AgProviderMeta | undefined {
    if (meta === undefined) return undefined;
    const read = bagsOf(meta as { [k: string]: JsonValue }) as AgProviderMeta; // only less than `meta`, which has been checked
    return Object.keys(read).length > 0 || Object.keys(meta).length === 0 ? read : undefined;
  }
  /** The metadata of a part of which only some members go out: `kept`. What this package doesn't know in it is told by its
   *  name all the same, and with `carryOriginal` all of it goes out. */
  function placed(part: VercelStreamPart, kept?: AgProviderMeta, cleaned?: AgProviderMeta): { providerMetadata?: AgProviderMeta } {
    const read = metaOf(part, undefined, cleaned);
    const own = carryOriginal ? (read ?? kept) : kept;
    return own === undefined ? {} : { providerMetadata: own };
  }
  /** Citations that no block has a place for, with the metadata of each source by what is known. */
  function citationsOf(v: JsonValue): JsonValue[] {
    const read = listed("citations", v, CITATIONS);
    return (Array.isArray(read) ? read : []).map((one) => {
      const { source, ...rest } = one as { [k: string]: JsonValue };
      return rec(source) === undefined ? rest : { ...rest, source: withBag("citations", source!) };
    }).filter((one) => Object.keys(one).length > 0);
  }
  /** An object with a provider's metadata in it, that by what is known of each provider. */
  function withBag(frame: string, v: JsonValue): JsonValue {
    const at = rec(v) as { [k: string]: JsonValue } | undefined;
    const given = at?.["providerMetadata"];
    const meta = rec(given) as { [k: string]: JsonValue } | undefined;
    if (at === undefined || given === undefined) return v;
    if (meta !== undefined) return { ...at, providerMetadata: bagsOf(meta) };
    const { providerMetadata: _, ...rest } = at; // it is no object with providers' names
    return { ...rest, ...(listed(frame, { providerMetadata: given }, { providerMetadata: {} }) as object) };
  }
  /** A part of a kind in {@link FRAMES}, as it goes out. */
  function frameOf(part: VercelStreamPart): JsonValue {
    const frame = withBag(part.type, listed(part.type, carried(part, carryReason), FRAMES[part.type] ?? true)) as { [k: string]: JsonValue };
    return frame["toolCall"] === undefined ? frame : { ...frame, toolCall: withBag(part.type, frame["toolCall"]) };
  }
  /** A part that this package can't read. By default clients get its name; with `carryOriginal` the part too. */
  function unreadPart(part: unknown, name: unknown, reason: "unknown" | "malformed"): void {
    a.emitExt(EXT_VENDOR, "unparsed", { ...unreadNotice({ unit: "event", reason, name, ...(carryOriginal ? { original: carried(part, carryReason) } : {}) }, unread) });
  }

  function drive(part: VercelStreamPart): void {
    if (takeHostReport(part)) return;
    if (part.type === "start") isCut = false;
    else if (isCut && part.type !== VERCEL_HOST_ERROR && part.type !== ASKS_AGAIN) {
      // The turn has its end. A tool can have run on, so clients learn that something of it came.
      if (!CUT_WITHOUT_SIGN.test(part.type)) leftOut("unplaced", part.type);
      return;
    }
    if (part.type !== "finish-step" && part.type !== "reasoning-end" && !part.type.startsWith("__host_")) endLateText();
    if (RUN_PART.test(part.type)) hasRun = true;
    // The SDK gives nothing more of a run after its last part: this is another one, and the app said nothing of the first.
    if (held !== undefined && RUN_PART.test(part.type)) releaseHeld(undefined);
    if (takeSummaryPart(part)) return;
    switch (part.type) {
      case ASKS_AGAIN: {
        askFor(part["asks"]);
        return;
      }
      case "start": {
        ensureTurn();
        return;
      }

      case "start-step": {
        const t = ensureTurn();
        // Seal a dangling previous step defensively (the real wire always
        // closes via finish-step first — verified tool-two-step capture).
        hasCutStep ||= stepId !== undefined;
        if (msgId !== undefined) closeOpenMessage();
        stepSources.clear();
        texts = 0;
        stepIndex += 1;
        stepId = `step_${stepIndex}`;
        a.emit({ type: "step.start", id: stepId, turnId: t });
        msgId = `msg_${t}_s${stepIndex}`;
        a.openMessage({ id: msgId, role: "assistant", ...ofModel, turnId: t, threadId, stepId });
        const warnings = part["warnings"];
        if (Array.isArray(warnings) && warnings.length > 0) {
          a.emitExt(EXT_VENDOR, "warnings", { stepId, warnings: listed("warnings", cleanedResult(withoutCreditTokens(safeJson(warnings, carryReason)), anyName), WARNINGS) });
        }
        return;
      }

      // Nothing to tell: the connection is alive.
      case "ping":
        return;

      case "reset-step": {
        // "discard parts from the current step before replacement output arrives" (the SDK's guide): the message goes, with its
        // blocks, and what comes next has a new one.
        if (msgId === undefined) return;
        const [gone, turn] = [msgId, ensureTurn()];
        endOpenStreams(false);
        a.closeMessage(gone);
        a.emit({ type: "message.remove", id: gone, turnId: turn });
        for (const [id, { step }] of calls) {
          if (step !== stepIndex) continue;
          calls.delete(id);
          pendingToolIds.delete(id);
          settleAsksOf(id);
        }
        stepSources.clear();
        texts = 0;
        resets += 1;
        hasCutStep = true; // the first attempt
        msgId = `msg_${turn}_s${stepIndex}_r${resets}`;
        a.openMessage({ id: msgId, role: "assistant", ...ofModel, turnId: turn, threadId, ...(stepId !== undefined ? { stepId } : {}) });
        return;
      }

      case "text-start": {
        const native = str(part["id"]);
        if (native === undefined) break;
        const msg = ensureMessage();
        const id = openBlockId("text", native, msg);
        openTextIds.add(id);
        texts += 1;
        textById.set(id, "");
        // The part's providerMetadata bag rides text.start/text.end verbatim.
        // Load-bearing case: OpenAI's gpt-5.5+ `phase` ("commentary" |
        // "final_answer") surfaces as providerMetadata.openai.phase on both
        // parts. OpenAI requires it resent on follow-up requests, and a
        // consumer that cannot see it merges commentary into the answer. The
        // openai facet carries the same field on text.end (openai-agents
        // index.ts `phaseMeta`); on text.start it is known before any delta.
        const meta = metaOf(part);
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
        const signed = text.length > 0 ? placed(part, signedMeta(part).providerMetadata) : {};
        if (signed.providerMetadata !== undefined) {
          textById.set(id, (textById.get(id) ?? "") + text);
          a.emit({ type: "text.delta", id, messageId: msg, delta: text, ...signed });
          return;
        }
        if (text.length === 0 && part["providerMetadata"] !== undefined) {
          const meta = metaOf(part);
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
        const meta = metaOf(part, limit); // see text-start
        // ai>=7.0.138: `citations` on text-end. URL citations ride the
        // STREAMED-text citations carrier; the rest ride ext.vercel.citations.
        const split = Array.isArray(part["citations"]) ? splitCitations(part["citations"], blockText, limit) : undefined;
        const fields = {
          ...(meta !== undefined ? { providerMetadata: meta } : {}),
          ...(split !== undefined && split.citations.length > 0 ? { citations: split.citations } : {}),
        };
        const msg = ensureMessage();
        // Google's provider names the sources during the text, and with the end of the step what rests on them.
        if (stepSources.size > 0 && split === undefined && Object.keys(rec(part["providerMetadata"]) ?? {}).every((name) => GOOGLE_KEYS.includes(name))) {
          lateEnd = { id, fields, text: blockText, isOnly: texts === 1 };
          return;
        }
        a.textEnd(id, msg, Object.keys(fields).length > 0 ? fields : undefined);
        if (split !== undefined && split.unmapped.length > 0) {
          const citations = citationsOf(withoutKnownKeys(withoutCreditTokens(safeJson(split.unmapped, carryReason)), limit));
          if (citations.length > 0) a.emitExt(EXT_VENDOR, "citations", { textId: id, citations });
        }
        return;
      }

      case "reasoning-start": {
        const native = str(part["id"]);
        if (native === undefined) break;
        const msg = ensureMessage();
        const id = openBlockId("reasoning", native, msg);
        openReasoningIds.add(id);
        const own = placed(part);
        if (own.providerMetadata === undefined) a.reasoningStart(id, msg);
        else a.emit({ type: "reasoning.start", id, messageId: msg, ...own }); // the sugar takes no metadata
        reasoningSeals.delete(id);
        keepSeals(id, part);
        return;
      }
      case "reasoning-delta": {
        const id = blockId("reasoning", part);
        const text = str(part["text"]); // `text` here too (verified)
        if (id === undefined || text === undefined) break;
        const msg = ensureMessage();
        a.reasoningDelta(id, msg, text, { cumulative: false, ...placed(part) });
        keepSeals(id, part);
        return;
      }
      case "reasoning-end": {
        const id = blockId("reasoning", part);
        if (id === undefined) break;
        openReasoningIds.delete(id);
        const msg = ensureMessage();
        const own = placed(part, thinkingIdOf(part));
        if (own.providerMetadata === undefined) a.reasoningEnd(id, msg);
        else a.emit({ type: "reasoning.end", id, messageId: msg, ...own });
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
        began(id);
        calls.set(id, { isLeft: false, step: stepIndex });
        a.toolStart({
          toolCallId: id,
          name,
          messageId: ensureMessage(),
          ...(typeof part["dynamic"] === "boolean" ? { dynamic: part["dynamic"] } : {}),
          ...cardOf(part),
          ...viewOf(part),
          ...(typeof part["providerExecuted"] === "boolean"
            ? { providerExecuted: part["providerExecuted"] }
            : {}),
        });
        // ai>=7.0.142: `inputEncoding` ("json" | "text"; absent = JSON) says how
        // this call's tool-input-delta text is encoded ("text": raw, e.g. a
        // custom tool). tool.start has no member for it, so it rides
        // ext.vercel.input-encoding beside the call, verbatim.
        if (part["inputEncoding"] !== undefined) {
          const read = listed(part.type, { inputEncoding: safeJson(part["inputEncoding"], carryReason) }, INPUT_ENCODING) as { [k: string]: JsonValue };
          if (read["inputEncoding"] !== undefined) a.emitExt(EXT_VENDOR, "input-encoding", { toolCallId: id, ...read });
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
        const written = JSON.stringify(input);
        if (!pendingToolIds.has(toolCallId)) {
          // Non-streamed call: synthesize the start+delta pair so the tool
          // lifecycle stays well-formed (openai-facet built-in-tool precedent).
          a.toolStart({
            toolCallId,
            name,
            messageId: ensureMessage(),
            ...(typeof part["dynamic"] === "boolean" ? { dynamic: part["dynamic"] } : {}),
            ...cardOf(part),
            ...viewOf(part),
            // A provider-executed call (a provider tool such as web search)
            // must say so on its tool.start, streamed or not: a client MUST
            // NOT execute it (SPEC tool.start providerExecuted).
            ...(typeof part["providerExecuted"] === "boolean"
              ? { providerExecuted: part["providerExecuted"] }
              : {}),
          });
          a.toolArgsDelta(toolCallId, written, { cumulative: false });
        }
        pendingToolIds.delete(toolCallId);
        began(toolCallId);
        calls.set(toolCallId, { isLeft: part["providerExecuted"] !== true, step: stepIndex, name, input: written, given: part["input"], byProvider: part["providerExecuted"] === true });
        const signature = thoughtSignature(part);
        const cleaned = partProviderMeta(part, carryReason, readLimit()); // once for both: a long one takes its time
        a.toolArgsAssembled(toolCallId, input, { ...(signature !== undefined ? { signature } : {}), ...placed(part, originOf(part, cleaned), cleaned) });
        if (part["invalid"] === true) {
          a.emitExt(EXT_VENDOR, "invalid-tool-call", {
            toolCallId,
            error: errorOf("request", part["error"]).message, // it can quote what the model wrote; the text for a tool stands only in a tool.done
          });
        }
        return;
      }
      case "tool-result": {
        const toolCallId = str(part["toolCallId"]);
        if (toolCallId === undefined) break;
        settleAsksOf(toolCallId);
        const executed = ranWith(part); // before the call has its result
        if (part["preliminary"] === true ? toldOf.has(toolCallId) : isTooLate(toolCallId)) return;
        const open = calls.get(toolCallId);
        if (open !== undefined) calls.set(toolCallId, { ...open, isLeft: false }); // the SDK runs it
        const given = withoutSignedRequests(safeJson(part["output"], carryReason));
        const output = isFromMcp(part) && isFailedMcpResult(given) ? cleanedResult(given) : withoutFailureText(part, given, carryReason);
        for (const text of replacedTexts(given, output)) kept(text, undefined);
        const preliminary = part["preliminary"] === true;
        noteTool(toolCallId, part);
        // An MCP result's isError sets the outcome (§2.2): @ai-sdk/mcp returns such a result, it does not throw.
        const mcp = mcpToolResult(part, output, carryReason);
        made.ownValue = mcp === undefined;
        const failed = isFailedServerCall(part, given) ? serverCallFailure(output as { [k: string]: JsonValue }) : undefined; // the SDK doesn't say so
        a.toolDone({
          toolCallId,
          ...priorCall(toolCallId),
          ...executed,
          outcome: mcp?.isError === true || failed !== undefined ? "error" : "ok",
          ...(mcp?.isError === true ? { isError: true as const } : {}),
          ...(failed !== undefined ? { isError: true as const, ...failed } : {}),
          ...(mcp !== undefined
            ? {
                content: mcp.content,
                ...(mcp.structuredContent !== undefined ? { structuredContent: mcp.structuredContent } : {}),
                ...(mcp.uiData !== undefined ? { uiData: mcp.uiData } : {}),
                ...(mcp._meta !== undefined ? { _meta: mcp._meta } : {}),
              }
            : {
                structuredContent: output, // only until its view has it: see withValuesOnce
                content: [typeof output === "string" ? { type: "text", text: output } : { type: "data", name: str(part["toolName"]) ?? "", data: output }],
              }),
          ...(preliminary ? { more: true, preliminary: true } : {}),
          ...(typeof part["dynamic"] === "boolean" ? { dynamic: part["dynamic"] } : {}),
          // Gemini signs a result too, and reads these members when it goes back.
          ...placed(part, signedMeta(part, true).providerMetadata),
          ...viewOf(part),
        });
        return;
      }
      case "tool-error": {
        const toolCallId = str(part["toolCallId"]);
        if (toolCallId === undefined) break;
        settleAsksOf(toolCallId);
        const executed = ranWith(part);
        if (isTooLate(toolCallId)) return;
        noteTool(toolCallId, part);
        // The tool's own error and one of the MCP client are the same part, so the framework's rule holds for both.
        const { message, code } = errorOf("tool", part["error"]);
        a.toolDone({
          toolCallId,
          ...priorCall(toolCallId),
          ...executed,
          outcome: "error",
          isError: true,
          errorText: message,
          ...(code !== undefined ? { errorCode: code } : {}),
          content: [{ type: "text", text: message }],
          ...placed(part, signedMeta(part, true).providerMetadata), // the SDK sends a failed result back the same way
          ...viewOf(part),
        });
        return;
      }
      case "tool-approval-request": {
        // Whatever becomes of the request: such a call waits for a yes or is settled by a rule of the app. It isn't left to the app.
        const asked = calls.get(str(rec(part["toolCall"])?.["toolCallId"]) ?? "");
        const askId = str(part["approvalId"]);
        const callId = str(rec(part["toolCall"])?.["toolCallId"]);
        const request = writtenRequest(rec(part["toolCall"]));
        // One question for each id, whatever turn it comes in. The same request again leaves its turn waiting for the same
        // question. Another one under that id, with other arguments too, is no question that a person could answer: its call
        // stays open. So does the call of a request that can't be compared.
        const isUsed = askId !== undefined && usedAskIds.has(askId);
        const before = isUsed ? usedAskIds.get(askId) : undefined;
        const isOther = isUsed && (request === undefined || before !== request) && !(before === "" && askedIds.has(askId));
        if (asked !== undefined && !isOther) calls.set(callId!, { ...asked, isLeft: false });
        if (part["isAutomatic"] === true || askId === undefined || askId === "" || askedIds.has(askId) || isOther) {
          // No ask: the frame carries it, without the signature (header).
          const { signature: _signature, ...rest } = part;
          const why = rest["reason"];
          a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: frameOf({ ...rest, ...(typeof why === "string" ? { reason: publicAskText(why) } : {}) } as VercelStreamPart) });
          return;
        }
        const call = rec(part["toolCall"]);
        const toolCallId = str(call?.["toolCallId"]);
        const reason = str(part["reason"]);
        const ask = withNotShown({
          askId,
          kind: "approval",
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ...(reason !== undefined ? { reason: publicAskText(reason) } : {}),
          ...(call?.["providerExecuted"] === true ? { metadata: { [PROVIDER_RUN_META]: true } } : {}),
        }, call?.["input"], call?.["providerExecuted"] === true, false, isOnCard(toolCallId, call?.["input"]) !== true);
        const turn = ensureTurn();
        const isAgain = usedAskIds.has(askId);
        askedIds.add(askId);
        usedAskIds.set(askId, request);
        pendingAsks.set(askId, ask);
        if (!isAgain) a.emit({ type: "hitl.ask", turnId: turn, ...ask });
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
            if (reason !== undefined) deniedReasons.set(toolCallId, publicErrorText(reason));
            else deniedReasons.delete(toolCallId);
          }
        }
        const { reason: why } = part;
        a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: frameOf(typeof why === "string" ? { ...part, reason: publicErrorText(why) } : part) });
        return;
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
        if (toldOf.has(toolCallId)) return; // the SDK was told no, so that the call doesn't run again
        remember(doneCalls, toolCallId);
        calls.delete(toolCallId);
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
        const searchDisplay = searchDisplayOf(part);
        if (searchDisplay !== undefined) a.emit({ type: "display.required", turnId: ensureTurn(), provider: "google", html: searchDisplay });
        if (msgId !== undefined) {
          // The step's response identity only surfaces HERE (verified) —
          // land it as message metadata before sealing.
          const metadata: { [k: string]: JsonValue } = {};
          if (response !== undefined) {
            const responseId = asItemId(response["id"]);
            const modelId = str(response["modelId"]);
            const rawFinish = str(part["rawFinishReason"]);
            if (responseId !== undefined) metadata["responseId"] = responseId;
            if (modelId !== undefined) metadata["model"] = modelNameOf(modelId);
            if (rawFinish !== undefined) metadata["rawFinishReason"] = publicErrorText(rawFinish);
          }
          // Anthropic's stop details (@ai-sdk/anthropic: a refusal's {type,
          // category?, explanation?, recommendedModel?} on the finish-step's
          // providerMetadata.anthropic.stopDetails) ride beside rawFinishReason,
          // verbatim, less every provider credit token at any depth (SPEC
          // §13.10: a provider credit token is never emitted) and known forms of keys. Only when present.
          const stopDetails = rec(rec(part["providerMetadata"])?.["anthropic"])?.["stopDetails"];
          if (rec(stopDetails) !== undefined) metadata["stopDetails"] = listed("stopDetails", withoutKnownKeys(withoutCreditTokens(safeJson(stopDetails, carryReason)), readLimit()), STOP_DETAILS);
          const grounding = groundingOf(part, carryReason);
          if (grounding !== undefined) {
            const { groundingSupports, ...searched } = listed("groundingMetadata", grounding, GROUNDING) as { [k: string]: JsonValue };
            const { text, isOnly } = lateEnd ?? {};
            const { citations, rest } = supportsOf(groundingSupports ?? [], chunksOf(part), stepSources, (cited) => text !== undefined && (isOnly === true || (cited !== "" && text.includes(cited))));
            endLateText(citations);
            const kept = carryOriginal ? groundingSupports : rest;
            const left = { ...searched, ...(Array.isArray(kept) && kept.length > 0 ? { groundingSupports: kept } : {}) };
            if (Object.keys(left).length > 0) metadata["groundingMetadata"] = left;
          }
          if (Object.keys(metadata).length > 0) {
            a.emit({ type: "message.metadata", messageId: msgId, metadata });
          }
        }
        const usage = mapUsage(part["usage"]);
        closeOpenMessage(usage);
        hasEmptyStep ||= usage === undefined;
        used = used === undefined ? (usage ?? {}) : addUsage(used, usage ?? {});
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
          const read = listed("finish", { stoppedBy: withoutKnownKeys(safeJson(part["stoppedBy"], carryReason), readLimit()) }, STOPPED_BY) as { [k: string]: JsonValue };
          if (read["stoppedBy"] !== undefined) a.emitExt(EXT_VENDOR, "stopped-by", read);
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
          lastEnd = "failed";
          a.emit({ type: "turn.abort", turnId: t, reason: "interrupted" });
        } else if (str(part["finishReason"]) === "error") {
          // The stashed arm-A fields (message + optional code/retriable) close
          // the turn; a bare finish{error} with no prior error part falls back.
          const code = publicErrorCode(part["rawFinishReason"]); // the provider's own word, such as "schema_enforcement_failed"
          lastEnd = "failed";
          a.closeTurnError(t, {
            ...(stashedError ?? { message: "provider error", ...(code !== undefined ? { code } : {}) }),
            ...(usage !== undefined ? { usage } : {}),
          });
        } else {
          const mapped = mapFinishReason(part["finishReason"], part["rawFinishReason"]);
          askOfTools();
          const open = openCalls();
          const waiting = pendingAsks.size > 0 || open.length > 0;
          const finishReason = waiting ? whileWaiting(mapped) : mapped;
          const finishReasonRaw = fallbackFinishReasonRaw(finishReason, part);
          lastEnd = waiting ? "paused" : "success";
          const close = { finishReason, ...(finishReasonRaw !== undefined ? { finishReasonRaw } : {}), ...(usage !== undefined ? { usage } : {}) };
          if (!waiting && options.stepLimit?.wasReached() === true) {
            held = close; // for its usage
            drive({ type: VERCEL_HOST_ERROR, code: "step_limit", message: "The agent reached its step limit." }); // the app's word
            return;
          }
          if (hostCompletion && !waiting) {
            held = close; // the app still has to say that the run is done, and how
            stashedError = undefined;
            if (completed !== undefined) releaseHeld(completed.result); // it already has
            return;
          }
          if (waiting) a.closeTurnDone(t, { outcome: paused(open), ...close });
          else closeWell(t, close);
        }
        endTurn();
        stashedError = undefined;
        return;
      }

      case "error": {
        // Non-terminal advisory (arm A); stashed for arm B's flush self-seal
        // and the finish{error} close. `code`/`retriable` present only when
        // the payload exposes StreamProviderError fields (see errFields).
        stashedError = errorOf("request", part["error"]);
        a.emit({ type: "error", ...stashedError });
        return;
      }

      case VERCEL_HOST_ERROR: {
        // Arm C: transport failure thrown out of the iterator; host sentinel
        // (message-only — the host renders the throw to a string).
        // A text is the app's own and goes out, cleaned. A thrown error is the framework's wording, in its place or pushed itself.
        const { message, code } = part;
        const thrown = isError(part) ? part : typeof message === "object" && message !== null ? message : undefined;
        if (thrown !== undefined) stashedError = errorOf("request", thrown);
        else {
          const own = failure("request", "", code, carryReason).code;
          stashedError = { message: typeof message === "string" ? publicErrorText(message) : "host iteration error", ...(own !== undefined ? { code: own } : {}) };
        }
        // The run has paused or failed already, and an app can push this whenever `result.output` rejects: no second end. After
        // a run that ended well it gets a turn of its own.
        // A question of the app's own is no run: the run that fails after it has not been told.
        const again = turnClosed && (lastEnd === "failed" || (lastEnd === "paused" && lastWasRun));
        const t = again ? undefined : ensureTurn();
        a.emit({ type: "error", ...stashedError });
        if (t === undefined) {
          stashedError = undefined;
          return;
        }
        hasCutStep ||= stepId !== undefined;
        closeOpenMessage();
        lastEnd = "failed";
        // What the app reports covers only work that the stream didn't. The run's total, once there, has all its steps in it.
        const told = held?.usage ?? used;
        const isUnknown = held?.usage === undefined && hasCutStep;
        const more = reportedUsage(part["usage"]);
        const usage = told === undefined ? more : more === undefined ? (isUnknown ? undefined : told) : withMore(told, more, isUnknown);
        a.closeTurnError(t, { ...stashedError, ...(usage !== undefined && Object.keys(usage).length > 0 ? { usage } : {}) });
        endTurn();
        stashedError = undefined;
        return;
      }

      case "abort": {
        const t = ensureTurn();
        closeOpenMessage(); // messageEnd BEFORE turn.abort (R5 ordering rule)
        const reason = str(part["reason"]);
        lastEnd = "failed";
        a.emit({ type: "turn.abort", turnId: t, ...(reason !== undefined ? { reason: isPlainStop(reason) ? "cancelled" : publicErrorText(reason) } : {}) });
        endTurn();
        return;
      }

      case "source": {
        // Every page or document that a search found or the answer rests on; the citations on a text say which it uses.
        const limit = readLimit();
        const id = str(part["id"]);
        const sourceId = id === undefined ? undefined : publicName(id, part["url"], limit);
        const source = sourceOf(part, limit);
        if (sourceId === undefined || source === undefined) break;
        const key = sourceKey(part);
        stepSources.set(key, stepSources.has(key) ? null : sourceId);
        const meta = metaOf(part, limit);
        a.emit({ type: "source", turnId: ensureTurn(), sourceId, source, ...(meta !== undefined ? { providerMetadata: meta } : {}) });
        return;
      }

      case "file":
      case "reasoning-file": {
        const block = fileBlock(part["file"]);
        if (block === undefined) break;
        const meta = metaOf(part);
        // No block says that a file belongs to the thinking, so that one stays a frame, with its bytes once. ai 6 has no
        // part of its own for it; there Google's provider marks the file.
        if (part.type === "reasoning-file" || Object.values(meta ?? {}).some((m) => rec(m)?.["thought"] === true)) {
          const { data: base64, mediaType } = block.source;
          a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: frameOf({ ...part, file: { base64, mediaType } }) });
          return;
        }
        a.contentBlock(ensureMessage(), { ...block, ...(meta !== undefined ? { providerMetadata: meta } : {}) });
        return;
      }

      case "custom": {
        // `anthropic.fallback`: whose part it is stands first. A tool list goes whole or as its sign, by its own option.
        const kind = str(part["kind"]);
        const isList = kind?.endsWith(TOOL_LIST) === true;
        const owner = kind?.split(".")[0] ?? "";
        // One of a provider that isn't known goes out if it holds something that may have to go back.
        // Its kind is that provider's own text: one that a notice would not tell as a name is not told here either.
        const mayGoBack = kind !== undefined && !isKnownProvider(owner) && unreadNotice({ unit: "event", reason: "unknown", name: kind }, unread)["name"] === kind && Object.values(rec(part["providerMetadata"]) ?? {}).some((bag) => Object.keys(rec(bag) ?? {}).some((k) => Object.hasOwn(GOES_BACK, k)));
        if (kind === undefined || (!CUSTOM_KINDS.has(kind) && !isList && !mayGoBack)) return unreadPart(part, kind, kind === undefined ? "malformed" : "unknown");
        a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: isList ? carried(carryToolList ? part : withoutToolList(part), carryReason) : frameOf(carryToolList ? part : withoutToolList(part)) });
        return;
      }

      case "raw": {
        a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: cleanedRaw(listed("raw", carried(part, carryReason), FRAMES["raw"]!)) });
        return;
      }

      default:
        break; // → tolerant frame carry below
    }
    // An unknown part, or a known one whose value nobody can use, is told by its name.
    if (Object.hasOwn(FRAMES, part.type) && !KNOWN_PARTS.has(part.type)) a.emitExt(EXT_VENDOR, "frame", { kind: part.type, frame: frameOf(part) });
    else unreadPart(part, part.type, KNOWN_PARTS.has(part.type) ? "malformed" : "unknown");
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

  function releaseHeld(result: JsonValue | undefined): void {
    if (held === undefined || turnId === undefined) return;
    // The app can report a question after the SDK's last part.
    lastEnd = pendingAsks.size > 0 ? "paused" : "success";
    if (pendingAsks.size > 0) a.closeTurnDone(turnId, { ...held, outcome: paused(), finishReason: whileWaiting(held.finishReason) });
    else closeWell(turnId, held, result);
    endTurn();
  }

  /** What the app says beside the SDK's stream. It has the same form on every package, and no client sees it. */
  function takeResult({ toolCallId, outcome: said, isError, errorText, willContinue: _more, scheduling: _when, ...rest }: AgInputToolResult, omitted: readonly { ignoredType?: string }[]): void {
    if (doneCalls.has(toolCallId) || toldOf.has(toolCallId)) return tooLate(toolCallId);
    toldOf.add(toolCallId);
    calls.delete(toolCallId);
    settleAsksOf(toolCallId);
    const outcome = said ?? (isError === true ? "error" : "ok");
    a.toolDone({ ...rest, toolCallId, ...priorCall(toolCallId), outcome, ...(outcome === "error" ? { isError: true as const, ...(errorText !== undefined ? { errorText } : {}) } : {}) });
    for (const { ignoredType } of omitted) a.emitExt(EXT_VENDOR, "unparsed", { ...unreadNotice({ unit: "part", reason: "unknown", name: ignoredType }, { ...unread, carryOriginal: false }) });
  }
  /** Closes a turn in which only the app has spoken, such as of a pause that it closed or of a question: no run is coming. */
  function endWithoutRun(turn: string, result?: JsonValue): void {
    const isWaiting = pendingAsks.size > 0;
    lastEnd = isWaiting ? "paused" : "success";
    a.closeTurnDone(turn, isWaiting ? { outcome: paused([]), finishReason: "paused" } : { outcome: { type: "success", ...(result !== undefined ? { result } : {}) }, finishReason: "unknown" }); // no model has said why it ended
    endTurn();
  }
  function takeHostReport(part: VercelStreamPart): boolean {
    if (!part.type.startsWith("__host_")) return false;
    let report: ReturnType<typeof readHostReport>;
    try {
      // A checked answer can hold what JSON doesn't, such as a date.
      report = readHostReport({ ...part, ...(part["result"] !== undefined ? { result: safeJson(part["result"], carryReason) } : {}) } as JsonValue);
    } catch {
      report = REPORTS.has(part.type) ? "malformed" : undefined; // a member of it throws when it is read
    }
    if (report === undefined) return false;
    if (report === "malformed" && (part.type === HOST_ASK || part.type === HOST_ASK_END)) leftOut("malformed", part.type);
    else if (report === "malformed") a.emit({ type: "error", message: "A report of the app can't be read.", code: "malformed_host_report" });
    else if (report.type === HOST_COMPLETE) {
      if (held !== undefined) {
        stashedError = undefined; // the app's word counts
        releaseHeld(report.result);
      }
      else if (turnId !== undefined && !turnClosed) {
        if (hasRun) completed = { result: report.result };
        else endWithoutRun(turnId, report.result);
      }
    }
    else if (report.type === HOST_CANCELLED && (turnId === undefined || turnClosed)) isStopped = true;
    else if (report.type === HOST_CANCELLED) {
      const turnId = ensureTurn(); // the open one
      isCut = hasRun;
      closeOpenMessage();
      lastEnd = "failed";
      a.emit({ type: "turn.abort", turnId, reason: "cancelled" });
      endTurn();
    }
    else if (report.type === HOST_STARTED && !toldOf.has(report.toolCallId) && !doneCalls.has(report.toolCallId)) {
      toldOf.add(report.toolCallId);
      calls.delete(report.toolCallId);
      settleAsksOf(report.toolCallId);
      a.toolDone({ toolCallId: report.toolCallId, ...priorCall(report.toolCallId), outcome: "error", isError: true, errorText: RESULT_UNKNOWN, content: [{ type: "text", text: RESULT_UNKNOWN }] });
    }
    // A question that the SDK's stream doesn't have, such as one that an MCP server asks during a call.
    else if (report.type === HOST_ASK) takeAsk(report.ask);
    else if (report.type === HOST_ASK_END) pendingAsks.delete(report.askId);
    // The result of a call that was left to the app: the SDK gets it in the messages and shows it in no stream.
    else if (report.type === HOST_TOOL_RESULT) takeResult(report.result, report.omitted ?? []);
    // The SDK's own stream says what was refused.
    return true;
  }

  /** The app has to know which question nobody is asked, and why. Text and codes are those of every package. Nothing else of the
   *  question is repeated. */
  /** The one sign of a question that nobody is asked. It says nothing of the question: the app knows what it reported. */
  /** A notice that something of this name came and has no place. */
  function leftOut(reason: "malformed" | "unplaced", name: string = HOST_ASK): void {
    a.emitExt(EXT_VENDOR, "unparsed", { ...unreadNotice({ unit: "event", reason, name }, { ...unread, carryOriginal: false }) });
  }
  function takeAsk(ask: AgPausedAsk): void {
    const isOpen = turnId !== undefined && !turnClosed;
    const hasFailed = !isOpen && (lastEnd === "failed" || isStopped);
    // A call of an earlier reply can have the same id: then the later one has begun, and is in neither list.
    const hasResult = ask.toolCallId !== undefined && (doneCalls.has(ask.toolCallId) || toldOf.has(ask.toolCallId));
    // An id counts once, also when the question looks the same: nobody should wait for an answer to the second.
    if (hasFailed || hasResult || usedAskIds.has(ask.askId)) return leftOut("unplaced");
    askFor([ask]);
  }
  /** The questions of the app's own tools, once the run has stopped for them. A call that has a question already gets no second. */
  function askOfTools(): void {
    const asks = openCalls().flatMap(({ toolCallId }) => {
      const call = calls.get(toolCallId);
      const ask = questionOf(options.questionTools, call?.name ?? "", toolCallId, call?.given);
      return ask === undefined || usedAskIds.has(ask.askId) ? [] : [ask];
    });
    if (asks.length > 0) askFor(asks);
  }
  function askFor(asks: unknown): void {
    // A run that waits in a question of the app goes on in its turn, also where the question comes before the run's first part.
    // Once a run has ended, nobody can tell a late question of it from an early one of the next.
    const isOfTheRun = !aRunHasEnded && Array.isArray(asks) && asks.some((one) => rec(one)?.["duringRun"] === true);
    const inRun = (turnId !== undefined && !turnClosed) || isOfTheRun;
    if (!inRun) lastEnd = "paused";
    const t = ensureTurn(!inRun);
    for (const one of Array.isArray(asks) ? asks : []) {
      const read = AgPausedAsk.safeParse(one);
      if (!read.success || askedIds.has(read.data.askId)) continue;
      const call = calls.get(read.data.toolCallId ?? "");
      const ask = withNotShown(read.data, call?.given, call?.byProvider === true, false, isOnCard(read.data.toolCallId, call?.given) === false); // the app asks before the SDK does, also about a call of an earlier run
      const isAgain = usedAskIds.has(ask.askId);
      askedIds.add(ask.askId);
      if (!isAgain) usedAskIds.set(ask.askId, "");
      pendingAsks.set(ask.askId, ask);
      if (!isAgain) a.emit({ type: "hitl.ask", turnId: t, ...ask });
    }
    if (inRun) return;
    a.closeTurnDone(t, { outcome: paused([]), finishReason: "paused" });
    endTurn();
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

  /** The facet's own per-invoke state, for a per-native transaction; what only grows is in `undo`. */
  function saveLocal() {
    return {
      moreBlocks,
      hasRun,
      aRunHasEnded,
      lastWasRun,
      lateEnd,
      texts,
      resets,
      stepSources: [...stepSources],
      held,
      used,
      hasCutStep,
      hasEmptyStep,
      turnCounter,
      questionCounter,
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
      deniedReasons: [...deniedReasons],
      pendingAsks: [...pendingAsks],
      calls: [...calls],
      reasoningSeals: [...reasoningSeals],
      askedIds: [...askedIds],
      usedAskIds: [...usedAskIds],
      lastEnd,
      isStopped,
      isCut,
      completed,
      toldOf: [...toldOf],
      stashedError,
    };
  }
  function restoreLocal(s: ReturnType<typeof saveLocal>): void {
    while (undo.length > 0) undo.pop()!();
    hasRun = s.hasRun;
    aRunHasEnded = s.aRunHasEnded;
    lastWasRun = s.lastWasRun;
    lateEnd = s.lateEnd;
    texts = s.texts;
    resets = s.resets;
    stepSources.clear();
    for (const [k, v] of s.stepSources) stepSources.set(k, v);
    held = s.held;
    used = s.used;
    hasCutStep = s.hasCutStep;
    hasEmptyStep = s.hasEmptyStep;
    moreBlocks = s.moreBlocks;
    turnCounter = s.turnCounter;
    questionCounter = s.questionCounter;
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
    deniedReasons.clear();
    for (const [k, v] of s.deniedReasons) deniedReasons.set(k, v);
    pendingAsks.clear();
    for (const [k, v] of s.pendingAsks) pendingAsks.set(k, v);
    calls.clear();
    for (const [k, v] of s.calls) calls.set(k, v);
    reasoningSeals.clear();
    for (const [k, v] of s.reasoningSeals) reasoningSeals.set(k, v);
    askedIds.clear();
    for (const k of s.askedIds) askedIds.add(k);
    usedAskIds.clear();
    for (const [k, v] of s.usedAskIds) usedAskIds.set(k, v);
    lastEnd = s.lastEnd;
    isStopped = s.isStopped;
    isCut = s.isCut;
    completed = s.completed;
    toldOf.clear();
    for (const k of s.toldOf) toldOf.add(k);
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
    undo.length = 0;
    try {
      step();
    } catch (err) {
      a.rollback(cp);
      restoreLocal(local);
      emitNormalizerError(err);
    }
    return a.drain().map((event) => withoutCopies(event, said));
  }

  return {
    push(raw: unknown): AgEvent[] {
      return transact(() => {
        // A server's word on how the inputs stand. A question without a run has closed its turn already, so there is none to close.
        if (a.inputReport(raw, { vendor: EXT_VENDOR, threadId, closeQuestion: () => {} })) return;
        // NOT normalized at entry, unlike the other facets: a live fullStream
        // part carries class instances the drive switch recognizes by class,
        // above all the `error` part's Error (StreamProviderError): plain JSON
        // drops an Error's non-enumerable message, so a JSON-shaped copy would
        // lose its text.
        // Carried values go through safeJson (core toJsonValueSafe) per site
        // instead; anything else that throws is caught by transact().
        if (!isVercelStreamPart(raw)) {
          unreadPart(raw, rec(raw)?.["type"], "malformed");
          return;
        }
        drive(raw);
      });
    },
    flush(): AgEvent[] {
      const sealed = transact(sealTurn);
      return [...sealed, ...a.flush().map((event) => withoutCopies(event, said))];
    },
  };

  /** flush()'s facet-side seal, before the assembler's own INV-FLUSH close. */
  function sealTurn(): void {
    {
      if (turnId !== undefined && !turnClosed) {
        if (!hasRun && pendingAsks.size > 0) endWithoutRun(turnId);
        else if (held !== undefined && stashedError === undefined) releaseHeld(undefined);
        else if (stashedError !== undefined) {
          // Arm B: in-band error and the stream just ended (doStream
          // rejection — verified: [start, error] then EOF). Self-seal with the
          // stashed fields (message + optional code/retriable).
          hasCutStep ||= stepId !== undefined;
          closeOpenMessage(undefined, true);
          lastEnd = "failed";
          const usage = held?.usage ?? (hasCutStep ? undefined : used);
          a.closeTurnError(turnId, { ...stashedError, ...(usage !== undefined && Object.keys(usage).length > 0 ? { usage } : {}) });
          endTurn();
          stashedError = undefined;
        } else {
          // Truncated stream with no error signal: seal the message; the
          // engine's flush (INV-FLUSH) aborts the still-open turn.
          closeOpenMessage(undefined, true);
          lastEnd = "failed";
          endTurn();
        }
      }
    }
  }
}

export default createVercelNormalizer;
export type { AgEvent, JsonValue };

export {
  createVercelInput,
  type VercelInput,
  type VercelInputSetup,
  type VercelPause,
  type VercelReasoning,
  type VercelSettings,
  type VercelStep,
  type VercelStop,
  type VercelToolMessage,
  type VercelToolFile,
  type VercelToolOutput,
  type VercelUploadedFile,
  type VercelUserMessage,
} from "./input.js";
export type { VercelQuestion, VercelQuestionTools } from "./question.js";
export { PACKAGE } from "./version.js";
