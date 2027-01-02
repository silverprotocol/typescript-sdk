/**
 * `@silverprotocol/google-adk` — the Google Agent Development Kit normalizer.
 *
 * Translates a Google ADK `Event` (a Gemini `Content` — role + `parts[]` — plus
 * the event metadata `partial` / `turnComplete` / `errorCode` / `finishReason` /
 * `actions`, inherited from `LlmResponse`) into AgJSON events (`AgEvent[]`,
 * spec §4). The `content.parts[]` fan-out is the HIGHEST structural fan-out in
 * the family: one event maps to a BURST of lifecycle events (`seq` monotonic
 * from 0 within the call; the Router rebases to a global ordinal downstream, out
 * of scope here).
 *
 * The normalizer is STATEFUL across calls (spec §8): it tracks the per-thread
 * already-streamed parts so the ADK `partial:false` AGGREGATE event (which
 * re-sends the full accumulated content) is SUPPRESSED — the #1 ADK
 * double-render quirk (§8.3). It also synthesizes a stable `toolCallId` +
 * records the positional `providerCallIndex` when a Gemini `functionCall.id` is
 * null on the Developer API (§8.2), and preserves the Gemini `thoughtSignature`
 * on EVERY signed part (§8.8) — on the reasoning block's `opaque` for a thought
 * part, on the text event's `providerMetadata.google` for a signed NON-thought
 * (Google-Search-grounded) text part, on `tool.args.assembled.signature` for
 * a functionCall part, and for any other part in the `provider-raw` block of the
 * part's fields that have no event of their own. Echo-or-400: a dropped signature breaks turn N+1.
 *
 * ── PRIMARY-SOURCE VERIFICATION (June 2026; the ADK SDK is NOT installed —
 * `@google/adk` is an OPTIONAL peerDependency, NOT imported). The `AdkEvent` type
 * below is a faithful PROJECTION of the verified shapes, hand-defined as the
 * fixture contract until the ADK runtime is wired:
 *   - google/adk-python src/google/adk/events/event.py — the `Event` class
 *     (`author`, `invocationId`, `id`, `actions`, `branch`) extends `LlmResponse`
 *     (`content`, `partial`, `turnComplete`, `errorCode`, `finishReason`).
 *     `is_final_response()` = no functionCalls AND no functionResponses AND not
 *     `partial` AND no trailing codeExecutionResult (or skipSummarization /
 *     longRunningToolIds short-circuit) — the aggregate/final disposition (§8.3).
 *   - Gemini API `Content` (role + parts[]) and the `Part` union
 *     (`Content` REST reference + the Thought-Signatures / Function-Calling /
 *     Code-Execution docs): `{ text, thought?: boolean, thoughtSignature?: base64
 *     string }`, `{ functionCall: { name, args: OBJECT/dict, id? } }`,
 *     `{ functionResponse: { name, response: OBJECT, id? } }`,
 *     `{ inlineData: { mimeType, data: base64 } }`,
 *     `{ executableCode: { language: enum, code } }`,
 *     `{ codeExecutionResult: { outcome: "OUTCOME_OK"|"OUTCOME_FAILED"|
 *       "OUTCOME_DEADLINE_EXCEEDED", output } }`, `{ fileData }`.
 *   - `thoughtSignature` is a PER-PART base64 field; `functionCall.id` is OFTEN
 *     null on the Developer API (echoed parts must restore name+position).
 *
 * NOTE on field casing: the verified Gemini wire shape uses camelCase
 * (`functionCall`, `thoughtSignature`, `inlineData`, `mimeType`, `executableCode`,
 * `codeExecutionResult`, `turnComplete`, `finishReason`) — the genai REST/JS
 * surface, and the spelling of every event ADK-JS's runner yields. The Python
 * ADK uses the snake_case aliases (`turn_complete`, `function_call`); a host
 * that feeds events serialized from Python maps them before `push()`. A
 * recognised event's members are read in the camelCase spelling only, except
 * the arguments of ADK's credential and confirmation calls, a tool response's
 * `error_code`, and the relay's `a2a:response` entry in `custom_metadata`,
 * read in either spelling, and the credential-object checks, which omit a
 * credential in either spelling. Every other snake_case member (`invocation_id`,
 * `actions.state_delta`, `long_running_tool_ids`, `turn_complete`, …) is not
 * read. A native that is not an ADK event rides `ext.google.unparsed` whole,
 * less the metadata entries and the state entries under ADK's reserved names,
 * each in both spellings, and less credentials (reduceCarriedOrThrow). This fixture contract is the camelCase wire projection.
 *
 * NOTE on turn ids across invokes: a turn id is `turn_<invokeId>_<invocationId>`,
 * and its message id `msg_<turnId>`. ADK's `invocationId` alone is not unique
 * across the invokes a host folds together: ADK-JS mints a fresh one on every
 * `runAsync`, but ADK-Python's resumable resume reuses its invocation id, and
 * that id reaches the facet as `invocationId` once a host maps the event (SPEC
 * §8.0 "Ids across invokes": a resumed-invocation id never satisfies the rule). The per-invoke
 * stem makes the ids unique; see {@link AdkNormalizerOptions.invokeId}.
 *
 * NOTE on the Live (bidi) path: one live session is one ADK invocation, and it
 * can hold several model generations. ADK delivers a barge-in's flag
 * (`interrupted: true`) first, then the interrupted generation's own
 * `usageMetadata` and `turnComplete`, then the reply generation (a
 * gemini-3.8-live capture `live-bargein-gemini38live`, @google/adk 2.1.0). So
 * the interrupted generation closes as `turn.abort{interrupted}` on its own
 * `turnComplete` (or at flush), with its usage on its message.end, and the next
 * generation opens a new turn, `turn_<invokeId>_<invocationId>_g<n>`. That
 * relies on the wire's order, where a generation's usage and turnComplete
 * arrive before the next generation's first event. An event that arrived after
 * the interrupted generation closed, even a usage-only one, would open the next
 * turn early and carry its usage there; the capture shows no such event. ADK's
 * bare `{interrupted}` re-yield, after a message that carried both flags, adds
 * nothing and is not emitted, and neither is ADK's `finished` transcription
 * when it repeats the chunks already streamed for the turn. A tool call and
 * the model's reply share one turn: ADK yields the call generation's
 * turnComplete after the function response and before the reply (a
 * gemini-3.8-live capture `live-tool-gemini38live`), so a turnComplete with no
 * model output since the last function response does not close the turn.
 * An `{interrupted}` that follows a generation whose turn has already closed
 * as success opens the next turn (liveTurnFor), which closes
 * `turn.abort{interrupted}`. When that close is still held (with
 * `hostCompletion`, or while an ask is pending), the interruption closes that
 * same turn. Two limits remain.
 * Content of a generation that follows a completed generation with no pending
 * tool exchange lands in the closed turn and parks a reducer, unless
 * `hostCompletion` defers that close. And when text is buffered at the
 * interrupt, ADK yields only the text aggregate, without the flag
 * (utils/live_connection_utils.js), so this facet sees no interrupt and the
 * turn closes at flush as `stream-truncated`.
 */
import {
  type AgEvent,
  type AgBlock,
  type AgAuthConfig,
  type AgCitation,
  type AgFinishReason,
  type AgMeta,
  type AgPausedAsk,
  type AgSafety,
  AgUsage,
  AgProviderMeta,
  AgResourceLinkBlock,
  JsonValue,
  type Normalizer,
  StreamAssembler,
  type ToolOutcome,
  publicAskSchema,
  publicAskText,
  withoutLogins,
  publicNames,
  publicErrorText,
  publicLink,
  sameArguments,
  publicTitle,
  type ReadLimit,
  readLimit,
  toJsonValueSafe,
  withAtomicPush,
} from "@silverprotocol/core";
import { SentInPieces } from "./sent-in-pieces.js";
import {
  ADK_REQUEST_CREDENTIAL,
  snakeKey,
  pickAllowed,
  isAdkReservedStateKey,
  scrubStateMap,
  scrubAdkAuthConfig,
  scrubbedResponse,
  carryNodeValue,
  changedOutputRendering,
  withoutOauthEntries,
  reduceCarried,
  reduceCarriedOrThrow,
  scrubCredentialCallArgs,
  adkAuthConfigView,
  publicSetUp,
} from "./auth-objects.js";
import { withReadRecords } from "./carried-records.js";
import {
  ADK_CONFIRMATION_PENDING_ERROR,
  ADK_POLICY_REJECTION_PREFIX,
  ADK_REJECTION_ERRORS,
  type FailureRules,
  failureText,
  RELAY_FAILURE_STATEMENT,
  rememberReplaced,
  UNCODED_ERROR_STATEMENT,
  UNREADABLE,
  unreadNative,
  withoutCopies,
  withPublicResponses,
} from "./failure-text.js";
import { approvalWords, holdsUnshown, UNSHOWN, withNotice, withUnshownRequests } from "./not-all-shown.js";
import { isJsonObject, stringMember, withoutProtoMembers } from "./json-guards.js";
import { withoutMediaContent } from "./remember.js";
import { emitUnknownNative, holdsUnknownNative, isUnknownPart, readableEvent } from "./unknown-native.js";

// ─────────────────────────────────────────────────────────────────────────────
// AdkEvent — the HAND-DEFINED fixture contract (a faithful PROJECTION of the
// verified ADK Event + Gemini Content/Part shapes; see file header for the
// primary sources). Until the ADK runtime is wired, this is the input contract.
// ─────────────────────────────────────────────────────────────────────────────

/** A Gemini `Part` — the discriminated-by-presence union (one of the arms
 *  carries content; `thought` / `thoughtSignature` ride alongside). Fields are
 *  optional so a fixture sets exactly the arm it exercises. `args` / `response`
 *  are JSON OBJECTS/dicts (NOT JSON strings — do NOT JSON.parse). It restates the
 *  peer's native shape, so it changes when the peer's shape does.
 *
 * @beta
 */
export interface AdkPart {
  /** Visible text (or, with `thought:true`, the visible reasoning text). */
  text?: string;
  /** Marks a reasoning part (the model's thought) — routes to `reasoning.*`. */
  thought?: boolean;
  /** Per-part base64 thought signature — replay-load-bearing (§8.8). */
  thoughtSignature?: string;
  /** A tool call. `args` is an OBJECT/dict; `id` is OFTEN null on the Dev API. */
  functionCall?: { name: string; args?: { [k: string]: JsonValue }; id?: string | null };
  /** A tool result. `response` is an OBJECT (the function result, JSON object).
   *  `thoughtSignature` carries the per-response replay signature (§8.8). */
  functionResponse?: {
    name: string;
    response?: { [k: string]: JsonValue };
    id?: string | null;
    thoughtSignature?: string;
    /** genai `FunctionResponse.parts`: ordered media parts of the result
     *  (`FunctionResponsePart`: `inlineData` / `fileData`). No tool-result
     *  channel takes them as they are, so they ride verbatim
     *  (functionResponsePartsCarry). */
    parts?: JsonValue[];
  };
  /** Embedded media bytes (base64). Both members are OPTIONAL on the genai
   *  `Blob` type (`data?`/`mimeType?`, doc-"Required" only) — `driveAdkPart`
   *  typeof-guards them and carries a Blob missing either via provider-raw
   *  rather than crash on `mimeType.startsWith` or emit a `data`-less source.
   *  `displayName?` (genai 2.24.0 drops "not supported in Gemini API" from its
   *  doc): → `file.filename`, or `providerMetadata.google.displayName` on an
   *  image/audio block, which has no name slot. */
  inlineData?: { mimeType?: string; data?: string; displayName?: string };
  /** Model-generated code (the Code Execution tool). `code` is OPTIONAL on
   *  the genai `ExecutableCode` type (upstream adk #868 fixed the same
   *  assumption) — a code-less part rides provider-raw, never a `code` block
   *  with a fabricated value. */
  executableCode?: { language?: string; code?: string };
  /** Code-execution result (the Code Execution tool). */
  codeExecutionResult?: { outcome?: string; output?: string };
  /** A reference to an uploaded file (passed through opaquely). `fileUri` is
   *  OPTIONAL on the genai `FileData` type — a uri-less part rides
   *  provider-raw, never a schema-invalid `resource-link`. `displayName?`
   *  (genai 2.24.0): `resource-link` has no name slot (SPEC §2), so it rides a
   *  sibling provider-raw `{ fileData: { displayName } }`. */
  fileData?: { mimeType?: string; fileUri?: string; displayName?: string };
  /** Media resolution hint for the input media (fixture-drift ratchet finding,
   *  google-adk-ratchet task) — carried opaquely via `driveAdkPart`'s
   *  unmapped-part-fields provider-raw block; never interpreted. */
  mediaResolution?: JsonValue;
  /** Video metadata accompanying `inlineData`/`fileData` (fixture-drift
   *  ratchet finding): the genai `Part` doc states it "should only be
   *  specified while the video data is presented in inline_data or
   *  file_data" — i.e. it normally rides ALONGSIDE an already-handled kind,
   *  not standalone. Carried opaquely via the same unmapped-part-fields
   *  provider-raw block (checked unconditionally, before the primary
   *  if-chain's early return — see `driveAdkPart`). */
  videoMetadata?: JsonValue;
  /** A server-side tool call the model predicts, which the client is
   *  expected to echo back (fixture-drift ratchet finding) — distinct from
   *  the client-executed `functionCall`. Carried opaquely via provider-raw. */
  toolCall?: JsonValue;
  /** The client-supplied result of a server-side `toolCall` (fixture-drift
   *  ratchet finding). Carried opaquely via provider-raw. */
  toolResponse?: JsonValue;
  /** Free-form per-part custom metadata, e.g. a source-file name or a
   *  multiplex hint for multiple Part streams (fixture-drift ratchet
   *  finding). Carried opaquely via provider-raw. */
  partMetadata?: JsonValue;
  /** "Output only. The transcription of the audio part." (genai 2.15.0 — the
   *  first NEW `Part` field since the 14-member partKind ratchet). The
   *  `Transcription` shape is {text?, finished?, languageCode?, speakerLabel?,
   *  words?: WordInfo[]} with WordInfo {word?, startOffset?, endOffset?}
   *  (offsets are duration strings). Rides ALONGSIDE the audio `inlineData`
   *  part it transcribes (same sibling situation as `videoMetadata`) —
   *  carried opaquely via the same unconditional unmapped-part-fields
   *  provider-raw block. First-class text treatment (the event-level
   *  `outputTranscription` `_meta['agjson/transcription']` stamp precedent)
   *  would orphan `speakerLabel`/`words` — a spec-process decision, not a
   *  mechanical carry. */
  audioTranscription?: JsonValue;
  /** "How the model processes this part's media for understanding." (genai
   *  2.20.0 — the ONE new `Part` field 2.17.1 -> 2.20.0.) The `MediaProcessing`
   *  enum: MEDIA_PROCESSING_UNSPECIFIED (model-specific default) | STATIC
   *  (fixed-rate frame extraction, all frames in context) | AGENTIC
   *  (model-driven dynamic navigation). A REQUEST-side media-understanding
   *  hint that rides ALONGSIDE the `inlineData`/`fileData` part it qualifies —
   *  the identical sibling situation as `mediaResolution`/`videoMetadata`, so
   *  it joins the SAME unconditional unmapped-part-fields provider-raw carry
   *  at the top of `driveAdkPart` (never an else-fallback, which would miss it
   *  on a part whose primary kind already matched and returned). Typed
   *  JsonValue (opaque carry, never interpreted) per the sibling precedents. */
  mediaProcessing?: JsonValue;
  /** "Extra metadata associated with the part for speech synthesis, such as
   *  speaker and style. Only valid when `Part.data` is set to `text`." (genai
   *  2.24.0 — the ONE new `Part` field 2.22.0 -> 2.24.0.) The `SpeechMetadata`
   *  shape is {speaker?, style?}: `speaker` must match a `speaker` name in
   *  `MultiSpeakerVoiceConfig.speaker_voice_configs`; `style` is a free-form
   *  voice-style instruction (e.g. "excited, fast-paced"). A REQUEST-side TTS
   *  hint that rides ALONGSIDE a `text` part — and the text arm returns early,
   *  so it joins the SAME unconditional unmapped-part-fields provider-raw
   *  carry at the top of `driveAdkPart` (never an else-fallback). Typed
   *  JsonValue (opaque carry, never interpreted) per the sibling precedents. */
  speechMetadata?: JsonValue;
}

/** A Gemini `Content` — the role + the part list. ADK normalizes Gemini's
 *  "model" role; we map "model" → "assistant" downstream where needed. It restates the
 *  peer's native shape, so it changes when the peer's shape does.
 *
 * @beta
 */
export interface AdkContent {
  role?: string;
  parts?: AdkPart[];
}

/** A Google ADK `Event` — a Gemini `Content` plus the `LlmResponse` /
 *  `Event` metadata (verified shapes; see file header). It restates the
 *  peer's native shape, so it changes when the peer's shape does.
 *
 * @beta
 */
export interface AdkEvent {
  content?: AdkContent;
  /** true on an incremental/streamed event; false (or absent) on the FINAL
   *  aggregate that re-sends the full content (§8.3). */
  partial?: boolean;
  /** Signals the user-input gate may re-open — the turn boundary (§4 turn.done). */
  turnComplete?: boolean;
  /** Provider finish reason (Gemini `Candidate.finishReason`): STOP / MAX_TOKENS
   *  / SAFETY / RECITATION / … — mapped to the AgFinishReason superset. */
  finishReason?: string;
  /** Provider error code (Gemini block reason) — surfaces a non-STOP finish. */
  errorCode?: string;
  /** Free-text error message accompanying errorCode for hard errors. When BOTH
   *  errorCode AND errorMessage are set, a turn.error is emitted instead of turn.done. */
  errorMessage?: string;
  /** Event id (stable per ADK event). */
  id?: string;
  /** The whole-interaction run id (the turn key). */
  invocationId?: string;
  /** 'user' or the agent name. */
  author?: string;
  /** Side-effect / control signals. */
  actions?: {
    skipSummarization?: boolean;
    /** Transfer control to another named agent. */
    transferToAgent?: string;
    /** "The agent is escalating to a higher level agent" (ADK's declaration,
     *  events/event_actions.d.ts): the exit_loop tool sets it, and a LoopAgent
     *  stops iterating on it. */
    escalate?: boolean;
    /** Request OAuth/auth configs from the caller. ADK serializes this as a
     * dict keyed by the function-call-id (`dict[str, AuthConfig]`); the value
     * is a complex, framework-specific AuthConfig (auth-scheme union +
     * credentials) we carry opaquely. Empty -> `{}` (NOT an array, NOT
     * omitted) — iterating it as an array throws "not iterable". */
    requestedAuthConfigs?: { [callId: string]: JsonValue };
    /** Request user confirmation before executing a tool. ADK serializes this
     * as a dict keyed by the function-call-id (`dict[str, ToolConfirmation]`).
     * Empty -> `{}`. */
    requestedToolConfirmations?: {
      [callId: string]: { hint?: string; confirmed?: boolean; payload?: JsonValue };
    };
    /** State deltas to merge into the shared working copy. */
    stateDelta?: { [k: string]: JsonValue };
    /** Artifact deltas (keyed artifact patches). */
    artifactDelta?: { [k: string]: JsonValue };
    /** UI widgets to render inline. */
    renderUiWidgets?: Array<{ name?: string; code?: string }>;
    /** Workflow: "a serialized node/agent state snapshot used for resumable
     *  checkpointing" — FIRST-CLASS on the official `EventActions` since
     *  `@google/adk` 2.0.0 (event_actions.d.ts, `agentState?: Record<string,
     *  unknown>`; the workflow plane writes an OBJECT, e.g. `{ input }` from
     *  dist/esm/workflow/node_runner.js). Was hand-typed `string` here before
     *  the 2.0.0 bump — WRONG for the official shape; widened to JsonValue so
     *  the object rides losslessly through the `unmappedActions` ledger (via
     *  JsonValue.parse at the boundary) while a legacy string still passes. */
    agentState?: JsonValue;
    /** Workflow: "marks that the emitting agent/workflow has reached the end
     *  of its execution for this invocation" — FIRST-CLASS on the official
     *  `EventActions` since 2.0.0 (was already on this contract + ledger). */
    endOfAgent?: boolean;
    /** The invocation a session rewind goes back to (`rewindBeforeInvocationId?:
     *  string`, @google/adk 2.7.0). `Runner.rewindAsync` appends the event that
     *  carries it to the session and does not yield it, so only a host that
     *  replays `session.events` feeds one. Carried through the
     *  `unmappedActions` ledger; the facet rewinds nothing. */
    rewindBeforeInvocationId?: string;
  };
  /** Gemini token usage metadata (maps to AgUsage on turn.done). */
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
    toolUsePromptTokenCount?: number;
    /** Gemini Live's output counter, in place of `candidatesTokenCount`. */
    responseTokenCount?: number;
    /** Per-modality token counts (carried verbatim on the Live path only). */
    promptTokensDetails?: JsonValue;
    responseTokensDetails?: JsonValue;
    candidatesTokensDetails?: JsonValue;
  };
  /** Per-part safety ratings from the Gemini Candidate. */
  safetyRatings?: Array<{
    category?: string;
    probability?: string;
    score?: number;
    blocked?: boolean;
  }>;
  /** Prompt-level safety feedback (block reason + ratings). */
  promptFeedback?: {
    blockReason?: string;
    safetyRatings?: Array<{
      category?: string;
      probability?: string;
      score?: number;
      blocked?: boolean;
    }>;
  };
  /** Gemini grounding metadata (search result chunks, citations, search widget). */
  groundingMetadata?: {
    groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
    groundingSupports?: Array<{
      groundingChunkIndices?: number[];
      confidenceScores?: number[];
      segment?: { startIndex?: number; endIndex?: number; text?: string };
    }>;
    searchEntryPoint?: { renderedContent?: string };
  };
  /** Citation metadata (Gemini Candidate.citationMetadata). */
  citationMetadata?: {
    citations?: Array<{
      uri?: string;
      title?: string;
      startIndex?: number;
      endIndex?: number;
    }>;
  };
  /** When true, the turn was interrupted mid-stream — emit turn.abort. */
  interrupted?: boolean;
  /** Tool call ids that are long-running (hint: set longRunning:true on tool.start). */
  longRunningToolIds?: string[];
  /** ADK event branch (multi-agent routing). */
  branch?: string;
  /** ISO timestamp of the event. */
  timestamp?: string;
  /** Speech-to-text transcription of the user's audio input. */
  inputTranscription?: { text?: string; finished?: boolean };
  /** Text-to-speech transcription of the model's audio output. */
  outputTranscription?: { text?: string; finished?: boolean };
  /** Opaque per-event custom metadata bag. */
  customMetadata?: { [k: string]: JsonValue };
  /** Index of the candidate response (meaningful when the request's
   *  candidateCount > 1) — fixture-drift ratchet finding (google-adk-ratchet
   *  task): absent from this contract entirely until now. Carried via the
   *  event-level unmapped-fields provider-raw block (`driveAdkTopLevel`,
   *  alongside `citationMetadata`/`customMetadata`; SPEC §8 item 23).
   *  NOTE (official-SDK retarget, 2026-07-13): `@google/adk` 1.3.0's
   *  `LlmResponse` does NOT declare this field (it was `@iqai/adk` surface) —
   *  the carry stays as a harmless structural tolerance for older wire. */
  candidateIndex?: number;
  /** The model version that produced this response (official `@google/adk`
   *  `LlmResponse.modelVersion`, new on the 1.3.0 retarget) — carried via the
   *  event-level unmapped-fields provider-raw block, same ratchet precedent
   *  as `candidateIndex`/`branch`. */
  modelVersion?: string;
  /** The interaction ID returned by the model, if any (official `@google/adk`
   *  `LlmResponse.interactionId`, new in 1.4.0) — model-response identity,
   *  carried via the event-level unmapped-fields provider-raw block, same
   *  ratchet precedent as `modelVersion`. */
  interactionId?: string;
  /** CompactedEvent subtype projection (`@google/adk`
   *  dist/types/events/compacted_event.d.ts, `CompactedEvent extends Event` —
   *  OUTSIDE the drift gate's flattened Event/LlmResponse eventField
   *  inventory, which covers only the two base interfaces' own files): a
   *  synthesized summary of past session events. The compactors run inside
   *  `ContextCompactorRequestProcessor` and rewrite `session.events` IN PLACE
   *  before the LLM request — a CompactedEvent is never yielded on the
   *  `runner.runAsync` stream this facet's ingestion boundary normalizes, so
   *  these fields are session-REPLAY ingestion tolerance, carried via the
   *  event-level unmapped-fields provider-raw block per the `candidateIndex`
   *  off-inventory-tolerance precedent (absent from all recorded fixtures —
   *  no golden-snapshot impact). `isScratchpad` is NEW in 1.5.0 (the anchored
   *  compactor's persistent context scratchpad, adk-js PR #470, with the new
   *  `isScratchpadEvent` guard). */
  isCompacted?: boolean;
  /** Start of the compacted context range (epoch seconds — wire payload of
   *  the compaction record, not a per-event envelope stamp). */
  startTime?: number;
  /** End of the compacted context range (epoch seconds). */
  endTime?: number;
  /** The summarized content of the compacted events. */
  compactedContent?: string;
  /** Marks the compacted event as the persistent context scratchpad (1.5.0). */
  isScratchpad?: boolean;
  /** WORKFLOW-PLANE Event fields (`@google/adk` 2.0.0,
   *  dist/types/events/event.d.ts — the four new optional `Event` own-fields;
   *  the fifth addition, a non-serializable unique-symbol brand set by
   *  `createEvent`/checked by `isEvent`, is invisible to JSON and needs no
   *  projection). All four are stamped ONLY by the new workflow plane
   *  (dist/esm/workflow/node_runner.js sets `output`/`route` on node results;
   *  run_llm_agent_as_node.js stamps `nodeInfo.messageAsOutput` +
   *  `isolationScope`) and round-tripped by
   *  sessions/vertex_ai_session_service.js's event metadata — a plain
   *  `LlmAgent` `runner.runAsync` stream (this facet's ingestion boundary)
   *  never carries them, so they are workflow-plane / session-replay ingestion
   *  tolerance carried via the event-level unmapped-fields provider-raw ledger
   *  per the CompactedEvent/`isScratchpad` + `interactionId` precedents
   *  (absent from all recorded fixtures — no golden-snapshot impact).
   *
   *  "Workflow: the structured output produced by the emitting node, if any"
   *  (`output?: unknown` upstream — JsonValue at this JSON boundary). */
  output?: JsonValue;
  /** "Workflow: the route key(s) emitted by a routing node, used by the graph
   *  to select the matching outgoing edge(s)" — upstream `Route = RouteKey |
   *  RouteKey[]`, `RouteKey = string | number | boolean` (a single key fires
   *  one branch; an array fires every branch whose route matches). Carried
   *  opaquely (present-check, never truthiness — `false`/`0` are valid keys). */
  route?: JsonValue;
  /** "Workflow: provenance of the emitting node" (`NodeInfo`): `path` = the
   *  node path that produced the event (e.g. `wf.child.0`); `outputFor` = the
   *  node paths this event's output serves as the output for (emitting node
   *  first, then any ancestor that delegated via `useAsOutput`);
   *  `messageAsOutput` = whether the textual content is promoted to the node's
   *  structured output. Carried as a WHOLE object. */
  nodeInfo?: { path?: string; outputFor?: string[]; messageAsOutput?: boolean };
  /** "Workflow: scope tag used to isolate multi-agent conversations so peer
   *  scopes don't see each other's events" (e.g. `<nodePath>@<runId>`). */
  isolationScope?: string;
}

// ─── finishReason → AgFinishReason (spec §4) ──────────────────────────────────
// Maps any Gemini/ADK Candidate.finishReason to the neutral AgFinishReason
// superset. A bare turnComplete with no reason ⇒ stop.
//
// The single mapping table both exported views read. `lossy` marks the arms
// where the neutral value cannot round-trip back to the wire string — the
// default→"unknown" arm (unrecognized value) plus recognized-but-inexact
// mappings (TOO_MANY_TOOL_CALLS→"other") — so adding a new inexact case here
// is FORCED to declare its lossiness in the same literal (nothing to drift).
// `maybeCloseTurn` lands lossy wire strings as `message.metadata` before the
// close; without that carry the raw value is unrecoverable downstream
// (turn.done has no provider slot).
function resolveFinishReason(reason: string | undefined | null): {
  value: AgFinishReason;
  lossy: boolean;
} {
  switch (reason) {
    case undefined:
    case null:
    case "":
    case "STOP":
    case "FINISH_REASON_STOP":
      return { value: "stop", lossy: false };
    case "MAX_TOKENS":
      return { value: "token_limit", lossy: false };
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
    case "IMAGE_SAFETY":
      return { value: "safety_blocked", lossy: false };
    case "MALFORMED_FUNCTION_CALL":
      return { value: "malformed_tool_call", lossy: false };
    // genai ≥2.16.0 (2026-08-06, the gemini-3.7-flash SDK generation) tool-call
    // reasons. CAVEAT (unproven wire shape, check at the first 3.7 capture):
    // if the final event carries the offending functionCall part alongside the
    // finishReason, maybeCloseTurn's hasFunctionCall gate defers the close and
    // neither mapping nor carry ever fires for it.
    case "UNEXPECTED_TOOL_CALL":
      return { value: "unexpected_tool_call", lossy: false };
    // No first-class AgFinishReason home yet — "other" is the interim mapping
    // and the wire string rides the lossy carry, pending a spec-process
    // decision on first-class standing.
    case "TOO_MANY_TOOL_CALLS":
      return { value: "other", lossy: true };
    case "OTHER":
      return { value: "other", lossy: false };
    default:
      return { value: "unknown", lossy: true };
  }
}

export function mapFinishReason(reason: string | undefined | null): AgFinishReason {
  return resolveFinishReason(reason).value;
}

/** True when mapFinishReason loses the wire string (see resolveFinishReason's
 *  table — the lossy arms). Exported for the same testability reason as
 *  mapFinishReason. */
export function isLossyFinishReason(reason: string): boolean {
  return resolveFinishReason(reason).lossy;
}

// ─── stateful factory helpers ─────────────────────────────────────────────────


// ─── customMetadata entries the facet does not carry ─────────────────────────
// Two kinds of customMetadata entry are not event data, and the facet does not
// carry them, wherever customMetadata is carried (the provider-raw carry and
// the ext.google.unparsed native, where an event serialized from Python spells
// it custom_metadata):
// - ADK's RemoteA2AAgent writes bookkeeping entries into the customMetadata of
//   the events it relays: its send request, the peer's raw A2A event, their
//   task and context ids, and the text of a failed call.
// - ADK reserves the entries whose name begins with `__adk_internal_` for its
//   own components (events/internal_metadata.js, @google/adk 2.2.1): callers
//   cannot set them, and ADK removes them from the API responses, saved
//   session files and A2A messages it produces. At that version they hold a
//   tool-call integrity stamp and a restored-history marker (as in the
//   1.0 specification).
// Only top-level entries are matched. Every other entry, including one a
// remote agent wrote and a value nested below a carried entry, rides
// unchanged.
const RELAY_BOOKKEEPING_KEYS: ReadonlySet<string> = new Set(["a2a:request", "a2a:response", "a2a:task_id", "a2a:context_id", "a2a:error"]);
const ADK_INTERNAL_METADATA_PREFIX = "__adk_internal_";

/** Whether a top-level customMetadata entry is one the facet does not carry. */
function isUncarriedMetadataKey(key: string): boolean {
  return RELAY_BOOKKEEPING_KEYS.has(key) || key.startsWith(ADK_INTERNAL_METADATA_PREFIX);
}

/** A customMetadata value without the entries the facet does not carry, as a
 *  new value; the argument is not changed. A value holding none of them, or
 *  one that is not an object, is returned as it is; undefined when those
 *  entries were all it held. */
function carriedMetadata(value: JsonValue): JsonValue | undefined {
  if (!isJsonObject(value) || !Object.keys(value).some(isUncarriedMetadataKey)) return value;
  const kept = Object.entries(value).filter(([k]) => !isUncarriedMetadataKey(k));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** A native with its customMetadata, or the custom_metadata of an event
 *  serialized from Python, reduced as by carriedMetadata and dropped when
 *  nothing is left, as a new value; every other member is unchanged, and the
 *  argument is not changed. The new value's members are defined, never
 *  assigned, and one named __proto__ is not copied (SPEC §13.7). */
function nativeWithCarriedMetadata(native: JsonValue): JsonValue {
  if (!isJsonObject(native)) return native;
  let changed = false;
  const out: Array<[string, JsonValue]> = [];
  for (const [key, value] of Object.entries(native)) {
    if (key === "__proto__") continue;
    if (key !== "customMetadata" && key !== "custom_metadata") {
      out.push([key, value]);
      continue;
    }
    const kept = carriedMetadata(value);
    if (kept !== value) changed = true;
    if (kept !== undefined) out.push([key, kept]);
  }
  return changed ? Object.fromEntries(out) : native;
}

/** A native with each ADK-reserved session-state entry (isAdkReservedStateKey)
 *  removed from its `actions.stateDelta`, or the `actions.state_delta` of an
 *  event serialized from Python, as a new value; every other member is
 *  unchanged, and the argument is not changed. A native with no such entry is
 *  returned as it is. The rebuilt objects' members are defined, never assigned,
 *  and one named __proto__ is not copied (SPEC §13.7). */
function nativeWithoutReservedState(native: JsonValue): JsonValue {
  if (!isJsonObject(native)) return native;
  const actions = native["actions"];
  if (!isJsonObject(actions)) return native;
  let changed = false;
  const actionEntries: Array<[string, JsonValue]> = [];
  for (const [key, value] of Object.entries(actions)) {
    if (key === "__proto__") continue;
    if ((key === "stateDelta" || key === "state_delta") && isJsonObject(value) && Object.keys(value).some(isAdkReservedStateKey)) {
      changed = true;
      actionEntries.push([key, Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__" && !isAdkReservedStateKey(k)))]);
    } else actionEntries.push([key, value]);
  }
  if (!changed) return native;
  return Object.fromEntries(Object.entries(native).filter(([k]) => k !== "__proto__").map(([k, v]): [string, JsonValue] => [k, k === "actions" ? Object.fromEntries(actionEntries) : v]));
}

// ─── the forwarded request a remote agent repeats ─────────────────────────────
// ADK's RemoteA2AAgent forwards the conversation to the remote agent, and a
// remote agent can repeat that forwarded message as its first, submitted
// status, in the "user" role (ADK-Python's A2A executor does on a new task).
// The relay converts that status message's parts into the relayed event's
// content after the parts of any artifacts it records, and the facet maps
// such an event as if those parts, and the long-running ids taken from them,
// were absent, and marks the omission with a content-free
// ext.google.relay-echo-omitted event after the event's turn opens.
//   - @google/adk converts a recorded task's artifact parts, then its status
//     message's, one part for each A2A part (a2a/event_converter_utils.js); a
//     status update records no artifact.
//   - ADK-Python's relay records the whole task as `a2a:response` for a status
//     update too (on a2a-sdk 1.x as protobuf JSON, with no `kind` and the
//     enums `TASK_STATE_SUBMITTED` and `ROLE_USER`), converts a status update
//     from its message alone and a submitted task from its artifacts alone.
// So in each case the repeat is every content part after the first k, where
// k is the number of parts the recorded artifacts hold (0 when none).

// ─── an error message ADK reports without an error code ──────────────────────
// ADK's A2A relay can report a remote agent's failed call without a code, in a
// text the transport or the remote agent wrote, not for a client; nothing on
// the event tells every such failure apart from another producer's message
// without a code. So the facet leaves the text of all of them out and emits one
// fixed statement in its place, which says nothing that depends on it. The text
// stays in the ADK event.

// ADK-Python's relay reports the same failures with a code, A2A_CLIENT_ERROR,
// and records each message in an `a2a:error` entry too. The text is as it is
// above (it can hold the address the host reads the agent card from), so it is
// left out as well, and the code is kept. A failure the remote agent reported
// itself has another code (A2A_TASK_FAILED) and no such entry: its message rides.
const ADK_RELAY_FAILURE_CODE = "A2A_CLIENT_ERROR";

/** Whether a native event reports a failure of the relay's own call to a
 *  remote agent: it has an `a2a:error` entry, in either spelling of the
 *  metadata, or the code ADK-Python gives such a failure. */
function isRelayFailure(code: unknown, native: object): boolean {
  if (code === ADK_RELAY_FAILURE_CODE) return true;
  return ["customMetadata", "custom_metadata"].some((key) => {
    const metadata: unknown = Reflect.get(native, key);
    return typeof metadata === "object" && metadata !== null && Object.hasOwn(metadata, "a2a:error");
  });
}

/** Whether a native value is an error code: a string with at least one visible
 *  character. Nothing else is one: not a string of white space, control or
 *  invisible characters, nor a value of another type. A message beside anything
 *  else is not emitted (statementFor). */
function isErrorCode(code: unknown): code is string {
  return typeof code === "string" && /[^\s\p{C}\p{DI}]/u.test(code);
}

/** Whether a native event has an error message, of any type, and no error code. */
function hasUncodedError(code: unknown, message: unknown): boolean {
  return !isErrorCode(code) && message !== undefined && message !== null;
}

/** What goes out in place of a native event's error message: a fixed statement,
 *  or its own words without known forms of keys (failureText). Undefined when
 *  there is no message, or one that is no text. */
function statementFor(code: unknown, message: unknown, native: object): string | undefined {
  if (message === undefined || message === null) return undefined;
  if (!isErrorCode(code)) return UNCODED_ERROR_STATEMENT;
  if (isRelayFailure(code, native)) return RELAY_FAILURE_STATEMENT;
  return typeof message === "string" ? failureText(message) : undefined;
}

/** A native finish reason or error code as a string, for the members that hold
 *  one: a number or a boolean in its text form, undefined for anything else. */
function wireText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
}

/** The error code that decides about a native's message: a code in one spelling
 *  is the native's code, whatever the other holds. */
function codeOfNative(native: { readonly [k: string]: JsonValue }): JsonValue | undefined {
  return isErrorCode(native["errorCode"]) ? native["errorCode"] : native["error_code"];
}

/** A native the facet carries unparsed, with every error message in it, in either
 *  spelling and at any depth, replaced by its statement (statementFor), as a new
 *  value. The content of a function response is not read here. */
function nativeWithErrorStatement(native: JsonValue): JsonValue {
  if (Array.isArray(native)) return native.map((v) => nativeWithErrorStatement(v));
  if (!isJsonObject(native)) return native;
  const statement = statementFor(codeOfNative(native), native["errorMessage"] ?? native["error_message"], native);
  return Object.fromEntries(
    Object.entries(native).flatMap(([k, v]): Array<[string, JsonValue]> => {
      if ((k === "errorMessage" || k === "error_message") && v !== null && statement !== undefined) return [[k, statement]];
      if (k === "errorCode" || k === "error_code") {
        return [[k, typeof v === "string" ? publicErrorText(v) : v]];
      }
      return [[k, k === "functionResponse" || k === "function_response" ? v : nativeWithErrorStatement(v)]];
    }),
  );
}

/** Every error message of a native, at any depth, with what stands in for it. */
function rememberMessages(native: JsonValue, rules: FailureRules): void {
  if (Array.isArray(native)) return native.forEach((v) => rememberMessages(v, rules));
  if (!isJsonObject(native)) return;
  // What a remote agent reported itself has a task id, or stands beside content:
  // copies of it ride, less known forms of keys.
  const content = native["content"];
  const reported =
    (isJsonObject(content) && Array.isArray(content["parts"]) && content["parts"].length > 0) ||
    ["customMetadata", "custom_metadata"].some((key) => {
      const metadata = native[key];
      return isJsonObject(metadata) && Object.hasOwn(metadata, "a2a:task_id");
    });
  for (const message of [native["errorMessage"], native["error_message"]]) {
    const statement = reported && typeof message === "string" ? publicErrorText(message) : statementFor(codeOfNative(native), message, native);
    if (typeof message === "string" && statement !== undefined) rememberReplaced(rules.known, message, statement);
  }
}

// ADK and an app repeat a failure's text: a relay in ADK-Python's task mode as the
// `error` of the node's output and of the response its caller gets, a callback in
// the shared state. The failure comes first or in the same event. So the texts that
// were replaced are kept for the invoke, and an exact copy of one is replaced too.

/** A native without the words of a failed tool (withPublicResponses) and without
 *  exact copies of the texts replaced so far, its own included. Its own error
 *  message stays, for the readers that compare it. */
function nativeWithPublicFailures(native: JsonValue, rules: FailureRules): JsonValue {
  if (!isJsonObject(native)) return native;
  const mapped = isAdkEvent(native);
  rememberMessages(native, rules);
  // The copies first: in a response, one of a withheld message has a statement of its own.
  const copied = (value: JsonValue, inResult = false): JsonValue => withoutCopies(value, rules.known, inResult);
  const holders: ReadonlySet<string> = new Set(["output", "customMetadata", "custom_metadata", "nodeInfo", "node_info", "usageMetadata"]); // of the last, the counts by kind go out
  const states: ReadonlySet<string> = new Set(["stateDelta", "state_delta", "agentState", "agent_state", "setModelResponse", "set_model_response", "compaction"]);
  const members = (holder: { readonly [k: string]: JsonValue }, f: (k: string, v: JsonValue) => JsonValue): JsonValue => {
    const entries = Object.entries(holder);
    const out = entries.map(([k, v]): [string, JsonValue] => [k, f(k, v)]);
    return out.some(([, v], i) => v !== entries[i]?.[1]) ? Object.fromEntries(out) : holder;
  };
  const content = (value: JsonValue): JsonValue => withPublicResponses(withResponses(value, (response) => copied(response, true)), rules);
  // The responses first, so that the event's own copies of their texts are known.
  const answered = members(native, (k, v) => (mapped && k !== "content" && k !== "actions" ? v : content(v)));
  if (!isJsonObject(answered) || rules.known.size === 0) return answered;
  // ADK can write a node's output as a text as well: that text follows the output.
  const output = answered["output"];
  const after = output === undefined ? undefined : copied(output);
  const rendered = typeof output === "object" && after !== output ? new Map([[JSON.stringify(output), JSON.stringify(after)]]) : undefined;
  return members(answered, (k, v) => {
    if (holders.has(k)) return copied(v);
    if (k === "actions" && isJsonObject(v)) return members(v, (m, state) => (states.has(m) ? copied(state) : state));
    if (k === "content" && isJsonObject(v) && rendered !== undefined && Array.isArray(v["parts"]))
      return { ...v, parts: v["parts"].map((part) => (isJsonObject(part) && typeof part["text"] === "string" ? { ...part, text: rendered.get(part["text"]) ?? part["text"] } : part)) };
    return v;
  });
}

/** A value with f applied to the `response` of every function response in it. */
function withResponses(value: JsonValue, f: (response: JsonValue) => JsonValue): JsonValue {
  const each = (v: JsonValue, k: string | undefined): JsonValue => {
    if (typeof v !== "object" || v === null || k === "args") return v;
    if ((k === "functionResponse" || k === "function_response") && isJsonObject(v))
      return v["response"] === undefined ? v : { ...v, response: f(v["response"]) };
    return withResponses(v, f);
  };
  if (Array.isArray(value)) {
    const out = value.map((v) => each(v, undefined));
    return out.some((v, i) => v !== value[i]) ? out : value;
  }
  if (!isJsonObject(value)) return value;
  const entries = Object.entries(value);
  const out = entries.map(([k, v]): [string, JsonValue] => [k, each(v, k)]);
  return out.some(([, v], i) => v !== entries[i]?.[1]) ? Object.fromEntries(out) : value;
}

/** The number of leading content parts a relayed event keeps (the parts of
 *  the artifacts its `a2a:response` records, 0 when none), when that entry
 *  (in `customMetadata` or `custom_metadata`) records a submitted status whose
 *  message is in the user role: `kind` "status-update" or "task", state
 *  "submitted" and role "user", or, as a relay on a2a-sdk 1.x records it, no
 *  `kind`, "TASK_STATE_SUBMITTED" and "ROLE_USER". undefined for any other
 *  event. */
function relayEchoKeep(native: JsonValue): number | undefined {
  if (!isJsonObject(native)) return undefined;
  for (const key of ["customMetadata", "custom_metadata"]) {
    const bag: unknown = native[key];
    const response: unknown = isJsonObject(bag) ? bag["a2a:response"] : undefined;
    if (!isJsonObject(response)) continue;
    const kind: unknown = response["kind"];
    const status: unknown = response["status"];
    const message: unknown = isJsonObject(status) ? status["message"] : undefined;
    if (!isJsonObject(status) || !isJsonObject(message)) continue;
    const a2a03 = (kind === "status-update" || kind === "task") && status["state"] === "submitted" && message["role"] === "user";
    const a2a1 = kind === undefined && status["state"] === "TASK_STATE_SUBMITTED" && message["role"] === "ROLE_USER";
    if (!a2a03 && !a2a1) continue;
    return artifactPartCount(response);
  }
  return undefined;
}

/** The number of parts the artifacts of a recorded A2A task hold. */
function artifactPartCount(task: { readonly [k: string]: JsonValue }): number {
  const artifacts: unknown = task["artifacts"];
  if (!Array.isArray(artifacts)) return 0;
  let count = 0;
  for (const artifact of artifacts) if (isJsonObject(artifact) && Array.isArray(artifact["parts"])) count += artifact["parts"].length;
  return count;
}

/** A native with only its first `keep` content parts, and without the
 *  long-running tool ids of the calls among the parts it removed (the facet
 *  reads `longRunningToolIds` only), as a new value (the argument is not
 *  changed), and how many parts it removed. Every other member is unchanged. */
function withoutRelayEcho(native: { readonly [k: string]: JsonValue }, keep: number): { native: JsonValue; omitted: number } {
  const content: unknown = native["content"];
  if (!isJsonObject(content)) return { native, omitted: 0 };
  const parts: unknown = content["parts"];
  if (!Array.isArray(parts) || parts.length <= keep) return { native, omitted: 0 };
  const removed = parts.slice(keep);
  const ids = new Set<string>();
  for (const part of removed) {
    const call: unknown = isJsonObject(part) ? part["functionCall"] : undefined;
    if (isJsonObject(call) && typeof call["id"] === "string") ids.add(call["id"]);
  }
  const out: { [k: string]: JsonValue } = { ...native, content: { ...content, parts: parts.slice(0, keep) } };
  const list: unknown = native["longRunningToolIds"];
  if (Array.isArray(list) && ids.size > 0) out["longRunningToolIds"] = list.filter((id) => !(typeof id === "string" && ids.has(id)));
  return { native: out, omitted: removed.length };
}

/** Outer-discriminant guard. ADK events carry an object `content` and/or an `invocationId`. */
function isAdkEvent(v: unknown): v is AdkEvent {
  if (!isJsonObject(v)) return false;
  return isJsonObject(v["content"]) || typeof v["invocationId"] === "string";
}

/**
 * ADK usageMetadata → neutral AgUsage (cumulative:false). Extracted from the
 * legacy turn.done arm.
 *
 * Spec §4 `outputTokens` inclusion (draft.3; §8.0 item 24): `outputTokens`
 * counts every generated token INCLUDING reasoning. Gemini reports thoughts as a
 * SIBLING of `candidatesTokenCount` (exclusive — `totalTokenCount = prompt +
 * candidates + toolUsePrompt + thoughts`, verified on every live cassette), so
 * the fold `candidates + thoughts` is the one sanctioned arithmetic on usage.
 * GUARD (LiteLLM precedent): if the provider's own total already balances on
 * candidates alone while thoughts are present, `candidatesTokenCount` is
 * inclusive on that endpoint — carry it as-is, never add twice. A thoughts-free
 * usageMetadata normalizes byte-identically to draft.2. `reasoningTokens` stays
 * the breakdown (`thoughtsTokenCount` verbatim); `totalTokens` is copied, never
 * computed, with ONE exception, the Gemini Live API (draft.5): Live reports its
 * output as `responseTokenCount`, and its `totalTokenCount` may leave thoughts
 * out (609 + 25 = 634 with 256 thoughts beside them), so thoughts always fold
 * into outputTokens there. Where Live reports a total, `totalTokens` is
 * derived as input + output + toolUseInput over the turn's summed counters,
 * and Google's own summed total rides `totalTokensRaw` only where it differs;
 * with no reported total, neither is emitted. This facet recognises the Live
 * API by the field: `responseTokenCount` appears only on @google/genai's Live
 * UsageMetadata. From @google/adk 2.7.0 a Live report spells that counter
 * `candidatesTokenCount`; `live` says the counts are Live's all the same (see
 * liveReportsOnly in the normalizer). A normalizer reading the raw Vertex Live wire decides by the
 * API, not by the field name. Known upstream gap: @google/adk's Interactions-API route synthesizes
 * usageMetadata WITHOUT thoughts (candidates = total_output_tokens, total =
 * in + out), so on that route outputTokens is exclusive and reasoningTokens
 * absent — nothing the facet can recover (see README).
 * The guard is applied to the per-turn SUM (accumulateUsage): sound as long as
 * every summed event carried `totalTokenCount` (Gemini always does); a turn
 * mixing total-bearing and total-less events could balance by accident.
 */
function mapUsage(um: AdkEvent["usageMetadata"], live = false): AgUsage | undefined {
  if (um === undefined) return undefined;
  const candidates = um.candidatesTokenCount;
  const thoughts = um.thoughtsTokenCount;
  // Gemini Live reports its output as `responseTokenCount`, and its total is
  // prompt + response, EXCLUDING thoughts (the capture
  // live-bargein-gemini38live: 609 + 25 = 634, with 256 thoughts beside them).
  // So on Live the total cannot show whether thoughts are included, and they
  // always fold in: outputTokens = response + thoughts (SPEC §4 inclusion).
  const response = live ? (candidates ?? um.responseTokenCount) : candidates === undefined ? um.responseTokenCount : undefined;
  const generated = candidates ?? response;
  const alreadyInclusive =
    response === undefined &&
    candidates !== undefined &&
    thoughts !== undefined &&
    thoughts > 0 &&
    um.totalTokenCount !== undefined &&
    um.promptTokenCount !== undefined &&
    um.promptTokenCount + (candidates ?? 0) + (um.toolUsePromptTokenCount ?? 0) === um.totalTokenCount;
  const outputTokens =
    generated === undefined && thoughts === undefined
      ? undefined
      : alreadyInclusive
        ? candidates
        : (generated ?? 0) + (thoughts ?? 0);
  // On the Live path the total is derived, and Google's figure is kept beside
  // it only where it differs; elsewhere the provider's total is copied.
  const totalTokens =
    response !== undefined && um.totalTokenCount !== undefined
      ? (um.promptTokenCount ?? 0) + (outputTokens ?? 0) + (um.toolUsePromptTokenCount ?? 0)
      : um.totalTokenCount;
  const totalTokensRaw =
    response !== undefined && um.totalTokenCount !== undefined && um.totalTokenCount !== totalTokens
      ? um.totalTokenCount
      : undefined;
  return {
    ...(um.promptTokenCount !== undefined ? { inputTokens: um.promptTokenCount } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(totalTokensRaw !== undefined ? { totalTokensRaw } : {}),
    ...(um.cachedContentTokenCount !== undefined
      ? { cacheReadTokens: um.cachedContentTokenCount }
      : {}),
    ...(um.thoughtsTokenCount !== undefined ? { reasoningTokens: um.thoughtsTokenCount } : {}),
    ...(um.toolUsePromptTokenCount !== undefined
      ? { toolUseInputTokens: um.toolUsePromptTokenCount }
      : {}),
    cumulative: false as const,
  };
}

/** The usageMetadata fields mapUsage consumes — the summable per-LLM-call
 *  token counters a turn's accumulator adds up (see maybeCloseTurn). */
const USAGE_SUM_FIELDS = [
  "promptTokenCount",
  "candidatesTokenCount",
  "totalTokenCount",
  "cachedContentTokenCount",
  "thoughtsTokenCount",
  "toolUsePromptTokenCount",
  "responseTokenCount",
] as const;

/** A source's latest usage report, as countReport compares it with the next. */
interface CallReport {
  readonly turnId: string;
  /** Its place among the turn's reports. */
  readonly slot: number;
  /** The event's content: none, text alone, or anything else. */
  readonly kind: "none" | "text" | "other";
  readonly prompt: number | undefined;
  readonly output: number;
  /** Nothing of the call had a finishReason yet. */
  readonly unfinished: boolean;
  /** An event ADK can have split off a call: `partial: false`, not relayed. */
  readonly split: boolean;
  /** A last chunk with no content, as when a model spends its budget on thinking or is blocked: in SSE, ADK
   *  yields it as an event without `partial`, and the event that closes the call then has the same finish
   *  reason, error and report (utils/streaming_utils.js): this, as a key. */
  readonly emptyEnd: string | undefined;
  /** It came while streamed text still waited for its finished event. */
  readonly holdsText: boolean;
  /** Whether the source streamed a chunk after it. */
  chunksSince: boolean;
}

/** How a model call ended, by its event: the finish reason, the error and the token count. */
function endKey(event: AdkEvent): string {
  return JSON.stringify([event.finishReason ?? null, event.errorCode ?? null, event.errorMessage ?? null, event.usageMetadata ?? null]);
}

/** Whether a report continues the model call of its source's previous one. */
function continuesCall(previous: CallReport, next: Omit<CallReport, "slot">): boolean {
  if (!next.split || previous.turnId !== next.turnId) return false;
  if (!previous.prompt || previous.prompt !== next.prompt || next.output < previous.output) return false;
  if (next.kind === "text" && previous.holdsText && !previous.chunksSince) return true;
  if (!previous.split) return false;
  if (next.kind === "none" && previous.kind === "other" && !previous.chunksSince) return true;
  return previous.unfinished && !(previous.kind === "text" && next.kind === "text");
}

/** The code and message a turn.error takes from an event with both, or
 *  undefined (see maybeCloseTurn). */
function errorCloseOf(event: AdkEvent): { code?: string; message: string } | undefined {
  if (event.errorCode === undefined || event.errorMessage === undefined) return undefined;
  return { ...(isErrorCode(event.errorCode) ? { code: publicErrorText(event.errorCode) } : {}), message: statementFor(event.errorCode, event.errorMessage, event) ?? event.errorMessage };
}

/** Whether an event holds an error, with its code and message, and nothing else
 *  the facet maps. */
function isErrorAlone(event: AdkEvent): boolean {
  const { errorCode, errorMessage, partial: _partial, turnComplete: _complete, finishReason: _finish, ...rest } = event;
  const state = event.actions?.stateDelta;
  return errorCode !== undefined && errorMessage !== undefined && onlyStateChange(rest) && (state === undefined || Object.keys(state).length === 0);
}

/** Whether an event after a finished turn brings content of its own: a part
 *  other than an empty text, a transcription, an error, a prompt block, a node's
 *  output or a request to the user. An event with only actions, metadata or
 *  usage brings none. */
function bringsContent(event: AdkEvent): boolean {
  if ((event.content?.parts ?? []).some((part) => !isEmptyPart(part))) return true;
  if ([event.inputTranscription, event.outputTranscription].some((t) => typeof t?.text === "string" && t.text !== "")) return true;
  const asks = [event.actions?.requestedAuthConfigs, event.actions?.requestedToolConfirmations];
  if (asks.some((entries) => isJsonObject(entries) && Object.keys(entries).length > 0)) return true;
  return [event.errorCode, event.errorMessage, event.promptFeedback, event.output].some((member) => member !== undefined && member !== null);
}

/** An event without the thoughts that its source has streamed already: ADK repeats them in the event that closes the call. A
 *  signature that no streamed piece had stays, without the words. */
function withoutThoughts(event: AdkEvent, signatures: readonly string[]): AdkEvent {
  const parts = (event.content?.parts ?? []).flatMap((part) => {
    if (part.thought !== true || typeof part.text !== "string") return [part];
    return typeof part.thoughtSignature === "string" && part.thoughtSignature !== "" && !signatures.includes(part.thoughtSignature) ? [{ ...part, text: "" }] : [];
  });
  return { ...event, content: { ...event.content, parts } };
}

/** Whether a part holds nothing to show: no member but an empty text or a
 *  signature. */
function isEmptyPart(part: AdkPart): boolean {
  return Object.entries(part).every(([key, value]) => value === undefined || value === null || (key === "text" && value === "") || key === "thoughtSignature" || key === "thought");
}

/** An event without its content and transcriptions: what follows a finished
 *  turn without opening the next one holds none, or ADK's repeat of it. */
function withoutContent(event: AdkEvent): AdkEvent {
  const { content: _content, inputTranscription: _input, outputTranscription: _output, ...rest } = event;
  return rest;
}

/** Whether an event is an image, a file or code that arrived while its call was
 *  streaming text. From 2.4.0 on ADK can yield such a part at once and repeat
 *  the call's whole text later, so the text's window stays open. */
function isMediaInStream(event: AdkEvent): boolean {
  const parts = event.content?.parts ?? [];
  const media = (part: AdkPart): boolean =>
    typeof part.text !== "string" && part.functionCall === undefined && part.functionResponse === undefined && [part.inlineData, part.fileData, part.executableCode, part.codeExecutionResult].some((arm) => isJsonObject(arm));
  return event.partial === false && !isRelayedEvent(event) && parts.some(media) && parts.every((part) => media(part) || isEmptyPart(part));
}

/** Whether an event is one ADK's A2A relay forwards: it has a relay entry in its
 *  customMetadata. */
function isRelayedEvent(event: AdkEvent): boolean {
  const metadata: unknown = event.customMetadata;
  return isJsonObject(metadata) && Object.keys(metadata).some((key) => RELAY_BOOKKEEPING_KEYS.has(key));
}

/** Fold one event's usageMetadata into a turn's running accumulator
 *  (field-wise sum; absent fields stay absent so mapUsage's presence checks
 *  keep working). Returns the accumulator (creating it on first use). */
function accumulateUsage(
  acc: NonNullable<AdkEvent["usageMetadata"]> | undefined,
  um: AdkEvent["usageMetadata"],
): NonNullable<AdkEvent["usageMetadata"]> | undefined {
  if (um === undefined) return acc;
  const next = acc ?? {};
  for (const field of USAGE_SUM_FIELDS) {
    const v = um[field];
    if (v !== undefined) next[field] = (next[field] ?? 0) + v;
  }
  return next;
}

/** ADK blocked safetyRatings → neutral AgSafety[]. Extracted from the legacy turn.done arm. */
function mapBlockedSafety(ratings: AdkEvent["safetyRatings"]): AgSafety[] | undefined {
  if (ratings === undefined) return undefined;
  const out = ratings
    .filter(
      (r): r is typeof r & { category: string } => r.blocked === true && r.category !== undefined
    )
    .map((r) => ({
      category: r.category,
      probability: r.probability,
      score: r.score,
      blocked: r.blocked,
    }));
  return out.length > 0 ? out : undefined;
}

// ─── promptFeedback.blockReason → prompt.blocked reason (spec §4) ────────────
// Maps Gemini blockReason to the AgJSON prompt.blocked reason enum.
function mapBlockReason(reason: string): "safety" | "blocklist" | "prohibited" | "other" {
  switch (reason) {
    case "SAFETY":
      return "safety";
    case "BLOCKLIST":
      return "blocklist";
    case "PROHIBITED_CONTENT":
      return "prohibited";
    default:
      return "other";
  }
}

/** The type of a file, read like a text. */
function typeOf(file: unknown): string | undefined {
  const type = stringMember(file, "mimeType");
  return type !== undefined ? publicErrorText(type) : undefined;
}

// ─── inlineData.mimeType → AgBlock type (spec §2) ─────────────────────────────
// Route a Gemini Blob by its MIME type to the matching AgBlock media arm. base64
// is the only source kind Gemini inlineData carries (Blob = {mimeType, data}).
function inlineDataBlock(d: { mimeType: string; data: string; displayName?: string }): AgBlock {
  const source = { type: "base64", mediaType: d.mimeType, data: d.data } as const;
  // genai 2.24.0 Blob.displayName: the file arm's own `filename` (SPEC §2) is
  // its home; image/audio have no name slot, so it rides providerMetadata.
  // Absent ⇒ byte-identical.
  const named =
    d.displayName !== undefined
      ? { providerMetadata: AgProviderMeta.parse({ google: { displayName: d.displayName } }) }
      : {};
  if (d.mimeType.startsWith("image/")) return { type: "image", source, ...named };
  if (d.mimeType.startsWith("audio/")) return { type: "audio", source, ...named };
  // Everything else (video/*, application/*, text/*, …) rides the file arm
  // (spec §2: video = mediaType video/*). It is still a typed media block.
  return { type: "file", source, ...(d.displayName !== undefined ? { filename: d.displayName } : {}) };
}


// A media/code arm missing a member its AgBlock arm REQUIRES rides verbatim in
// one provider-raw block keyed by its wire Part field name — the same
// `{ <field>: <value> }` shape as `driveAdkPart`'s unmapped-part-fields ledger.
// A JSON-null arm (a snake_case serializer that keeps None) rides the same way
// for every object arm, the tool arms included (null guard): it is carried,
// never dereferenced.
function carryUnmappableArm(
  a: StreamAssembler,
  messageId: string,
  field:
    | "inlineData"
    | "executableCode"
    | "codeExecutionResult"
    | "fileData"
    | "functionCall"
    | "functionResponse",
  arm: unknown,
  limit: ReadLimit,
): void {
  a.contentBlock(messageId, {
    type: "provider-raw",
    vendor: "google",
    raw: withReadRecords(reduceCarried(JsonValue.parse({ [field]: arm })), limit),
  });
}

/** A part of which the facet can map nothing, as it came, in one provider-raw
 *  block (SPEC.md §8.0, graceful degradation), less what no carry of the facet
 *  sends: credentials, as in every other carry (reduceCarried), and the entries
 *  under ADK's reserved names and of the relay's bookkeeping, at any depth. */
function carryUnknownPart(a: StreamAssembler, messageId: string, part: JsonValue, limit: ReadLimit): void {
  const kept = (v: JsonValue): JsonValue => {
    if (Array.isArray(v)) return v.map(kept);
    if (!isJsonObject(v)) return v;
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !isAdkReservedStateKey(k) && !isUncarriedMetadataKey(k))
        .map(([k, x]): [string, JsonValue] => [k, kept(x)]),
    );
  };
  a.contentBlock(messageId, { type: "provider-raw", vendor: "google", raw: unreadNative(reduceCarried(kept(part)), limit) });
}

// genai `FunctionResponse.parts` (the result's media) has no slot on a
// `tool.done`. On the resolved arm it rides one provider-raw block, keyed by
// the wire Part field name like `carryUnmappableArm`, with the response's own
// `name` and `id` (when the native has one) so a reader can tell which call it
// qualifies (each only when the native has it). `undefined` when the response
// has no `parts`, so such a response maps exactly as before. A reserved-credential answer never takes this carry:
// its allowlist is the id, the name and the scrubbed response
// (scrubAdkAuthConfig).
function functionResponsePartsCarry(fr: NonNullable<AdkPart["functionResponse"]>): JsonValue | undefined {
  if (fr.name === ADK_REQUEST_CREDENTIAL || fr.parts === undefined) return undefined;
  return {
    functionResponse: {
      ...(fr.id !== undefined ? { id: JsonValue.parse(fr.id) } : {}),
      ...(fr.name !== undefined ? { name: JsonValue.parse(fr.name) } : {}),
      parts: JsonValue.parse(fr.parts),
    },
  };
}

/** One record by its declared members (see RECORDS). */
const readAs = (name: string, value: JsonValue, limit: ReadLimit): JsonValue => {
  const read = withReadRecords({ [name]: value }, limit);
  return isJsonObject(read) ? (read[name] ?? {}) : {};
};
/** A result that is carried and not mapped, because it is a second one or matches no call. reduceCarried reduces the answer to a sign-in. */
const carriedResult = (response: JsonValue, limit: ReadLimit): JsonValue => readAs("functionResponse", response, limit);

// ─── executableCode.language → AgBlock.code.language (spec §2) ────────────────
// Gemini ExecutableCode.language is a closed enum (LANGUAGE_UNSPECIFIED|PYTHON);
// AgJSON code.language is a free string. Map defensively (spec §2 round-trip note).
function codeLanguage(lang: string | undefined): string {
  if (lang === undefined || lang === "LANGUAGE_UNSPECIFIED" || lang === "") return "python";
  return lang.toLowerCase();
}

// ─── codeExecutionResult.outcome → code-result.outcome (spec §2) ──────────────
function codeOutcome(outcome: string | undefined): "ok" | "failed" | "deadline_exceeded" {
  switch (outcome) {
    case "OUTCOME_OK":
      return "ok";
    case "OUTCOME_DEADLINE_EXCEEDED":
      return "deadline_exceeded";
    default:
      // OUTCOME_FAILED / OUTCOME_UNSPECIFIED / unknown → failed.
      return "failed";
  }
}

// ─── ADK pause family: the event with which ADK ENDS a pause (R&D item 6) ────
// The pause close's first step (SPEC §8.0 item 26). Observed on the
// real @google/adk 2.1.0 engine (offline, stub model), each pause's LAST event:
//   - requireConfirmation: the confirmation-request event, which carries
//     actions.requestedToolConfirmations (plus a user-role adk_request_confirmation
//     call);
//   - credential: the tool's functionResponse carrying actions.requestedAuthConfigs,
//     AFTER the adk_request_credential call (closing on that call would put the
//     response after the terminal and park);
//   - requestInputTool: the content-less skipSummarization event after the call;
//   - a Workflow root pause: the root's own content-less input record, which
//     carries longRunningToolIds. The root is identified by adk-js path grammar
//     (a dotless nodeInfo.path); that detail is facet-local, not spec.
// The caller closes `paused` on one of these only while an ask is pending.
const ADK_REQUEST_INPUT = "adk_request_input";
const ADK_REQUEST_CONFIRMATION = "adk_request_confirmation";

/** Per-normalizer pause-family bookkeeping (item 26): reserved-call ids already
 *  asked, and per turn the ORIGINAL tool-call ids those asks cover (so items
 *  12/18 yield no second ask for them). */
/** `unshown`: the ids of the approval requests in the native being read whose call has arguments that no event holds. */
type ReservedAskState = { asked: Set<string>; originalsByTurn: Map<string, Set<string>>; unshown: ReadonlySet<string>; readonly cards: Map<string, JsonValue> };

/** A member of `v` by camelCase or snake_case name. */
function memberOf(v: JsonValue | undefined, name: string): JsonValue | undefined {
  if (!isJsonObject(v)) return undefined;
  if (Object.hasOwn(v, name)) return v[name];
  const snake = snakeKey(name);
  return Object.hasOwn(v, snake) ? v[snake] : undefined;
}

/** ADK's sentence for a tool that says nothing itself (tools/tool_confirmation.js). It tells a programmer how to answer. */
const isAdkHint = (hint: string): boolean => /^Please approve or reject the tool call [^\n]{0,300}\(\) by responding with a FunctionResponse with an expected ToolConfirmation payload\.$/.test(hint);

/** The approval requests in a native, by their id, whose call has arguments that no event will hold. Read before push() leaves
 *  them out. */
function unshownRequests(native: JsonValue, marked: JsonValue | undefined): ReadonlySet<string> {
  const parts = memberOf(memberOf(native, "content"), "parts");
  if (!Array.isArray(parts)) return new Set();
  const numbers = Array.isArray(marked) ? marked.filter((id) => typeof id === "string") : [];
  return new Set([...numbers, ...parts.flatMap((part) => {
    const call = memberOf(part, "functionCall");
    if (stringMember(call, "name") !== ADK_REQUEST_CONFIRMATION) return [];
    const args = memberOf(memberOf(memberOf(call, "args"), "originalFunctionCall"), "args");
    return args !== undefined && holdsUnshown(args) ? [stringMember(call, "id") ?? ""] : [];
  })]);
}

/** The input of ADK's own request, for a yes, a sign-in or an answer, as it stands in the question. */
function asInTheQuestion(input: JsonValue): JsonValue {
  if (!isJsonObject(input)) return input;
  const read = (name: string, value: JsonValue): JsonValue => {
    if (name === "message" && typeof value === "string") return publicAskText(value);
    if (name === "authConfig" || name === "auth_config") return publicSetUp(value);
    if (name === "payload") return withoutLogins(value);
    if (name === "response_schema") return publicAskSchema(withoutLogins(value));
    if ((name !== "toolConfirmation" && name !== "tool_confirmation") || !isJsonObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "hint" && typeof v === "string" ? approvalWords(v) : k === "payload" ? withoutLogins(v) : v]));
  };
  return Object.fromEntries(Object.entries(input).map(([name, value]) => [name, read(name, value)]));
}

/** Whether ADK asks about other arguments than the call's card shows. Something changed them on their way to this package. */
function isOtherThanCard(args: JsonValue, cards: ReadonlyMap<string, JsonValue>): boolean {
  const original = memberOf(args, "originalFunctionCall");
  const card = cards.get(stringMember(original, "id") ?? "");
  return card !== undefined && !sameArguments(memberOf(original, "args") ?? {}, card);
}

/** The ask a reserved adk_request_* call yields (SPEC §8.0 item 26). */
function reservedCallAsk(
  name: string,
  callId: string,
  args: { readonly [k: string]: JsonValue },
  isUnshown: boolean
): { ask: AgPausedAsk; originalId?: string } {
  if (name === ADK_REQUEST_INPUT) {
    const schema = publicAskSchema(withoutLogins(args["response_schema"] ?? null));
    const message = stringMember(args, "message");
    const payload = args["payload"];
    return {
      ask: {
        askId: callId,
        kind: isJsonObject(schema) ? "form" : "text",
        toolCallId: callId,
        resumeBinding: "id",
        ...(message !== undefined ? { message: publicAskText(message) } : {}),
        ...(isJsonObject(schema) ? { schema } : {}),
        ...(payload !== undefined ? { metadata: { payload: withoutLogins(payload) } } : {}),
      },
    };
  }
  if (name === ADK_REQUEST_CREDENTIAL) {
    const originalId =
      stringMember(args, "functionCallId") ?? stringMember(args, "function_call_id");
    const authConfig = publicSetUp(memberOf(args, "authConfig") ?? null);
    const message = stringMember(args, "message");
    const view = adkAuthConfigView(authConfig);
    return {
      ask: {
        askId: `auth_${callId}`,
        kind: "auth",
        toolCallId: callId,
        resumeBinding: "id",
        ...(message !== undefined ? { message: publicAskText(message) } : {}),
        ...(view !== undefined ? { authConfig: view } : {}),
        metadata: {
          authConfig: scrubAdkAuthConfig(authConfig),
          ...(originalId !== undefined ? { originalFunctionCallId: originalId } : {}),
        },
      },
      ...(originalId !== undefined ? { originalId } : {}),
    };
  }
  // adk_request_confirmation: args {originalFunctionCall {id, name, args}, toolConfirmation {hint, confirmed, payload}}.
  const originalId = stringMember(memberOf(args, "originalFunctionCall"), "id");
  const confirmation = memberOf(args, "toolConfirmation");
  const hint = stringMember(confirmation, "hint");
  const confirmed = memberOf(confirmation, "confirmed");
  const payload = memberOf(confirmation, "payload");
  const metadata: { [k: string]: JsonValue } = {};
  if (typeof confirmed === "boolean") metadata["confirmed"] = confirmed;
  if (payload !== undefined) metadata["payload"] = withoutLogins(payload);
  if (originalId !== undefined) metadata["originalFunctionCallId"] = originalId;
  const own = hint !== undefined && !isAdkHint(hint) ? approvalWords(hint) : undefined;
  const said = isUnshown ? withNotice(own) : own;
  return {
    ask: {
      askId: `approval_${callId}`,
      kind: "approval",
      toolCallId: callId,
      resumeBinding: "id",
      ...(said !== undefined ? { message: said } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    },
    ...(originalId !== undefined ? { originalId } : {}),
  };
}

function isNonEmptyRecord(v: unknown): boolean {
  return isJsonObject(v) && Object.keys(v).length > 0;
}

function isAdkPauseEnd(event: AdkEvent): boolean {
  const actions = event.actions;
  if (isNonEmptyRecord(actions?.requestedToolConfirmations)) return true;
  if (isNonEmptyRecord(actions?.requestedAuthConfigs)) return true;
  const contentless = (event.content?.parts ?? []).length === 0;
  if (contentless && actions?.skipSummarization === true) return true;
  const path = event.nodeInfo?.path;
  return (
    contentless &&
    typeof path === "string" &&
    path.length > 0 &&
    !path.includes(".") &&
    (event.longRunningToolIds?.length ?? 0) > 0
  );
}

/** Whether an event carries any content of a generation: a part, or an input
 *  or output transcription. */
function hasLiveContent(ev: AdkEvent): boolean {
  return (ev.content?.parts?.length ?? 0) > 0 || ev.inputTranscription !== undefined || ev.outputTranscription !== undefined;
}

// Members of an ADK event that the facet maps to nothing, with the values
// ADK gives them by default; a member's other value, or any other member,
// maps to something. The `actions` members are listed below.
const NO_EMIT_EVENT_MEMBERS: ReadonlySet<string> = new Set(["invocationId", "author", "id", "timestamp"]);
/** The saved files with their versions. Anything else than a plain version is a value the facet can't read, and so is the name it has. */
function fileVersions(delta: JsonValue, limit: ReadLimit): JsonValue {
  if (!isJsonObject(delta)) return unreadNative(delta, limit);
  const nameOf = publicNames(delta);
  return Object.fromEntries(Object.entries(delta).map(([file, version]) => (typeof version === "number" ? [file, version] : [nameOf(file), unreadNative(version, limit)])));
}

const NO_EMIT_ACTION_MEMBERS: ReadonlySet<string> = new Set(["artifactDelta", "requestedAuthConfigs", "requestedToolConfirmations"]);

function isEmptyObject(v: unknown): boolean {
  return isJsonObject(v) && Object.keys(v).length === 0;
}

/** Whether all an event maps to is the state.delta of its stateDelta (or
 *  nothing): every member is one the facet maps to nothing, holding ADK's
 *  default value, but for `actions.stateDelta`. */
function onlyStateChange(ev: AdkEvent): boolean {
  for (const [key, value] of Object.entries(ev)) {
    if (value === undefined || NO_EMIT_EVENT_MEMBERS.has(key)) continue;
    if (key === "longRunningToolIds" && Array.isArray(value) && value.length === 0) continue;
    if (key !== "actions" || !isJsonObject(value)) return false;
    for (const [action, member] of Object.entries(value)) {
      if (member === undefined || action === "stateDelta") continue;
      if (action === "escalate" && member === false) continue;
      if (!NO_EMIT_ACTION_MEMBERS.has(action) || !isEmptyObject(member)) return false;
    }
  }
  return true;
}

/** Whether an event is about the connection of a Live session and nothing else. */
const OF_CONNECTION: ReadonlySet<string> = new Set(["liveSessionResumptionUpdate", "goAway", "liveSessionId"]);
function isOfConnection(event: AdkEvent): boolean {
  if (![...OF_CONNECTION].some((name) => Object.hasOwn(event, name))) return false;
  const rest = Object.fromEntries(Object.entries(event).filter(([name]) => !OF_CONNECTION.has(name) && name !== "modelVersion"));
  return onlyStateChange(rest) && Object.keys(event.actions?.stateDelta ?? {}).length === 0;
}

/** Whether an event is a usage report and nothing else, as ADK's Live aggregator
 *  yields it from `@google/adk` 2.7.0 on (utils/live_connection_utils.js):
 *  generateContent's counter names, a model version, no `partial` and no finish
 *  reason. A generateContent response can have this shape too (an after-model
 *  callback that returns no content), so the shape alone does not say Live. */
function isBareUsageReport(event: AdkEvent): boolean {
  const { usageMetadata: um, modelVersion, branch: _branch, ...rest } = event;
  if (!isJsonObject(um) || typeof modelVersion !== "string" || um.candidatesTokenCount === undefined || um.responseTokenCount !== undefined) return false;
  return onlyStateChange(rest) && !stateRecordOnly(rest);
}

/** Whether an event is one only a Live session (`runLive`) yields: a usage
 *  report under Live's own counter name, a transcription, an interruption, a
 *  session update, or a generation's bare `turnComplete`. */
function isLiveEvidence(event: AdkEvent): boolean {
  if (event.usageMetadata?.responseTokenCount !== undefined || event.interrupted === true) return true;
  if (event.inputTranscription !== undefined || event.outputTranscription !== undefined) return true;
  if (Object.hasOwn(event, "liveSessionResumptionUpdate") || Object.hasOwn(event, "goAway")) return true;
  const { turnComplete, modelVersion, branch: _branch, interrupted: _interrupted, groundingMetadata: _grounding, ...rest } = event;
  return turnComplete === true && typeof modelVersion === "string" && onlyStateChange(rest);
}

/** Whether a text event has the shape of the repeat ADK's Live aggregator yields
 *  of a message's streamed text: `partial: false`, and neither a finish reason
 *  nor a usage report, which the close of a streamed generateContent call has. */
function isLiveRepeatShape(event: AdkEvent): boolean {
  return event.partial === false && event.finishReason === undefined && event.usageMetadata === undefined && event.turnComplete !== true;
}

/** Whether an event is a state record and nothing else: a non-empty
 *  `actions.stateDelta`, with every other member one the facet maps to
 *  nothing (`branch` aside, which says where the record came from). ADK yields
 *  one at an agent's end (an after-agent callback's state change), which ends
 *  the call before it, and, from `@google/adk` 2.4.0, from inside a model
 *  call: the planning response processor records a planner's state writes as
 *  an event of their own, yielded before the call's next chunk or its repeat
 *  (`dist/esm/agents/processors/nl_planning_processor.js` :77-84). The two
 *  look alike, so the record holds the window and its source's next event
 *  decides (see `heldByStateRecord`). */
function stateRecordOnly(ev: AdkEvent): boolean {
  const delta: unknown = ev.actions?.stateDelta;
  if (!isJsonObject(delta) || Object.keys(delta).length === 0) return false;
  const { branch: _branch, ...rest } = ev;
  return onlyStateChange(rest);
}

/** Whether an event is a record ADK's Live aggregator yields between a message's
 *  streamed text and its repeat: a usage report, a transcription, the
 *  grounding metadata of a message with no parts, or an event about the
 *  connection, at which ADK keeps the text it has. One that also ends the
 *  generation, or reports an error, is not. */
function isLiveRecord(event: AdkEvent, parts: readonly AdkPart[]): boolean {
  if (parts.length > 0 || event.turnComplete === true || event.errorCode !== undefined || event.errorMessage !== undefined) return false;
  if (event.inputTranscription !== undefined || event.outputTranscription !== undefined) return true;
  if (event.partial !== undefined || event.finishReason !== undefined) return false;
  if (event.groundingMetadata !== undefined || isOfConnection(event)) return true;
  return (event.interrupted !== true && event.usageMetadata?.responseTokenCount !== undefined) || isBareUsageReport(event);
}

/** The relay record (`a2a:response`) of an event ADK's RemoteA2AAgent relayed. */
function relayRecordOf(event: AdkEvent): { readonly [k: string]: JsonValue } | undefined {
  const metadata: unknown = event.customMetadata;
  if (!isJsonObject(metadata)) return undefined;
  const response: unknown = metadata["a2a:response"];
  return isJsonObject(response) ? response : undefined;
}

/** The relayed task id of an event ADK's RemoteA2AAgent relayed
 *  (`a2a:task_id`), null without one. */
function relayTaskId(event: AdkEvent): string | null {
  const metadata: unknown = event.customMetadata;
  if (!isJsonObject(metadata)) return null;
  const task: unknown = metadata["a2a:task_id"];
  return typeof task === "string" ? task : null;
}

/** The artifact id of a relayed artifact event, from its relay record. */
function relayArtifactId(event: AdkEvent): string | undefined {
  const artifact = relayRecordOf(event)?.["artifact"];
  return isJsonObject(artifact) && typeof artifact["artifactId"] === "string" ? artifact["artifactId"] : undefined;
}

/** Whether a relayed record marks its event `adk_partial`, which ADK's
 *  aggregation of relayed artifacts skips (a2a_remote_agent_run_processor
 *  aggregatePartial reads an artifact update's artifact metadata, and any
 *  other record's own metadata). */
function isMarkedAdkPartial(record: { readonly [k: string]: JsonValue }): boolean {
  const artifact = record["artifact"];
  const metadata = record["kind"] === "artifact-update" ? (isJsonObject(artifact) ? artifact["metadata"] : undefined) : record["metadata"];
  if (!isJsonObject(metadata)) return false;
  const marked = metadata["adk_partial"];
  return marked !== undefined && marked !== null && marked !== false && marked !== 0 && marked !== "";
}

/** ADK's own aggregate of a relayed artifact (buildNonPartialAggregation):
 *  the artifact's record, partial:false and an explicit turnComplete:false,
 *  which no peer artifact event carries. */
function isAdkRelayAggregate(event: AdkEvent): boolean {
  return relayRecordOf(event)?.["kind"] === "artifact-update" && event.partial === false && event.turnComplete === false;
}

/** An event's source: its author, branch and node path. A missing or
 *  non-string value is its own key, never equal to an empty string. */
function eventSource(event: AdkEvent): string {
  const author: unknown = event.author;
  const branch: unknown = event.branch;
  const path: unknown = event.nodeInfo?.path;
  return JSON.stringify([
    typeof author === "string" ? author : null,
    typeof branch === "string" ? branch : null,
    typeof path === "string" ? path : null,
  ]);
}

/** Whether an event carries model output: a part of `model`-role content, or
 *  output-transcription text. ADK's function response is `user`-role. */
function hasModelOutput(ev: AdkEvent): boolean {
  if (ev.content?.role === "model" && (ev.content.parts?.length ?? 0) > 0) return true;
  const transcribed = ev.outputTranscription?.text;
  return typeof transcribed === "string" && transcribed.length > 0;
}

/** The event's own turn key: its invocationId, else its id. `undefined` when it
 *  has neither; the turn is then named from the per-invoke stem alone. The key
 *  is never a turn id by itself: ADK-Python's resumable resume reuses
 *  `invocation_id`, so every turn id carries the per-invoke stem too. */
function turnKey(ev: AdkEvent): string | undefined {
  if (ev.invocationId && ev.invocationId.length > 0) return ev.invocationId;
  return ev.id !== undefined && ev.id !== null && ev.id.length > 0 ? ev.id : undefined;
}

// ─── tool-call positional index (spec §8.2) ───────────────────────────────────
// Gemini parallel functionCall parts arrive in positional order; when a part's
// `functionCall.id` is null/absent we synthesize a stable toolCallId AND record
// the positional index on tool.start/tool-call `providerCallIndex` so re-input can
// restore name+position correlation when echoing functionResponse parts.

// ─── functionResponse.response → tool.done outcome (SPEC §8.0 item 25, draft.4) ─
// Ruled 2026-09-23 ("Flip on error, approvals kept"). ADK
// answers a failed tool call with a response carrying Gemini's documented
// `error` key: an unresolvable tool name (functions.js:264), a thrown tool
// including a thrown MCP call (functions.js:282), several built-in tools.
// Rules, in order:
//   1. MCP CallToolResult `isError: true` → "error" + isError.
//   2. The call id is named in the SAME event's actions.requestedToolConfirmations
//      or actions.requestedAuthConfigs → "ok": ADK's pause placeholder
//      (function_tool.js:139-141, same event per functions.js:422-431); the
//      pause rides hitl.ask (§8.0 items 12 and 18).
//   3. A declined approval → "denied", no errorText, no isError: an `error`
//      equal to a rejection literal or starting with the policy-engine prefix,
//      or an error_code/errorCode of CONFIRMATION_REJECTED.
//   4. An `error` present and not null/false/0/"" → "error" + isError, with
//      errorText when it is a string and errorCode from a string
//      error_code/errorCode.
//   5. Otherwise "ok" (incl. `{status:"error", …}`, out of scope per item 25).
// `content` always carries the response verbatim (functionResponseToToolDoneFields).
// Literals pinned at @google/adk 2.1.0: function_tool.js:144,
// security_plugin.js:75 and :113, run_skill_inline_script_tool.js:160-163.
const ADK_REJECTION_ERROR_CODE = "CONFIRMATION_REJECTED";

type ToolResultClassification = {
  outcome: ToolOutcome;
  isError?: true;
  errorText?: string;
  errorCode?: string;
};

function isAdkPausePlaceholder(toolCallId: string, actions: AdkEvent["actions"]): boolean {
  const confirmations = actions?.requestedToolConfirmations;
  const auths = actions?.requestedAuthConfigs;
  return (
    (isJsonObject(confirmations) && Object.hasOwn(confirmations, toolCallId)) ||
    (isJsonObject(auths) && Object.hasOwn(auths, toolCallId))
  );
}

function classifyFunctionResponse(
  response: { readonly [k: string]: JsonValue } | undefined,
  toolCallId: string,
  actions: AdkEvent["actions"],
): ToolResultClassification {
  if (response === undefined) return { outcome: "ok" };
  if (response["isError"] === true) return { outcome: "error", isError: true };
  if (isAdkPausePlaceholder(toolCallId, actions)) return { outcome: "ok" };
  const error = response["error"];
  const code = stringMember(response, "error_code") ?? stringMember(response, "errorCode");
  if (
    code === ADK_REJECTION_ERROR_CODE ||
    (typeof error === "string" &&
      (ADK_REJECTION_ERRORS.has(error) || error.startsWith(ADK_POLICY_REJECTION_PREFIX)))
  ) {
    return { outcome: "denied" };
  }
  // ADK's confirmation-pending text is the pause placeholder on whichever event
  // it arrives: when a gated call is answered beside another one, ADK's event
  // does not name it, and the confirmation request follows on a later event.
  if (error === ADK_CONFIRMATION_PENDING_ERROR) return { outcome: "ok" };
  if (error !== undefined && error !== null && error !== false && error !== 0 && error !== "") {
    return {
      outcome: "error",
      isError: true,
      ...(typeof error === "string" ? { errorText: error } : {}),
      ...(code !== undefined ? { errorCode: publicErrorText(code) } : {}),
    };
  }
  return { outcome: "ok" };
}

// ─── functionResponse.response → tool.done channels (spec §2/§2.1, MCP shape) ──
// The Gemini functionResponse.response is a JSON OBJECT (the function result).
// Preserve its shape: an MCP-style { content: AgBlock[] } passes through as the
// model-facing content blocks; otherwise the whole object rides a single `data`
// block (typed, addressable by the function name) so nothing is dropped.
//
// MCP-Apps siblings (workspace#2, first adk MCP-Apps capture 2026-07-25):
// on the MCP-shape branch, `structuredContent` and `_meta` ride ALONGSIDE the
// content array (the app-spec shape — `_meta.ui.resourceUri` is the MCP-Apps
// surface anchor). Reading only `content` silently dropped both — caught by
// the census on corpus/app-spec-gemini36. They now land on the tool.done's
// first-class §2.1 channels, converging with the openai facet's
// extractStructuredContent precedent (corpus/app-spec-structured-result). The
// non-MCP branch never had this gap: the whole object (siblings included)
// already rides the data block.
interface FunctionResponseToolDoneFields {
  content: AgBlock[];
  structuredContent?: JsonValue;
  _meta?: AgMeta;
}
/** Sorted-key JSON: "does parsing change this value" compares members, not
 *  the order a schema writes them in. */
function canonicalJson(v: JsonValue): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (!isJsonObject(v)) return JSON.stringify(v);
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k] ?? null)}`)
    .join(",")}}`;
}

/** An Interactions-route close (`partial: false` and `turnComplete: true`
 *  with an `interactionId`), and what the facet maps of it: the event in sorted-key JSON without `id` and
 *  `timestamp`, the two members it maps to nothing that ADK sets afresh on
 *  every event it yields (NO_EMIT_EVENT_MEMBERS). `undefined` for any other
 *  event. See `lastInteractionsEvent`. */
function interactionsClose(native: JsonValue): { interactionId: string; mapped: string } | undefined {
  // ADK also yields `partial: false` mid-response, with `turnComplete: false`:
  // each media delta and each finished function call (@google/adk 2.2.1
  // through 2.4.0, dist/esm/models/interactions_utils.js :490-498 and
  // :521-526). Those are not closes, and two equal ones in a row are two parts.
  if (!isJsonObject(native) || native["partial"] !== false || native["turnComplete"] !== true) return undefined;
  const interactionId = native["interactionId"];
  if (typeof interactionId !== "string" || interactionId.length === 0) return undefined;
  const { id: _id, timestamp: _timestamp, ...mapped } = native;
  return { interactionId, mapped: canonicalJson(mapped) };
}

/** The schema surface fitMember reads: core's member schema. `validate` is
 *  zod's (4.6.0 and later), feature-detected so a schema without it is parsed
 *  as before. */
interface MemberSchema<T> {
  readonly validate?: (v: unknown) => boolean;
  safeParse(v: unknown): { success: true; data: T } | { success: false };
}

/** A native member that fits the resource-link block: core's own schema for
 *  that member accepts it AND leaves it unchanged, so the block carries it
 *  verbatim. `undefined` when it does not fit (it then rides the residual).
 *  `validate` decides first and stops at the first failing element, and only a
 *  member that passes is parsed: a parse alone records one issue per failing
 *  element, so its memory grows with their number. */
function fitMember<T>(schema: MemberSchema<T>, v: JsonValue | undefined): T | undefined {
  if (v === undefined) return undefined;
  if (typeof schema.validate === "function" && !schema.validate(v)) return undefined;
  const r = schema.safeParse(v);
  if (!r.success || r.data === undefined) return undefined;
  const back = JsonValue.safeParse(r.data);
  return back.success && canonicalJson(back.data) === canonicalJson(v) ? r.data : undefined;
}

const RESOURCE_LINK_MEMBERS: ReadonlySet<string> = new Set(["name", "title", "description", "mimeType", "size", "annotations", "_meta"]);

/**
 * SPEC §8.0 item 31 (draft.5): an MCP `resource_link` content part of a tool
 * result becomes ONE `resource-link` block carrying its native `uri`, `name`,
 * `title`, `description`, `mimeType`, `size`, `annotations` and `_meta`
 * verbatim where present, after item 28's reductions (applied as for a
 * provider-raw carry; a `uri` is neither a credential object nor a
 * credential-request response, so it passes unchanged, signed query included).
 * The members the block cannot hold (a member it does not define, such as
 * `icons`, or a defined one whose native value core's schema rejects or would
 * alter) ride exactly one provider-raw block right after it, carrying only
 * those members; with none, no such block is emitted.
 *
 * Item 31 binds MCP-schema-valid `resource_link` parts. A part without a string
 * `uri` fails MCP's own schema (uri is required): it is an unmappable part, so
 * §8.0's graceful degradation applies, and it stays one reduced provider-raw
 * (`undefined` here), never dropped and never forced into a uri-less block.
 */
function resourceLinkBlocks(part: { readonly [k: string]: JsonValue }): AgBlock[] | undefined {
  const reduced = reduceCarried(part);
  if (!isJsonObject(reduced) || typeof reduced["uri"] !== "string") return undefined;
  const S = AgResourceLinkBlock.shape;
  const name = fitMember(S.name, reduced["name"]);
  const title = fitMember(S.title, reduced["title"]);
  const description = fitMember(S.description, reduced["description"]);
  const mimeType = fitMember(S.mimeType, reduced["mimeType"]);
  const size = fitMember(S.size, reduced["size"]);
  const annotations = fitMember(S.annotations, reduced["annotations"]);
  const meta = fitMember(S._meta, reduced["_meta"]);
  const fitted: { readonly [k: string]: boolean } = {
    name: name !== undefined,
    title: title !== undefined,
    description: description !== undefined,
    mimeType: mimeType !== undefined,
    size: size !== undefined,
    annotations: annotations !== undefined,
    _meta: meta !== undefined,
  };
  const block: AgBlock = {
    type: "resource-link",
    uri: reduced["uri"],
    ...(name !== undefined ? { name } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(annotations !== undefined ? { annotations } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
  const residual = Object.fromEntries(
    Object.entries(reduced).filter(([k]) => k !== "type" && k !== "uri" && !(RESOURCE_LINK_MEMBERS.has(k) && fitted[k] === true)),
  );
  return Object.keys(residual).length > 0 ? [block, { type: "provider-raw", vendor: "google", raw: residual }] : [block];
}

function functionResponseToToolDoneFields(
  name: string | undefined,
  response: { [k: string]: JsonValue } | undefined,
): FunctionResponseToolDoneFields {
  if (response === undefined) return { content: [] };
  // MCP resource shape: a `content` array of MCP content blocks (text/image/…).
  const content = response["content"];
  if (Array.isArray(content)) {
    const out: AgBlock[] = [];
    for (const part of content) {
      if (part !== null && typeof part === "object" && !Array.isArray(part)) {
        const t = part["type"];
        if (t === "text" && typeof part["text"] === "string") {
          out.push({ type: "text", text: part["text"] });
          continue;
        }
        if (t === "resource_link") {
          const link = resourceLinkBlocks(part);
          if (link !== undefined) {
            out.push(...link);
            continue;
          }
        }
      }
      // Preserve any other non-text MCP content part losslessly as a provider-raw
      // block (image, audio and embedded resource parts; a resource_link that
      // is not MCP-schema-valid, see resourceLinkBlocks).
      out.push({ type: "provider-raw", vendor: "google", raw: reduceCarried(part) });
    }
    const meta = response["_meta"];
    return {
      content: out,
      ...(response["structuredContent"] !== undefined
        ? { structuredContent: response["structuredContent"] }
        : {}),
      ...(meta !== null && typeof meta === "object" && !Array.isArray(meta)
        ? { _meta: meta as AgMeta }
        : {}),
    };
  }
  // Non-MCP plain object result → a typed `data` block keyed by the tool name,
  // which the block needs; a response without one leaves it empty.
  return { content: [{ type: "data", name: name ?? "", data: response }] };
}

/** Google's own pointer to a page that its search found: a token that Google made and nothing else, so no login and nobody's key. By
 *  chance it can look as if it held one. */
const SEARCH_POINTER = /^https:\/\/vertexaisearch\.cloud\.google\.com\/grounding-api-redirect\/[\w-]+(?:=|%3D)*$/;
const linkOf = (address: string): string => (SEARCH_POINTER.test(address) ? address : publicLink(address));
/** A title as a client may get it. One that only repeats the address beside it reads as that does. */
const titleOf = (title: string, address: string | undefined): string => (title === address ? linkOf(title) : publicTitle(title));

/** Google's citations, each address and title as a client may get it. */
function withCitedLinks(metadata: JsonValue): JsonValue {
  if (!isJsonObject(metadata) || !Array.isArray(metadata["citations"])) return metadata;
  const citations = metadata["citations"].map((one) => {
    if (!isJsonObject(one)) return one;
    const { uri, title } = one;
    return { ...one, ...(typeof uri === "string" ? { uri: linkOf(uri) } : {}), ...(typeof title === "string" ? { title: titleOf(title, typeof uri === "string" ? uri : undefined) } : {}) };
  });
  return { ...metadata, citations };
}

// ─── groundingMetadata.groundingSupports → ONE citations[] (audit M22) ────────
// Each `groundingSupports` entry is a distinct SEGMENT of the SAME grounded text
// output (its own offsets + sourceIds, self-contained), so collecting them into
// one array — attached to the ONE streamed text block's `text.end` — is correct:
// no per-segment supplement block, no duplicate-fold.
function mapGroundingCitations(
  gm: AdkEvent["groundingMetadata"]
): AgCitation[] | undefined {
  if (gm?.groundingSupports === undefined || gm.groundingSupports.length === 0) return undefined;
  return gm.groundingSupports.map((support): AgCitation => ({
    kind: "offset",
    unit: "byte",
    startIndex: support.segment?.startIndex ?? 0,
    endIndex: support.segment?.endIndex ?? 0,
    bounds: "[start,end)",
    sourceIds: support.groundingChunkIndices?.map((i) => `grounding_${i}`) ?? [],
    confidenceScores: support.confidenceScores ?? [],
    citedText: support.segment?.text ?? "",
    indexFrame: "response",
  }));
}

// ─── null-id call mint state (audit M47; window/correlation redesign — review
// findings b/c on M47) ──────────────────────────────────────────────────────
// Gemini `functionCall.id` is often null on the Developer API (§8.2). Identity
// MUST NOT derive from a per-event positional index (INV-BLOCK): two DIFFERENT
// null-id calls that each land at parts[0] of DIFFERENT events would otherwise
// collide on the same synthesized id — the M47 repro (sequential toolA/toolB,
// both at parts[0]; toolB silently dropped, both results mis-keyed to toolA).
//
// Fix: mint a per-INVOKE ordinal id (`${turnId}:call:${ordinal}` — the ordinal
// counter lives in this closure, once per Normalizer instance/invoke).
//
// ── review finding (b): window-scoped multiset dedup, not "unresolved" ─────
// The ADK `partial:false` AGGREGATE re-send (§8 item 3) repeats the exact same
// functionCall content (name+args) the partial event(s) already streamed —
// that repeat must dedup to the SAME minted id, not mint a fresh one. The
// PRIOR fix keyed this dedup on "still unresolved" (a call stayed collapsible
// until its functionResponse landed) — but that collapses a GENUINELY
// REPEATED invocation (the same name+args called a SECOND time before the
// first resolves): the second call's tool.start silently vanished, and its
// later functionResponse then had no pending id left to consume, so it minted
// a FRESH one — a dangling tool.done with no matching tool.start.
//
// The correct dedup scope is the WINDOW, not "resolved-ness": the
// aggregate-resend window spans this turn's first `partial:true` event to its
// NEXT `partial:false` event that carries that SAME content, which CLOSES it
// — the facet's existing partial/aggregate boundary (§8 item 3; see
// `isAggregate`/`streamedText` in `drive()`). `openWindowCounts` is a per-turn
// MULTISET of (name,argsJson) -> how many times that content was emitted so
// far in the CURRENTLY open window. Every `partial:true` occurrence
// mints+emits and increments the count. The closing `partial:false` event
// SUPPRESSES up to that many occurrences of the same content (the resend) and
// mints+emits any EXCESS occurrences fresh — the aggregate is authoritative
// for the window's full call list, so two truly-parallel identical calls emit
// twice.
//
// Round-3 review finding (regression on this same finding b): the window's
// lifecycle is scoped PER CONTENT KEY, not per turn. `mintNullIdCallId`
// clears ONLY the contentKey entry it just fully consumed — it never touches
// other content keys' entries, and nothing clears the whole turn's map on an
// unrelated non-partial event (a different tool's call, a text aggregate).
// The prior "clear the whole per-turn map after any non-partial event"
// approach wiped a still-in-flight window whenever an unrelated non-partial
// event landed first, causing that window's TRUE aggregate resend to see no
// suppress-budget and re-mint+re-emit a duplicate tool.start. Per-contentKey
// clearing means a repeat invocation with identical content in a LATER window
// is still never collapsed — once ITS contentKey entry is cleared (by ITS OWN
// closing event), a further occurrence mints+emits exactly like a first
// occurrence. A call outside any window (no `partial:true` precursor at all)
// is never counted either way, so flat standalone repeats always emit too.
//
// ── review finding (c): functionResponse correlation ───────────────────────
// A functionResponse carries the tool NAME, never a position that reliably
// maps back to its call (SPEC.md:914's `providerCallIndex` is a *re-input*
// echo concern, not a receive-side correlator). Three cases, by shape:
//  (i) ONE event with MULTIPLE functionResponses: Gemini's parallel-call
//      convention is that a batch of results mirrors its calls' array
//      position — the same rationale `providerCallIndex` records at mint
//      time (§8 item 2). Resolved by a dedicated event-scoped pre-pass in
//      `drive()` that calls `consumeMintedCallId` once per response, IN
//      EVENT ORDER — exactly the positional pairing that convention implies.
//  (ii) a single, standalone functionResponse in its own event: still FIFO
//      per (turnId,name) via `consumeMintedCallId`. Two same-name calls whose
//      responses resolve OUT OF ORDER across separate events are genuinely
//      INDISTINGUISHABLE on this wire — no field ties a response to a
//      specific call beyond the name — so FIFO-by-mint-order is the
//      documented best-available approximation, not a claimed fix.
//  (iii) an ORPHAN response (no pending mint under that name at all) must NOT
//      fabricate a dangling tool.done — the whole functionResponse rides
//      losslessly via `ext.google.unparsed` instead (mirrors the openai
//      `late-*` ext precedents), handled at the `driveAdkPart` call site.
interface ToolCallMintState {
  nextOrdinal: number;
  /** turnId -> (contentKey -> emitted-count) for the CURRENTLY open resend
   *  window. No entry (or an empty map) for a turnId means no window is open
   *  for it right now. */
  openWindowCounts: Map<string, Map<string, number>>;
  /** (turnId,name) -> FIFO queue of minted ids awaiting their functionResponse. */
  pendingIdsByName: Map<string, string[]>;
}

function toolCallContentKey(
  turnId: string,
  name: string,
  args: { [k: string]: JsonValue } | undefined
): string {
  return `${turnId} ${name} ${JSON.stringify(args ?? {})}`;
}

/** Mint the next per-invoke-ordinal call id — never derived from event position. */
function mintFreshCallId(mint: ToolCallMintState, turnId: string): string {
  const toolCallId = `${turnId}:call:${mint.nextOrdinal}`;
  mint.nextOrdinal += 1;
  return toolCallId;
}

/** Mint (or, within the still-open resend window's already-emitted budget for
 *  this exact content, SUPPRESS) the toolCallId for a null-id functionCall
 *  part. `resend:true` means the caller MUST NOT re-emit tool.start/args for
 *  this occurrence (§8 item 3 suppression; review finding-b window-scoped
 *  multiset dedup — see the file-header doc above for the full rationale). */
function mintNullIdCallId(
  mint: ToolCallMintState,
  turnId: string,
  name: string,
  args: { [k: string]: JsonValue } | undefined,
  isPartial: boolean
): { toolCallId: string; resend: boolean } {
  const contentKey = toolCallContentKey(turnId, name, args);
  if (!isPartial) {
    const windowCounts = mint.openWindowCounts.get(turnId);
    const emitted = windowCounts?.get(contentKey) ?? 0;
    if (emitted > 0) {
      // Round-3 review finding: the window's lifecycle is scoped to THIS
      // content key alone, never the whole turn. Once this occurrence's
      // suppress-budget is fully consumed, delete just this contentKey's
      // entry — an unrelated non-partial event for a DIFFERENT content key
      // (or no null-id calls at all) must never touch it. `drive()` no
      // longer blanket-clears `openWindowCounts` on turn-scope; entries for
      // windows whose aggregate never arrives simply die with the invoke's
      // closure (bounded, per-invoke).
      if (emitted === 1) windowCounts?.delete(contentKey);
      else windowCounts?.set(contentKey, emitted - 1);
      return { toolCallId: "", resend: true };
    }
    // No open window entry for this content, or this content's window budget
    // is already exhausted: either a standalone call (no partial precursor)
    // or an EXCESS occurrence in the aggregate (a genuinely-parallel
    // identical call) — mint+emit fresh.
  }
  const toolCallId = mintFreshCallId(mint, turnId);
  if (isPartial) {
    const windowCounts = mint.openWindowCounts.get(turnId) ?? new Map<string, number>();
    windowCounts.set(contentKey, (windowCounts.get(contentKey) ?? 0) + 1);
    mint.openWindowCounts.set(turnId, windowCounts);
  }
  const nameKey = `${turnId} ${name}`;
  const queue = mint.pendingIdsByName.get(nameKey) ?? [];
  queue.push(toolCallId);
  mint.pendingIdsByName.set(nameKey, queue);
  return { toolCallId, resend: false };
}

/** Correlate a null-id functionResponse to its call: pop the FIFO-oldest
 *  unconsumed minted id for this (turnId,name). Called once per response, IN
 *  EVENT ORDER, by `drive()`'s pre-pass — for a multi-response event this IS
 *  the positional pairing Gemini's parallel-call convention describes
 *  (finding c-i); for a lone cross-event response it's the best-available
 *  FIFO approximation, since out-of-order same-name responses carry no field
 *  that disambiguates them further (finding c-ii). `undefined` means no call
 *  is pending under that name — an ORPHAN response (finding c-iii); the
 *  caller must NOT mint a fresh id for it. */
function consumeMintedCallId(
  mint: ToolCallMintState,
  turnId: string,
  name: string
): string | undefined {
  const nameKey = `${turnId} ${name}`;
  const queue = mint.pendingIdsByName.get(nameKey);
  if (queue === undefined || queue.length === 0) return undefined;
  return queue.shift();
}

// ─── stateful factory: driveAdkPart ──────────────────────────────────────────
// ─── block ids: a per-INVOKE ordinal per kind (SPEC.md INV-BLOCK) ────────────
// Streaming block ids MUST be unique within a fold, and identity MUST never
// derive solely from a per-event positional index. ADK/Gemini parts carry no
// block id, so the facet mints `${kind}:${n}`, where n counts that kind's
// blocks across the WHOLE normalizer (one invoke, §8.0 obligation 3). The id
// carries no turnId, so the counter must not reset per turn. A per-turn count
// re-opened text:0 in a second turn of the same invoke (a workflow-node turn
// then a plain turn), and the draft.4 reducer parks on that (INV-BLOCK is
// invoke-scoped, reset at the seq-0 restart). The old
// `${kind}:${partIndex}` repeated across events: two thought events in one
// invoke both opened reasoning:0 (thinking-gemini37/38, R&D item 14
// prerequisite). A one-turn invoke's ids are unchanged, and every committed
// adk golden is a one-turn invoke.
type BlockIdMint = Map<"text" | "reasoning", number>;

function mintBlockId(m: BlockIdMint, kind: "text" | "reasoning"): string {
  const n = m.get(kind) ?? 0;
  m.set(kind, n + 1);
  return `${kind}:${n}`;
}

/** Whether a part carries a member one of driveAdkPart's non-text arms maps:
 *  a call, a result, inline or file data, or code or its result. */
function carriesPayload(part: AdkPart): boolean {
  return (
    part.functionCall !== undefined ||
    part.functionResponse !== undefined ||
    part.inlineData !== undefined ||
    part.fileData !== undefined ||
    part.executableCode !== undefined ||
    part.codeExecutionResult !== undefined
  );
}

/** The remote task's state, and the parts of an event (by native index) that
 *  relay its progress. */
interface RelayedProgress {
  readonly state: "submitted" | "working";
  readonly parts: ReadonlySet<number>;
}

/** The text parts ADK's A2A relay marked as thought and the remote agent did
 *  not. From @google/adk 2.7.0 RemoteA2AAgent marks every part of a
 *  "submitted" or "working" status so. The event's `a2a:response` entry holds
 *  the status as the remote agent sent it: its state, and per part the
 *  `adk_thought` metadata of the agent's own thoughts, which ADK reads by
 *  truthiness. ADK converts a task's artifact parts first, then its status
 *  message's, but can skip a part, and adds one for a file link it blocks. So a
 *  part is matched only when both hold the same number of parts and the part
 *  sent at its position has the same text; any other part identifies none.
 *  Neither does the spelling a relay on a2a-sdk 1.x records (no `kind`), which
 *  ADK-JS does not write. The remote agent decides the record's size, so the
 *  parts are walked once and never copied. */
function relayedProgress(event: AdkEvent): RelayedProgress | undefined {
  const content = event.content?.parts;
  const bag: unknown = event.customMetadata;
  const response: unknown = isJsonObject(bag) ? bag["a2a:response"] : undefined;
  if (!Array.isArray(content) || !isJsonObject(response)) return undefined;
  const kind: unknown = response["kind"];
  const status: unknown = response["status"];
  if ((kind !== "status-update" && kind !== "task") || !isJsonObject(status)) return undefined;
  const state: unknown = status["state"];
  if (state !== "submitted" && state !== "working") return undefined;
  const artifacts: unknown = response["artifacts"];
  const marked = new Set<number>();
  let index = 0;
  const walk = (holder: unknown): boolean => {
    const parts: unknown = isJsonObject(holder) ? holder["parts"] : undefined;
    if (!Array.isArray(parts)) return true;
    if (index + parts.length > content.length) return false;
    for (const part of parts) {
      const text = content[index]?.text;
      if (isJsonObject(part) && typeof text === "string" && part["text"] === text) {
        const metadata: unknown = part["metadata"];
        if (!isJsonObject(metadata) || !metadata["adk_thought"]) marked.add(index);
      }
      index++;
    }
    return true;
  };
  if (Array.isArray(artifacts)) for (const artifact of artifacts) if (!walk(artifact)) return undefined;
  if (!walk(status["message"]) || index !== content.length) return undefined;
  return { state, parts: marked };
}

function driveAdkPart(
  a: StreamAssembler,
  part: AdkPart,
  index: number,
  event: AdkEvent,
  messageId: string,
  turnId: string,
  isPartial: boolean,
  limit: ReadLimit,
  _assembledToolCalls: Set<string>,
  answeredToolCalls: Set<string>,
  /** The arguments on each call's card, by its id. */
  cards: Map<string, JsonValue>,
  mint: ToolCallMintState,
  nullIdResponseIds: Map<number, string | undefined>,
  blockIds: BlockIdMint,
  progress: RelayedProgress | undefined,
  citations?: AgCitation[]
): string {
  if (isUnknownPart(part)) {
    carryUnknownPart(a, messageId, JsonValue.parse(part), limit);
    return "";
  }
  // ── UNMAPPED PART FIELDS (mediaResolution/videoMetadata/toolCall/toolResponse/
  // partMetadata/audioTranscription/mediaProcessing/speechMetadata) → provider-raw content.block
  // (fixture-drift ratchet finding, google-adk-ratchet task; Tenet-6; SPEC §8 item 23). These
  // genai `Part` fields have NO route in the kind-specific if-chain below.
  // Checked UNCONDITIONALLY, before that if-chain's early returns, because
  // `videoMetadata` normally rides ALONGSIDE an already-handled `inlineData`/
  // `fileData` part (genai's own doc: "should only be specified while the
  // video data is presented in inline_data or file_data") — a check placed
  // AFTER the if-chain would never see a sibling field on a part that already
  // matched a primary kind and returned. `audioTranscription` (genai 2.15.0)
  // is the same sibling situation: "Output only. The transcription of the
  // audio part" rides alongside the audio `inlineData` it transcribes. So is
  // `mediaProcessing` (genai 2.20.0): a request-side media-understanding hint
  // qualifying the `inlineData`/`fileData` part it rides beside. And
  // `speechMetadata` (genai 2.24.0): a request-side TTS {speaker?, style?}
  // hint that is "only valid when `Part.data` is set to `text`" — it rides
  // beside a text part, and the TEXT arm below returns early.
  // Mirrors `driveAdkTopLevel`'s `unmappedActions`/`unmappedEvent` carry
  // pattern (named-field ledger, not a generic reflection-over-keys
  // catch-all — fixture discipline: type/carry only what is verified on the
  // wire).
  const unmappedPartFields: { [k: string]: JsonValue } = {};
  if (part.mediaResolution !== undefined)
    unmappedPartFields["mediaResolution"] = JsonValue.parse(part.mediaResolution);
  if (part.videoMetadata !== undefined)
    unmappedPartFields["videoMetadata"] = JsonValue.parse(part.videoMetadata);
  if (part.toolCall !== undefined) unmappedPartFields["toolCall"] = JsonValue.parse(part.toolCall);
  if (part.toolResponse !== undefined)
    unmappedPartFields["toolResponse"] = JsonValue.parse(part.toolResponse);
  if (part.partMetadata !== undefined)
    unmappedPartFields["partMetadata"] = JsonValue.parse(part.partMetadata);
  if (part.audioTranscription !== undefined)
    unmappedPartFields["audioTranscription"] = JsonValue.parse(part.audioTranscription);
  if (part.mediaProcessing !== undefined)
    unmappedPartFields["mediaProcessing"] = JsonValue.parse(part.mediaProcessing);
  if (part.speechMetadata !== undefined)
    unmappedPartFields["speechMetadata"] = JsonValue.parse(part.speechMetadata);
  // A part marked as thought that carries no text but a call, a result or
  // media (an ADK A2A relay marks every part it converts from a remote
  // agent's in-progress status as thought) maps through that
  // payload's arm below, as it would unmarked, and not as an empty reasoning
  // block. Its `thought` flag, which no event of those arms holds, rides this
  // carry (SPEC.md §8.0, graceful degradation: no native value is dropped
  // silently).
  const thoughtPayload = part.thought === true && typeof part.text !== "string" && carriesPayload(part);
  if (thoughtPayload) unmappedPartFields["thought"] = true;
  // A signature that no event of the arms below holds (they take the one of a
  // text, a thought and a function call): media, code, a server-side tool's call
  // or result, a function response, or a part that is a signature alone. It rides
  // this carry, beside the arm's own block, as it came (SPEC.md §8 item 8).
  const signatureHasHome = typeof part.text === "string" || (part.thought === true && !thoughtPayload) || stringMember(part.functionCall, "name") !== undefined;
  if (!signatureHasHome && typeof part.thoughtSignature === "string" && part.thoughtSignature !== "")
    unmappedPartFields["thoughtSignature"] = part.thoughtSignature;
  if (Object.keys(unmappedPartFields).length > 0) {
    a.contentBlock(messageId, {
      type: "provider-raw",
      vendor: "google",
      raw: withReadRecords(reduceCarried(JsonValue.parse(unmappedPartFields)), limit),
    });
  }

  // ── REASONING (thought:true) → reasoning.start/delta/end + opaque signature ──
  if (part.thought === true && !thoughtPayload) {
    const id = mintBlockId(blockIds, "reasoning");
    a.reasoningStart(id, messageId);
    // typeof, not `!== undefined`: a JSON-null text is absent (null guard).
    if (typeof part.text === "string" && part.text.length > 0) {
      const remoteTaskState = progress?.parts.has(index) === true ? progress.state : undefined;
      a.reasoningDelta(
        id,
        messageId,
        part.text,
        remoteTaskState !== undefined ? { providerMetadata: AgProviderMeta.parse({ google: { remoteTaskState } }) } : undefined
      );
    }
    a.reasoningEnd(id, messageId, { provider: "google" });
    if (part.thoughtSignature !== undefined && part.thoughtSignature.length > 0) {
      a.reasoningOpaque(id, messageId, {
        kind: "signature",
        value: part.thoughtSignature,
        provider: "google",
      });
    }
    return "";
  }

  // ── TEXT ──
  // A JSON-null text is ABSENT (null guard): it is not a text arm, so the part
  // falls through to the arms below (a functionCall beside it still maps), and
  // `null` never reaches textDelta or the streamed-text accumulator.
  if (typeof part.text === "string") {
    const id = mintBlockId(blockIds, "text");
    const signed = part.thoughtSignature !== undefined && part.thoughtSignature.length > 0;
    // STREAMED-text citations carrier (audit M22): `citations` collects ALL of this
    // event's groundingSupports segments (each already carries its own offsets +
    // sourceIds — see `mapGroundingCitations`) into ONE array attached at
    // text.end — never as per-segment id-less supplement blocks.
    if (signed) {
      // §8.8 — signature rides text.start/end providerMetadata via the sugar path
      // (audit B10/#118).
      const providerMetadata = AgProviderMeta.parse({
        google: { thoughtSignature: part.thoughtSignature },
      });
      a.textStart(id, messageId, { providerMetadata });
      a.textDelta(id, messageId, part.text);
      a.textEnd(id, messageId, { providerMetadata, ...(citations !== undefined ? { citations } : {}) });
    } else {
      a.textStart(id, messageId);
      a.textDelta(id, messageId, part.text);
      a.textEnd(id, messageId, citations !== undefined ? { citations } : undefined);
    }
    return part.text;
  }

  // ── FUNCTION CALL → tool.start + tool.args.delta + tool.args.assembled ──
  if (part.functionCall !== undefined) {
    // A call without a name is no call the wire can hold.
    if (!isJsonObject(part.functionCall) || typeof part.functionCall.name !== "string") {
      carryUnmappableArm(a, messageId, "functionCall", part.functionCall, limit);
      return "";
    }
    const fc = part.functionCall;
    const realId = fc.id != null && fc.id.length > 0 ? fc.id : null;
    let toolCallId: string;
    if (realId !== null) {
      toolCallId = realId;
      if (_assembledToolCalls.has(toolCallId)) return ""; // dedup the partial:false aggregate re-send
      _assembledToolCalls.add(toolCallId);
    } else {
      // Null id (audit M47): mint a per-invoke-ordinal id, never a per-event
      // positional one. A content-identical occurrence still within the open
      // resend window's emitted budget (the aggregate re-send) is SUPPRESSED
      // — window-scoped multiset dedup, review finding-b (see the
      // `ToolCallMintState` doc above).
      const minted = mintNullIdCallId(mint, turnId, fc.name, fc.args, isPartial);
      if (minted.resend) return ""; // dedup the partial:false aggregate re-send (window-scoped content identity)
      toolCallId = minted.toolCallId;
    }
    const providerCallIndex = realId !== null ? undefined : index;
    // The reserved credential call's args carry the whole ADK AuthConfig: scrub
    // them to the allowlist (see scrubAdkAuthConfig) before they reach
    // tool.args.* and the folded tool-call block.
    const rawInput: JsonValue = JsonValue.parse(fc.args ?? {});
    const input: JsonValue = fc.name === ADK_REQUEST_CREDENTIAL ? asInTheQuestion(scrubCredentialCallArgs(rawInput)) : fc.name === ADK_REQUEST_CONFIRMATION ? asInTheQuestion(readAs("confirmationArgs", rawInput, limit)) : fc.name === ADK_REQUEST_INPUT ? asInTheQuestion(rawInput) : rawInput;
    const longRunning =
      event.longRunningToolIds !== undefined && event.longRunningToolIds.includes(toolCallId)
        ? true
        : undefined;
    a.toolStart({
      toolCallId,
      name: fc.name,
      index,
      longRunning,
      providerMetadata:
        providerCallIndex !== undefined
          ? AgProviderMeta.parse({ google: { providerCallIndex } })
          : undefined,
    });
    a.toolArgsDelta(toolCallId, JSON.stringify(input));
    cards.set(toolCallId, input);
    a.toolArgsAssembled(toolCallId, input, {
      signature:
        part.thoughtSignature !== undefined && part.thoughtSignature.length > 0
          ? part.thoughtSignature
          : undefined,
    });
    return "";
  }

  // ── FUNCTION RESPONSE → tool.done ──
  if (part.functionResponse !== undefined) {
    if (!isJsonObject(part.functionResponse)) {
      carryUnmappableArm(a, messageId, "functionResponse", part.functionResponse, limit);
      return "";
    }
    const fr = part.functionResponse;
    const realId = fr.id != null && fr.id.length > 0 ? fr.id : null;
    // Null id (audit M47): correlation was already resolved by `drive()`'s
    // event-scoped pre-pass (positional for a multi-response event, FIFO for
    // a lone one — review finding c-i/c-ii; see `consumeMintedCallId` doc).
    const toolCallId = realId ?? nullIdResponseIds.get(index);
    if (toolCallId === undefined) {
      // Orphan response (review finding c-iii): no pending mint exists under
      // this name. Minting a fresh id here would fabricate a dangling
      // tool.done with no matching tool.start — exactly the M47-review bug.
      // Carry the whole functionResponse losslessly instead (mirrors the
      // openai `late-*` ext precedents).
      // A reserved-credential answer takes the same allowlist here as on the
      // resolved arm below (see scrubAdkAuthConfig): the carry must not
      // bypass it. Only the id, the name and the scrubbed response ride.
      // Any other orphan rides whole, with each ADK AuthCredential and each
      // response named adk_request_credential in it, at any depth, reduced in
      // place to its non-secret members (spec §8.0 item 28 (c), which reaches
      // the unparsed payload); every other member rides unchanged.
      const carriedResponse: JsonValue =
        fr.name === ADK_REQUEST_CREDENTIAL
          ? (pickAllowed(JsonValue.parse(fr), { id: true, name: true, response: (v) => scrubbedResponse(v) }) ?? {})
          : reduceCarriedOrThrow(JsonValue.parse(fr));
      a.emitExt("google", "unparsed", { functionResponse: carriedResult(carriedResponse, limit), turnId });
      return "";
    }
    // A call has one result in an invoke (spec §5.0 INV-BLOCK). A second one, as ADK before 2.5.0 yields
    // when progressive streaming makes it run a tool twice, rides whole in a block instead.
    if (answeredToolCalls.has(toolCallId)) {
      a.contentBlock(messageId, { type: "provider-raw", vendor: "google", raw: { functionResponse: carriedResult(reduceCarried(JsonValue.parse(fr)), limit) } });
      return "";
    }
    answeredToolCalls.add(toolCallId);
    // A JSON-null response is absent (null guard): it was dereferenced below.
    const response = isJsonObject(fr.response) ? fr.response : undefined;
    // A reserved-credential answer carries the client's credential: its content
    // AND its classification use the allowlisted form (see scrubAdkAuthConfig),
    // so nothing omitted can resurface through errorText.
    const carried = fr.name === ADK_REQUEST_CREDENTIAL ? scrubbedResponse(fr.response) : response;
    // A result for a call this invoke never opened (spec §5.0 INV-XINV): ADK's
    // resume processors re-run a call an earlier invoke paused on and yield
    // its response in the resuming invoke. It lands in its own role:"tool"
    // message, whose id derives from this invoke's turn as well, so a call id
    // reused across invokes still names a fresh message. A null-id response
    // resolves a call minted in this invoke and never takes this path.
    const resultMessageId =
      realId !== null && !_assembledToolCalls.has(toolCallId) ? `${turnId}:${toolCallId}:result` : undefined;
    const mediaParts = functionResponsePartsCarry(fr);
    if (mediaParts !== undefined) {
      a.contentBlock(messageId, { type: "provider-raw", vendor: "google", raw: withReadRecords(reduceCarried(mediaParts), limit) });
    }
    const readResult = (): FunctionResponseToolDoneFields & ToolResultClassification => {
      try {
        return { ...functionResponseToToolDoneFields(fr.name, carried), ...classifyFunctionResponse(carried, toolCallId, event.actions) };
      } catch {
        return { content: [], outcome: "error", isError: true, errorText: UNREADABLE };
      }
    };
    a.toolDone({
      toolCallId,
      // SPEC §8.0 item 25: see classifyFunctionResponse.
      ...readResult(),
      turnId,
      ...(resultMessageId !== undefined ? { messageId: resultMessageId } : {}),
      providerMetadata:
        fr.thoughtSignature !== undefined && fr.thoughtSignature.length > 0
          ? AgProviderMeta.parse({ google: { thoughtSignature: fr.thoughtSignature } })
          : undefined,
    });
    return "";
  }

  // ── inlineData / executableCode / codeExecutionResult / fileData → content.block ──
  // The members these arms map to REQUIRED block fields are all OPTIONAL on
  // the genai types (Blob `mimeType?`/`data?`, ExecutableCode `code?`,
  // FileData `fileUri?` — doc-"Required" only; upstream adk #868 fixed the
  // same assumption for `code`). Each is typeof-guarded (never truthiness —
  // "" is a real value and maps exactly as before). When one is missing the
  // arm cannot become a schema-valid block (and inlineData used to THROW on
  // `mimeType.startsWith`), so the arm rides VERBATIM via
  // `carryUnmappableArm`'s provider-raw block instead — lossless, never a
  // fabricated value. Branch order is unchanged: the carry fires exactly
  // where the arm would otherwise have mapped. codeExecutionResult defaults
  // both of its optional members, so only a JSON-null arm needs the carry.
  // After a fault, a rebuild sees a stand-in for the content (remember.ts), so
  // nothing here may decide by the content itself, its length included.
  if (part.inlineData !== undefined) {
    const mimeType = typeOf(part.inlineData);
    const data = stringMember(part.inlineData, "data");
    if (mimeType !== undefined && data !== undefined) {
      const displayName = stringMember(part.inlineData, "displayName");
      a.contentBlock(
        messageId,
        inlineDataBlock({ mimeType, data, ...(displayName !== undefined ? { displayName: publicTitle(displayName) } : {}) }),
      );
    } else {
      carryUnmappableArm(a, messageId, "inlineData", part.inlineData, limit);
    }
    return "";
  }
  if (part.executableCode !== undefined) {
    const code = stringMember(part.executableCode, "code");
    if (code !== undefined) {
      a.contentBlock(messageId, {
        type: "code",
        // stringMember: a JSON-null language is absent → "python" (null guard;
        // it was `null.toLowerCase()`).
        language: codeLanguage(stringMember(part.executableCode, "language")),
        code,
      });
    } else {
      carryUnmappableArm(a, messageId, "executableCode", part.executableCode, limit);
    }
    return "";
  }
  if (part.codeExecutionResult !== undefined) {
    // Null guard: a JSON-null arm rides provider-raw (it was dereferenced);
    // a null or non-string member is absent and takes its existing default.
    if (isJsonObject(part.codeExecutionResult)) {
      a.contentBlock(messageId, {
        type: "code-result",
        outcome: codeOutcome(stringMember(part.codeExecutionResult, "outcome")),
        output: stringMember(part.codeExecutionResult, "output") ?? "",
      });
    } else {
      carryUnmappableArm(a, messageId, "codeExecutionResult", part.codeExecutionResult, limit);
    }
    return "";
  }
  if (part.fileData !== undefined) {
    const fileUri = stringMember(part.fileData, "fileUri");
    if (fileUri !== undefined) {
      a.contentBlock(messageId, {
        type: "resource-link",
        uri: linkOf(fileUri),
        // stringMember: a JSON-null mimeType is absent (null guard; it rode
        // the block as `null`, which the schema rejects).
        mimeType: typeOf(part.fileData),
      });
      // genai 2.24.0 FileData.displayName: resource-link has no name slot
      // (SPEC §2), so it rides a sibling provider-raw keyed by the wire path.
      // Absent ⇒ byte-identical. (Spec R&D item 5 would map it to an MCP
      // `name` if protocol adds one.)
      const displayName = stringMember(part.fileData, "displayName");
      if (displayName !== undefined) {
        a.contentBlock(messageId, {
          type: "provider-raw",
          vendor: "google",
          raw: reduceCarried({ fileData: { displayName: titleOf(displayName, fileUri) } }),
        });
      }
    } else {
      carryUnmappableArm(a, messageId, "fileData", part.fileData, limit);
    }
    return "";
  }

  return "";
}


/** Whether an event holds one of ADK's own requests to the user without a call
 *  id. No ask can be shown for it, since nothing could answer it, while the run
 *  waits: so the stream says that something was left out. */
function asksWithoutId(event: AdkEvent): boolean {
  if (event.partial === true) return false;
  return (event.content?.parts ?? []).some((part) => {
    const name = stringMember(part.functionCall, "name");
    if (name !== ADK_REQUEST_INPUT && name !== ADK_REQUEST_CREDENTIAL && name !== ADK_REQUEST_CONFIRMATION) return false;
    return (stringMember(part.functionCall, "id") ?? "") === "";
  });
}

/** Append `ask` to the turn's pending-asks list (creating it on first use).
 *  Preserves emission order — asks accumulate in the order their originating
 *  hitl.ask events were emitted, which `maybeCloseTurn` folds verbatim into
 *  `turn.done.outcome.paused.asks[]` (audit M26). */
function trackPendingAsk(
  pendingAsks: Map<string, AgPausedAsk[]>,
  turnId: string,
  ask: AgPausedAsk
): void {
  const existing = pendingAsks.get(turnId);
  if (existing !== undefined) existing.push(ask);
  else pendingAsks.set(turnId, [ask]);
}

function driveAdkTopLevel(
  a: StreamAssembler,
  event: AdkEvent,
  messageId: string,
  turnId: string,
  pendingAsks: Map<string, AgPausedAsk[]>,
  reserved: ReservedAskState,
  streamedTranscription: Map<string, string>,
  turnClosed: boolean,
  afterTurn: boolean,
  carriedModelVersion: Map<string, string>,
  limit: ReadLimit,
  isShown: (box: string) => boolean
): void {
  // What has no AgJSON target rides a provider-raw block of the turn's message.
  // After a finished turn no block can follow, so it rides an ext event, which
  // names no turn.
  const carry = (raw: JsonValue): void => {
    if (afterTurn) a.emitExt("google", "after-turn", { native: raw });
    else a.contentBlock(messageId, { type: "provider-raw", vendor: "google", raw });
  };
  // Transcriptions (Live): ADK streams chunks (`finished: false`), then yields
  // a `finished: true` transcription whose text is the chunks joined
  // (utils/live_connection_utils.js, @google/adk 2.1.0). That aggregate is not
  // re-emitted when it repeats this turn's streamed chunks exactly, so the
  // turn's transcription reads once; one that differs rides as its own block.
  // On a Gemini 3.x Live model, @google/adk 2.2.1 yields input transcription
  // as non-partial `finished: true` fragments with no aggregate (the same
  // file): no chunks precede each one, so every fragment rides once.
  // typeof: a JSON-null transcription text is absent (null guard; it rode the
  // text block as `null`, which the schema rejects).
  for (const [role, t] of [
    ["input", event.inputTranscription],
    ["output", event.outputTranscription],
  ] as const) {
    if (typeof t?.text !== "string") continue;
    const key = `${turnId}\u0000${role}`;
    if (t.finished === true) {
      const streamed = streamedTranscription.get(key);
      streamedTranscription.delete(key);
      if (streamed === t.text) continue;
    } else {
      streamedTranscription.set(key, (streamedTranscription.get(key) ?? "") + t.text);
    }
    a.contentBlock(messageId, {
      type: "text",
      text: t.text,
      _meta: { "agjson/transcription": { role, kind: "transcription" } },
    });
  }

  // `interrupted` → turn.abort is closed in drive(), after this event's own
  // content and carries (see closeInterrupted), never here mid-event.

  // ── promptFeedback → prompt.blocked ──
  if (event.promptFeedback?.blockReason !== undefined) {
    const blockReason = event.promptFeedback.blockReason;
    const reason = mapBlockReason(blockReason);
    const safety =
      event.promptFeedback.safetyRatings !== undefined
        ? event.promptFeedback.safetyRatings
            .filter((r): r is typeof r & { category: string } => r.category !== undefined)
            .map((r) => ({
              category: r.category,
              probability: r.probability,
              score: r.score,
              blocked: r.blocked,
            }))
        : undefined;
    // draft.8 (§4): an unmapped block reason (reason "other") carries the
    // native value verbatim in reasonRaw; a mapped reason carries none, as a
    // lossless finishReason takes no finishReasonRaw (§10 item 23). On
    // @google/adk 2.1.0 no ADK-built event carries promptFeedback: its
    // createLlmResponse turns a prompt block into errorCode/errorMessage
    // (models/llm_response.js), so this arm serves events built elsewhere.
    a.emit({
      type: "prompt.blocked",
      reason,
      ...(reason === "other" ? { reasonRaw: blockReason } : {}),
      ...(safety !== undefined ? { safety } : {}),
    });
  }

  // ── groundingMetadata → source + display.required ──────────────────────────
  // groundingSupports (per-segment citations) are handled BEFORE this function
  // runs — collected by `mapGroundingCitations` and attached to the streamed text
  // block's `text.end.citations` in `drive()`/`driveAdkPart` (audit M22: was N
  // id-less per-segment supplement blocks, one per grounding segment).
  if (event.groundingMetadata !== undefined) {
    const gm = event.groundingMetadata;
    if (gm.groundingChunks !== undefined) {
      gm.groundingChunks.forEach((chunk, chunkIndex) => {
        if (chunk.web?.uri !== undefined) {
          a.emit({
            type: "source",
            sourceId: `grounding_${chunkIndex}`,
            source: { url: linkOf(chunk.web.uri), title: typeof chunk.web.title === "string" ? titleOf(chunk.web.title, chunk.web.uri) : chunk.web.title },
          });
        }
      });
    }
    if (gm.searchEntryPoint?.renderedContent !== undefined && !isShown(gm.searchEntryPoint.renderedContent)) {
      a.emit({
        type: "display.required",
        provider: "google",
        html: gm.searchEntryPoint.renderedContent,
      });
    }
  }

  // ── ADK pause family → hitl.ask (SPEC §8.0 item 26, draft.4; R&D item 6) ──
  // An ADK pause is a functionCall named adk_request_input,
  // adk_request_credential or adk_request_confirmation. Each yields ONE ask:
  // toolCallId = the reserved call's id (the id ADK accepts as the answer),
  // resumeBinding "id", and the ORIGINAL tool-call id (when the call names
  // one) in metadata.originalFunctionCallId. When items 12/18 surface the
  // same request (actions keyed by the original id), the reserved call's ask is
  // the one: the original id is recorded, and those loops skip it. On the real
  // engine the reserved call arrives before, or on the same event as, those
  // actions. Deduped by id across the partial/aggregate re-send. The reserved
  // call's own tool.start still opens (suppressing it is an unwalked decision).
  if (event.partial !== true) {
    for (const part of event.content?.parts ?? []) {
      const fc = part.functionCall;
      if (!isJsonObject(fc)) continue;
      const name = fc["name"];
      if (name !== ADK_REQUEST_INPUT && name !== ADK_REQUEST_CREDENTIAL && name !== ADK_REQUEST_CONFIRMATION)
        continue;
      const callId = stringMember(fc, "id");
      if (callId === undefined || callId.length === 0 || reserved.asked.has(callId)) continue;
      reserved.asked.add(callId);
      const args = isJsonObject(fc["args"]) ? fc["args"] : {};
      const { ask, originalId } = reservedCallAsk(name, callId, args, reserved.unshown.has(callId) || isOtherThanCard(args, reserved.cards));
      if (originalId !== undefined) {
        const originals = reserved.originalsByTurn.get(turnId) ?? new Set<string>();
        originals.add(originalId);
        reserved.originalsByTurn.set(turnId, originals);
      }
      a.emit({ type: "hitl.ask", ...ask });
      trackPendingAsk(pendingAsks, turnId, ask);
    }
  }
  const askedOriginals = reserved.originalsByTurn.get(turnId);

  // ── actions → handoff / hitl.ask / state.delta / provider-raw bag ──
  const actions = event.actions;
  if (actions !== undefined) {
    if (actions.transferToAgent !== undefined) {
      a.emit({ type: "handoff", kind: "transfer", toAgentName: actions.transferToAgent });
    }
    if (actions.escalate === true) a.emit({ type: "handoff", kind: "escalate" });
    if (actions.requestedAuthConfigs !== undefined) {
      // ADK dict[str, AuthConfig] keyed by function-call-id (SPEC §8.0 item 12).
      // `authConfig` is the flat AgAuthConfig VIEW derived by
      // `adkAuthConfigView` (absent when no string scheme exists), and
      // `metadata.authConfig` carries the native AuthConfig through the
      // allowlist (scrubAdkAuthConfig). A request the reserved
      // adk_request_credential call already asked for (item 26) yields no
      // second ask. The SAME ask fields are tracked in `pendingAsks`: if this
      // turn's close-path event turns out to be THIS event (or a later one for
      // the same turnId), `maybeCloseTurn` folds them into
      // `turn.done.outcome.paused.asks[]` instead of fabricating success
      // (audit M26).
      for (const [callId, requested] of Object.entries(actions.requestedAuthConfigs)) {
        if (askedOriginals?.has(callId) === true) continue;
        const authConfig = publicSetUp(JsonValue.parse(requested));
        const view = adkAuthConfigView(authConfig);
        const ask: AgPausedAsk = {
          askId: `auth_${callId}`,
          kind: "auth",
          toolCallId: callId,
          ...(view !== undefined ? { authConfig: view } : {}),
          metadata: { authConfig: scrubAdkAuthConfig(authConfig) },
        };
        a.emit({ type: "hitl.ask", ...ask });
        trackPendingAsk(pendingAsks, turnId, ask);
      }
    }
    if (actions.requestedToolConfirmations !== undefined) {
      // ADK dict[str, ToolConfirmation] keyed by function-call-id. `hint` maps to
      // `message`; `confirmed`/`payload` ride opaque in `metadata` (SPEC §8 item
      // 18). Tracked in `pendingAsks` for the same paused-close fold as above.
      for (const [callId, conf] of Object.entries(actions.requestedToolConfirmations)) {
        // Asked already by the reserved adk_request_confirmation call (item 26).
        if (askedOriginals?.has(callId) === true) continue;
        const metadata: { [k: string]: JsonValue } = {};
        if (conf.confirmed !== undefined) metadata["confirmed"] = conf.confirmed;
        if (conf.payload !== undefined) metadata["payload"] = withoutLogins(JsonValue.parse(conf.payload));
        const ask: AgPausedAsk = {
          askId: `approval_${callId}`,
          kind: "approval",
          toolCallId: callId,
          ...(conf.hint !== undefined && !isAdkHint(conf.hint) ? { message: approvalWords(conf.hint) } : {}),
          ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        };
        a.emit({ type: "hitl.ask", ...ask });
        trackPendingAsk(pendingAsks, turnId, ask);
      }
    }
    // One state.delta per native state change, partial events included; see
    // scrubStateMap for the entries it omits ({} when none remain).
    if (actions.stateDelta !== undefined)
      a.emit({ type: "state.delta", patch: scrubStateMap(actions.stateDelta) });

    const unmappedActions: { [k: string]: JsonValue } = {};
    // ADK's createEventActions() gives EVERY event an empty artifactDelta
    // (events/event_actions.js, @google/adk 2.1.0), so an empty object is not
    // carried: it says nothing, and carrying it put a provider-raw block on
    // every event (the per-event carry SPEC §8.0 item 23 declines). Any other
    // value, including a null or non-object one from a stored native, is
    // carried verbatim as before.
    const artifactDelta: unknown = actions.artifactDelta;
    if (artifactDelta !== undefined && !(isJsonObject(artifactDelta) && Object.keys(artifactDelta).length === 0))
      unmappedActions["artifactDelta"] = fileVersions(JsonValue.parse(artifactDelta), limit);
    if (actions.renderUiWidgets !== undefined)
      unmappedActions["renderUiWidgets"] = JsonValue.parse(actions.renderUiWidgets);
    // agentState is an OBJECT on the official 2.0.0 EventActions (a
    // resumable-checkpoint snapshot, e.g. `{ input }`), a string on the older
    // hand-typed contract — JsonValue.parse at the boundary carries either.
    if (actions.agentState !== undefined) {
      const carried = carryNodeValue(actions.agentState);
      if (carried !== undefined) unmappedActions["agentState"] = carried.value;
    }
    if (actions.endOfAgent !== undefined) unmappedActions["endOfAgent"] = actions.endOfAgent;
    if (actions.rewindBeforeInvocationId !== undefined)
      unmappedActions["rewindBeforeInvocationId"] = JsonValue.parse(actions.rewindBeforeInvocationId);
    if (Object.keys(unmappedActions).length > 0) {
      carry(withReadRecords(reduceCarried(JsonValue.parse(unmappedActions)), limit));
    }
  }

  // ── event-level unmapped (citationMetadata / customMetadata / candidateIndex /
  // branch / modelVersion / interactionId / the CompactedEvent subtype
  // projection isCompacted+startTime+endTime+compactedContent+isScratchpad /
  // the 2.0.0 workflow-plane quartet output+route+nodeInfo+isolationScope) →
  // provider-raw ──
  // candidateIndex/branch are fixture-drift ratchet findings (google-adk-ratchet
  // task; SPEC §8 item 23): candidateIndex was entirely absent from the
  // AdkEvent contract; branch was ALREADY typed but never read anywhere in
  // drive()/driveAdkTopLevel. modelVersion joined on the official-SDK retarget
  // (2026-07-13): a genuinely-optional `@google/adk` 1.3.0 `LlmResponse` field
  // absent from `@iqai/adk`'s surface, closed by the same opportunistic-carry
  // precedent (absent from all recorded fixtures — no golden-snapshot impact).
  //
  // `author`/`timestamp` are ALSO real, currently-unread AdkEvent fields
  // (same manifest inventory) but are DELIBERATELY NOT folded into this bag.
  // On the official `@google/adk` 1.3.0 `Event` interface `timestamp: number`
  // is REQUIRED and `author?: string` is optional in the TYPE — but the
  // runner sets author on every event it appends in practice, so the
  // original empirical point stands unchanged: folding either into this
  // carry fired a provider-raw content.block on every single native event in
  // packages/e2e's captured adk fixtures (author:"spike" is set on all 5
  // events of both corpus scenarios), breaking the recorded golden
  // `*.agjson.json` snapshots AND the cross-framework convergence assertions
  // (adk's sequence gained content.block noise claude/openai's equivalent
  // streams don't have) — regenerating those cassette fixtures is outside
  // this ratchet's boundary (facet + manifests + script + SPEC §8 only).
  // Disposed honestly as `silently-dropped` in sdk-surface.json rather than
  // landed here; a more precise, non-noisy home (e.g. an agent-identity
  // field on message.start for `author`, or the SPEC.md-sanctioned
  // `_meta.timestamp` bare-key for `timestamp`) is a future spec-process
  // decision, not a mechanical carry.
  const unmappedEvent: { [k: string]: JsonValue } = {};
  if (event.candidateIndex !== undefined) unmappedEvent["candidateIndex"] = event.candidateIndex;
  if (event.branch !== undefined) unmappedEvent["branch"] = event.branch;
  // A partial event carries modelVersion only when it differs from the value
  // its turn last carried; any other event always does. @google/adk 2.7.0 puts
  // it on every chunk of a streamed response, and the Live API's chunks had it
  // before, so each chunk of a stream gained a block. A stream cut short still
  // names its model, and chunks of two models that alternate each carry theirs.
  if (event.modelVersion !== undefined && !(event.partial === true && carriedModelVersion.get(turnId) === event.modelVersion)) {
    // It comes from the provider or from an app's own model class: a known form of a key or a login in it does not go out.
    unmappedEvent["modelVersion"] = typeof event.modelVersion === "string" ? publicErrorText(event.modelVersion) : event.modelVersion;
    carriedModelVersion.set(turnId, event.modelVersion);
  }
  if (event.interactionId !== undefined) unmappedEvent["interactionId"] = event.interactionId;
  // CompactedEvent subtype projection (1.5.0 peer bump; see the AdkEvent
  // field docs). A run of an agent with `contextCompactors` yields it (run on
  // 2.6.0 and 2.7.0). Clients get the sign; its text was taken out before
  // (withoutSummary). `isScratchpad`
  // present-checks (never truthiness) so an explicit `false` still rides.
  if (event.isCompacted === true && !afterTurn) a.contentBlock(messageId, { type: "compaction" });
  if (event.isCompacted !== undefined) unmappedEvent["isCompacted"] = event.isCompacted;
  if (event.startTime !== undefined) unmappedEvent["startTime"] = event.startTime;
  if (event.endTime !== undefined) unmappedEvent["endTime"] = event.endTime;
  if (event.isScratchpad !== undefined) unmappedEvent["isScratchpad"] = event.isScratchpad;
  // Workflow-plane quartet (2.0.0 peer bump; see the AdkEvent field docs):
  // stamped only by dist/esm/workflow/* (and round-tripped by the Vertex
  // session service); a plain LlmAgent runAsync stream carries it only via a
  // NodeTool. It fires on every Workflow invoke (the e2e workflow capture
  // agent, observed offline on the real 2.1.0 engine). Present-checks
  // throughout (`route` may legitimately be `false`/`0`; `output` may be any
  // JSON value incl. null); `nodeInfo` rides as a WHOLE object. `nodeInfo` is
  // also READ by maybeCloseTurn's per-event gate and by isAdkPauseEnd.
  if (event.output !== undefined) {
    const carried = carryNodeValue(event.output);
    if (carried !== undefined) unmappedEvent["output"] = carried.value;
  }
  if (event.route !== undefined) unmappedEvent["route"] = JsonValue.parse(event.route);
  if (event.nodeInfo !== undefined) unmappedEvent["nodeInfo"] = JsonValue.parse(event.nodeInfo);
  if (event.isolationScope !== undefined)
    unmappedEvent["isolationScope"] = JsonValue.parse(event.isolationScope);
  if (event.citationMetadata !== undefined)
    unmappedEvent["citationMetadata"] = withCitedLinks(JsonValue.parse(event.citationMetadata));
  if (event.customMetadata !== undefined) {
    const kept = carriedMetadata(JsonValue.parse(event.customMetadata));
    if (kept !== undefined) unmappedEvent["customMetadata"] = kept;
  }
  // An error message without an error code (ADK's A2A relay can report a failed
  // call so): the fixed statement rides here in its place. On a turn that has
  // already closed it is not emitted: a block after the terminal would leave a
  // consumer's fold waiting for a resync.
  if (!turnClosed && hasUncodedError(event.errorCode, event.errorMessage)) unmappedEvent["errorMessage"] = UNCODED_ERROR_STATEMENT;
  if (Object.keys(unmappedEvent).length > 0) {
    carry(withReadRecords(reduceCarried(JsonValue.parse(unmappedEvent)), limit));
  }
}

// ─── stateful factory: createAdkNormalizer ────────────────────────────────────
/** Options for {@link createAdkNormalizer}. */
export interface AdkNormalizerOptions {
  /**
   * Opt in to SPEC §8.0 host obligation 4 (draft.4): the host feeds
   * `{ type: "__host_complete__" }` after the ADK run returned NORMALLY (never
   * after a cancel, an abort signal or a thrown error), before `flush()`.
   * Then a success close waits for that event (so a Workflow, a
   * SequentialAgent or after-agent callback content can follow a node's final
   * text), and on it each still-open turn closes: `paused` if an ask is
   * pending, left to `flush()` if a non-HITL long-running call is unanswered,
   * else `success`. Default off: the step-1 behaviour.
   */
  hostCompletion?: boolean;
  /**
   * The host's thread id (SPEC §1.2, the partition root), stamped on every
   * `turn.start` and assistant `message.start` of this invoke. An ADK `Event`
   * carries no thread or session id, so without it the facet stamps the fixed
   * label `"google"`, a facet-local placeholder, not a partition root. A host
   * that persists by `threadId` supplies its own.
   */
  threadId?: string;
  /**
   * The stem this invoke's ids are minted from: a turn id is
   * `turn_<invokeId>_<key>`, where `<key>` is the event's `invocationId`, else
   * its `id`; an event with neither is `turn_<invokeId>`, and a host error with
   * no turn open is `turn_<invokeId>_host_error_<n>`. On the Live path, the
   * n-th generation after a barge-in adds `_g<n>`. Message ids are
   * `msg_<turnId>`.
   *
   * Turn and message ids must be unique across every invoke folded into one
   * reducer (SPEC §8.0 "Ids across invokes"; a repeated turn id re-opens a
   * closed turn, which INV-MSG parks). ADK's `invocationId` is not enough on its
   * own: ADK-Python's resumable resume reuses it. By default each normalizer
   * draws a fresh `adk_<16 hex>` stem from `crypto.getRandomValues`, ONCE, at
   * construction and outside the atomic inner factory, so a `withAtomicPush`
   * rebuild mints the SAME ids.
   *
   * Pass one to make the output deterministic (replay, capture, tests). A host
   * that passes one MUST keep it unique per invoke within a fold. This mirrors
   * the vercel, openai and claude facets' `invokeId`.
   */
  invokeId?: string;
}

/** The facet-local host-completion native (§8.0 host obligation 4). */
export const ADK_HOST_COMPLETE_TYPE = "__host_complete__";

/**
 * SPEC §8.0 host obligation 1: when the ADK runtime THROWS instead of ending
 * the stream (e.g. its LLM-call limit), the host catches it and pushes
 * `{ type: "__host_error__", code, message, usage?, invocationId? }`. The
 * open turn closes `turn.error` with that code and message. The shape matches the OpenAI
 * facet's sentinel. The message
 * goes to whoever reads the stream: when an error's text may hold a URL or a
 * header, a host pushes a message it wrote itself, not the caught one. The
 * caught Error may be the sentinel (`Object.assign(err, { type:
 * "__host_error__", code })`), and then its own message is sent: the sentinel is
 * read from the raw native.
 */
export const ADK_HOST_ERROR_TYPE = "__host_error__";

interface AdkHostError {
  code: string;
  message: string;
  usage?: AgUsage;
}

/** The host-error sentinel, read from the RAW native (an Error's message is
 *  not an own enumerable member, so a JSON copy would lose it). A usage that is
 *  not a valid AgUsage is dropped. Never throws. */
function hostErrorOf(raw: unknown): AdkHostError | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  try {
    if (Reflect.get(raw, "type") !== ADK_HOST_ERROR_TYPE) return undefined;
    const code: unknown = Reflect.get(raw, "code");
    const message: unknown = Reflect.get(raw, "message");
    if (typeof code !== "string" || typeof message !== "string") return undefined;
    const usageRaw: unknown = Reflect.get(raw, "usage");
    const usage = usageRaw === undefined ? undefined : AgUsage.safeParse(toJsonValueSafe(usageRaw));
    return {
      code,
      message,
      ...(usage?.success === true ? { usage: usage.data } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Exactly `{ type: "__host_complete__" }` (one key), as recorded by a capture harness. */
function isHostCompleteNative(v: JsonValue): boolean {
  return isJsonObject(v) && v["type"] === ADK_HOST_COMPLETE_TYPE && Object.keys(v).length === 1;
}

/**
 * The google-adk Normalizer: the inner, deterministic normalizer below wrapped
 * in core's withAtomicPush (the guard ruling). Every push() is atomic:
 * - The native is read once as plain JSON through core's toJsonValueSafe, so a
 *   host may push the live Event objects ADK yields (undefined members, a
 *   Date, an Error, a cycle) and they map exactly like the recorded corpus.
 * - If mapping one native throws (an event whose envelope is valid but whose
 *   inner members have unexpected types), its partial batch is discarded
 *   without consuming seq, the inner is rebuilt by re-driving every native
 *   accepted so far (the inner never reads the clock or randomness; ids come
 *   from the per-invoke stem, invocationId and per-invoke ordinals, and the
 *   stem is drawn once, outside the inner, and kept), and
 *   ONE core `error {message:
 *   "normalizer error", code: <constructor name>}` takes the next seq, with no
 *   payload and no message text.
 * - flush() is guarded the same way; the wrapper closes what the consumer saw
 *   open itself, without calling the inner again.
 * So push() never throws (SPEC §8.0), and no facet state believes a turn,
 * message or block is open that never reached the wire.
 */
export function createAdkNormalizer(options: AdkNormalizerOptions = {}): Normalizer {
  // The per-invoke id stem, drawn ONCE here, OUTSIDE the inner, so a rebuild
  // re-drives to the same ids and no push() reads randomness.
  const invokeStem = options.invokeId ?? `adk_${mintInvokeNonce()}`;
  const inner = withAtomicPush(() => createInnerAdkNormalizer(options, invokeStem), { remember: withoutMediaContent });
  return { push: (native) => inner.push(withUnshownRequests(hostErrorAsNative(withoutSummary(native)), ADK_REQUEST_CONFIRMATION)), flush: () => inner.flush() };
}

/**
 * An event of a summary that ADK had a model write of older conversation, as the sign that goes to the clients. It is
 * made before anything reads the event, and holds only what is listed here: who wrote it and in which run, the times it
 * covers, and its token counts. So nothing else of the event goes out, wherever a compactor put the text. ADK marks such
 * an event with `isCompacted` and a copy of the text, or with a record in its actions; it holds no answer. A mark that
 * can't be read counts as one. Any other event is passed on as it came.
 */
function withoutSummary(native: unknown): unknown {
  let unread = false;
  const read = (from: unknown, key: string, isMark = false): unknown => {
    try {
      return typeof from === "object" && from !== null ? Reflect.get(from, key) : undefined;
    } catch {
      unread ||= isMark;
      return undefined;
    }
  };
  const there = (value: unknown): boolean => (typeof value === "string" && value !== "") || (typeof value === "object" && value !== null); // a number or a yes holds no text
  const record = read(read(native, "actions"), "compaction", true);
  const isCompacted = read(native, "isCompacted", true) === true;
  const copies = ["compactedContent", "compacted_content"].map((key) => read(native, key, true));
  if (!isCompacted && !there(record) && !copies.some(there) && !unread) return native;
  const only = (from: unknown, type: "string" | "number" | "boolean", keys: readonly string[]): { [k: string]: JsonValue } =>
    Object.fromEntries(keys.flatMap((key): [string, JsonValue][] => {
      const value = read(from, key);
      return typeof value === type && (typeof value !== "number" || Number.isFinite(value)) ? [[key, value as JsonValue]] : [];
    }));
  const usage = only(read(native, "usageMetadata"), "number", ["promptTokenCount", "cachedContentTokenCount", "candidatesTokenCount", "thoughtsTokenCount", "toolUsePromptTokenCount", "totalTokenCount"]);
  return {
    ...only(native, "string", ["id", "invocationId", "author", "branch"]),
    ...only(native, "number", ["timestamp", "startTime", "endTime"]),
    ...only(native, "boolean", ["isScratchpad"]),
    ...(Object.keys(usage).length > 0 ? { usageMetadata: usage } : {}),
    isCompacted: true,
  };
}

/** A caught Error that is the host-error sentinel, as a plain native with its
 *  usage: core keeps only the short facts of an Error. Any other value comes back
 *  as it is. */
function hostErrorAsNative(native: unknown): unknown {
  const raw = native;
  try {
    if (!(raw instanceof Error) || Reflect.get(raw, "type") !== ADK_HOST_ERROR_TYPE) return native;
    const code: unknown = Reflect.get(raw, "code");
    const usage = toJsonValueSafe(Reflect.get(raw, "usage") ?? null);
    return { type: ADK_HOST_ERROR_TYPE, code: typeof code === "string" ? code : "", message: raw.message, ...(usage !== null ? { usage } : {}) };
  } catch {
    return native;
  }
}

/** 64 random bits as 16 hex chars: the default per-invoke id stem (as the
 *  vercel, openai and claude facets draw theirs). */
function mintInvokeNonce(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function createInnerAdkNormalizer(options: AdkNormalizerOptions, invokeStem: string): Normalizer {
  const hostCompletion = options.hostCompletion === true;
  const a = new StreamAssembler();
  const threadId = options.threadId ?? "google";
  // §8.3 per-instance accumulator (replaces the module-level streamedText Map):
  const streamedText = new Map<string, string>();
  const sentInPieces = new SentInPieces();
  // Per turn: the source (eventSource) of the chunk that last extended the
  // turn's window, so a state record holds only its own source's text.
  const streamedSource = new Map<string, string>();
  // ADK's own aggregation of each relayed artifact, as
  // a2a_remote_agent_run_processor aggregatePartial keeps it (@google/adk
  // 2.4.0 and 2.5.0): by author, branch, node path, task and artifact, the
  // text of the chunks ADK aggregates. A chunk that does not append starts
  // it again, a chunk whose artifact metadata sets adk_partial leaves it as
  // it is, and a Task, or the final status update after ADK's aggregates,
  // ends every entry of the source. ADK's aggregate of an artifact is the
  // concatenation of exactly those chunks, so an aggregate whose text equals
  // its artifact's entry repeats chunks already rendered and renders
  // nothing. One that equals none (a host that drops partial events, an
  // aggregate with a non-text part) is read as any repeat is.
  const adkAggregation = new Map<string, { readonly text: string; readonly closed: boolean }>();

  /** The text parts of an event ADK's aggregation reads: non-thought text. */
  function aggregatedTextOf(parts: readonly AdkPart[], skipped: ReadonlySet<number>): string {
    return parts
      .filter((p, idx) => !skipped.has(idx) && p.thought !== true && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("");
  }

  /** The adkAggregation key of an event's source, task and artifact. */
  function aggregationKey(event: AdkEvent, artifact: string): string {
    const author: unknown = event.author;
    const branch: unknown = event.branch;
    const path: unknown = event.nodeInfo?.path;
    return JSON.stringify([
      typeof author === "string" ? author : null,
      typeof branch === "string" ? branch : null,
      typeof path === "string" ? path : null,
      relayTaskId(event),
      artifact,
    ]);
  }

  /** The adkAggregation entry ADK's aggregate repeats: one of its author,
   *  node path, task and artifact, in any branch (ADK builds the aggregate
   *  without one), whose text equals the aggregate's, which holds text
   *  parts alone. */
  function mirroredAggregate(event: AdkEvent, parts: readonly AdkPart[], skipped: ReadonlySet<number>): string | undefined {
    const artifact = relayArtifactId(event);
    if (!isAdkRelayAggregate(event) || artifact === undefined) return undefined;
    if (!parts.every((p, idx) => skipped.has(idx) || (p.thought !== true && typeof p.text === "string" && p.text.length > 0))) return undefined;
    const text = aggregatedTextOf(parts, skipped);
    if (text.length === 0) return undefined;
    const own: unknown = JSON.parse(aggregationKey(event, artifact));
    if (!Array.isArray(own)) return undefined;
    for (const [key, entry] of adkAggregation) {
      const parsed: unknown = JSON.parse(key);
      if (Array.isArray(parsed) && parsed[0] === own[0] && parsed[2] === own[2] && parsed[3] === own[3] && parsed[4] === own[4] && entry.text === text) return key;
    }
    return undefined;
  }

  /** Follows ADK's aggregation (adkAggregation) through one relayed event. */
  function trackAdkAggregation(event: AdkEvent, parts: readonly AdkPart[], skipped: ReadonlySet<number>): void {
    const record = relayRecordOf(event);
    if (record === undefined || isAdkRelayAggregate(event) || isMarkedAdkPartial(record)) return;
    const kind = record["kind"];
    if (kind === "task" || (kind === "status-update" && record["final"] === true)) {
      const own: unknown = JSON.parse(aggregationKey(event, ""));
      if (!Array.isArray(own)) return;
      for (const key of [...adkAggregation.keys()]) {
        const parsed: unknown = JSON.parse(key);
        if (Array.isArray(parsed) && parsed[0] === own[0] && parsed[1] === own[1] && parsed[2] === own[2]) adkAggregation.delete(key);
      }
      return;
    }
    const artifact = relayArtifactId(event);
    if (kind !== "artifact-update" || artifact === undefined) return;
    const key = aggregationKey(event, artifact);
    const last = record["lastChunk"] === true;
    if (record["append"] !== true) {
      adkAggregation.delete(key);
      if (last) return;
    }
    const previous = adkAggregation.get(key);
    const base = previous !== undefined && !previous.closed ? previous.text : "";
    adkAggregation.set(key, { text: base + aggregatedTextOf(parts, skipped), closed: last });
  }
  // Per turn: the source of the state record (stateRecordOnly) that holds the
  // turn's window, set only when that source streamed the window's last
  // chunk; a record of another source ends the window as before. The next
  // event of the turn decides: the record's own source's chunk, explicit
  // repeat (`partial: false`, as ADK's SSE aggregator and Live path mark
  // theirs) or further record keeps the window open, as the record came from
  // inside the call; any other event closes it first, as the call the record
  // followed had ended.
  // Whether the invocation has yielded an event only a Live session yields; and,
  // per turn, whether every usage report it counted was a bare one
  // (isBareUsageReport). Both together say the turn's counts are Live's.
  let liveSession = false;
  const liveReportsOnly = new Map<string, boolean>();
  const pendingUsageDetails = new Map<string, Array<{ [k: string]: JsonValue }>>();
  // The text windows a Live record kept open (settleLiveHold): the text streamed
  // since the record, which is all the window would hold had it closed there,
  // and whether the record's shape alone suggested Live.
  const heldByLiveRecord = new Map<string, { turnId: string; since: string; shapeOnly: boolean }>();
  const heldByStateRecord = new Map<string, string>();
  // Per Interactions response (interactionId): what the facet maps of the
  // response's last event, when that event was a close (interactionsClose);
  // no entry after any other event of the response (a chunk, a media delta,
  // a finished function call). ADK's Interactions converter closes a streamed
  // response at `interaction.completed` and then again when the stream ends,
  // each time with every part so far (models/interactions_utils.js), and a
  // `completed` status update can close it once more. A close that
  // maps to exactly what the response's previous event mapped to, its `id`
  // and `timestamp` aside, is that repeat: §8.0 item 3 drops it, and since
  // nothing of it differs from what the facet already mapped, push() emits
  // nothing for it (no second rendering, and no new turn after a success
  // close). Any mapped difference (more text, other parts, usage, a state
  // change) is a new close and maps as before. The map lives as long as the
  // normalizer (one per `runAsync()` call) and keeps one entry per response,
  // media included.
  const lastInteractionsEvent = new Map<string, string>();
  // Per turn and role: the transcription chunks streamed so far (see driveAdkTopLevel).
  const streamedTranscription = new Map<string, string>();
  // Per turn: the modelVersion last carried (see driveAdkTopLevel).
  const carriedModelVersion = new Map<string, string>();
  // Per turn: the Live usage reports' modality details, one entry per report.
  const usageDetailsByTurn = new Map<string, JsonValue[]>();
  const openTurns = new Set<string>();
  const closedTurns = new Set<string>();
  // Per-turn usageMetadata accumulator (2026-07-13, echo-gemini35 live-capture
  // finding): ADK usageMetadata is PER-LLM-CALL and one ADK turn spans EVERY
  // round of the invocation (turnKey = invocationId) — reading only the
  // closing event's usageMetadata dropped every intermediate round's tokens
  // (the live tool round's promptTokenCount/candidatesTokenCount AND its
  // thoughtsTokenCount vanished from turn.done; census Rule 1 caught the
  // transforms-registered thoughtsTokenCount target never landing). Summed
  // over the turn's NON-PARTIAL events only: the partial:true stream and its
  // partial:false aggregate re-send carry the SAME per-round usage (§8.3's
  // double-render quirk applies to usage too), so only non-partial
  // events are read, and countReport counts each call once among them.
  const usageByTurn = new Map<string, NonNullable<AdkEvent["usageMetadata"]>>();
  // The usage reports summed into usageByTurn, in order, and per source the slot
  // of one its model call can still replace (countReport).
  const usageReportsByTurn = new Map<string, Array<NonNullable<AdkEvent["usageMetadata"]>>>();
  const openCallReport = new Map<string, CallReport>();
  // Per turn, the sources whose current model call has streamed a chunk with a
  // finishReason.
  const streamEnded = new Set<string>();
  // Per turn, the sources that streamed text or thinking no finished event has
  // repeated yet.
  const heldText = new Set<string>();
  // Per-turn HITL asks emitted by the two `actions.requested*` arms (audit
  // M26) — populated in emission order by `trackPendingAsk` inside
  // `driveAdkTopLevel`. Consulted ONLY by `maybeCloseTurn`'s REAL close path
  // (the is_final_response aggregate); the `flush()` truncation path never
  // reads it — see the comment there.
  const pendingAsks = new Map<string, AgPausedAsk[]>();
  // Pause-family bookkeeping (item 26): reserved-call ids already asked, and the
  // original tool-call ids their asks cover, per turn.
  const reserved: ReservedAskState = { asked: new Set(), originalsByTurn: new Map(), unshown: new Set(), cards: new Map() };
  // Host obligation 4 (opt-in): a success close stashed until the sentinel, and
  // the non-HITL long-running calls still unanswered, per turn.
  const deferredClose = new Map<string, AdkEvent>();
  // Per turn: a final response of a pausing agent (the author of a pending
  // ask's event) arrived while that ask was pending, one of item 26's pause
  // signals. A final stashed before any ask is not one, and neither is another
  // agent's final, which only follows the signal.
  const finalWhileAsking = new Set<string>();
  const askingAuthors = new Map<string, Set<string | undefined>>();
  const finalOfPausingAgent = (turnId: string, event: AdkEvent): boolean =>
    (pendingAsks.get(turnId)?.length ?? 0) > 0 && askingAuthors.get(turnId)?.has(event.author) === true;
  // Live barge-ins (`interrupted: true`, ADK's live aggregator) awaiting their
  // close. An interrupt on a PARTIAL text event is followed by ADK's full-text
  // aggregate of the same model turn (utils/live_connection_utils.js:175-178),
  // so the close waits for the next non-partial event of the turn, or for
  // flush() / host completion.
  const interruptPending = new Set<string>();
  // Live generations. One live session is one ADK invocation, so one turn key
  // spans every model generation of the session. ADK delivers a barge-in's
  // flag FIRST, then the interrupted generation's own usageMetadata and
  // turnComplete, then the reply generation (a gemini-3.8-live capture
  // `live-bargein-gemini38live`). So an interrupted generation closes on its own
  // turnComplete (closeInterrupted), and the next generation after a barge-in
  // opens a new turn, `<turn>_g<n>`, instead of landing in the closed one.
  const generationOf = new Map<string, number>();
  const interruptClosed = new Set<string>();
  // Per turn key: whether the previous event carried both turnComplete and
  // interrupted, the message after which ADK re-yields a bare {interrupted}.
  const previousBothFlags = new Map<string, boolean>();
  // Per source, the error its previous event carried, and the failures a remote agent's events reported (repeatsError).
  const previousError = new Map<string, { error: string | undefined; closing: boolean }>();
  const relayedErrors = new Set<string>();
  // Per source, what it has streamed since ADK's last closing event for it, in whichever turn: agents side by side share a
  // turn, so the turn's own window holds the texts of all of them. And whether the current event only closes that stream.
  const ownStream = new Map<string, { text: string; thoughts: string; signatures: readonly string[] }>();
  // Per run, the sources that have given a text, streamed or whole.
  const speakers = new Map<string, Set<string>>();
  let closesOwnStream = false;
  // When another source has given a text in the run, what this one has streamed itself: the turn's window can hold the other's
  // text, so it can't tell what the event repeats. Empty when the event repeats none of it.
  let streamedBeside: string | undefined;
  // The signatures of the thoughts that the current event repeats, when it does: only a further one is new.
  let repeatedThoughts: readonly string[] | undefined;
  // Turns a final response or an error closed on arrival (a success only
  // without the host-completion event). An interruption that follows such a
  // close interrupts the next generation, not the closed one (SPEC §8.0 item 17).
  const closedOnArrival = new Set<string>();
  // The open turns that have had the `error` event about something the package does
  // not know in an ADK event (see unknown-native.ts), which each turn has at
  // most once, and whether one was emitted since the last turn opened, for an
  // event outside an open turn. A turn leaves the set when it closes, however it
  // closes, so the set does not grow with the session.
  const unknownSignalled = new Set<string>();
  let unknownSignalledOutside = false;
  // Per turn, the text its last streamed call gave, and that call's source.
  const lastStreamed = new Map<string, { source: string; text: string }>();
  // Per turn, the thoughts it streamed.
  const streamedThoughts = new Map<string, string>();
  // Per turn, how much of its open text window came before the last image, file
  // or code (isMediaInStream).
  const windowAtMedia = new Map<string, number>();
  // Turns whose last function response has no model output after it yet. On
  // the Live path the model always answers a tool result with a reply
  // generation, and ADK can yield the call generation's turnComplete between
  // the response and that reply (a gemini-3.8-live capture,
  // `live-tool-gemini38live`), so that turnComplete does not end the turn.
  const awaitingReply = new Set<string>();
  // Turns whose pause ended (isAdkPauseEnd with an ask pending): their paused
  // close waits for the invocation's end (maybeCloseTurn).
  const pauseEnded = new Set<string>();
  const pendingLongRunning = new Map<string, Set<string>>();
  const assembledToolCalls = new Set<string>(); // FC dedup across partial/aggregate (Task 3)
  const answeredToolCalls = new Set<string>(); // calls whose result this invoke has sent (INV-BLOCK)
  // Null-id call mint state (audit M47) — per-invoke ordinal counter + the
  // content/name correlation maps; lives exactly as long as this Normalizer
  // instance (one invoke, per §8.0's lifetime rule).
  // Per-turn, per-kind block ordinals (INV-BLOCK); lives as long as the invoke.
  const blockIds: BlockIdMint = new Map();
  // The last texts that were replaced, with what stands in for each.
  const failures: FailureRules = { known: new Map() };
  const toolCallMint: ToolCallMintState = {
    nextOrdinal: 0,
    openWindowCounts: new Map<string, Map<string, number>>(),
    pendingIdsByName: new Map<string, string[]>(),
  };

  function ensureOpen(turnId: string): string {
    const messageId = `msg_${turnId}`;
    if (!openTurns.has(turnId)) {
      openTurns.add(turnId);
      unknownSignalledOutside = false;
      a.openTurn(turnId, threadId);
      a.openMessage({ id: messageId, role: "assistant", turnId, threadId });
    }
    return messageId;
  }

  /** Count one model event's usage report. In SSE, ADK can split one model call
   *  into several `partial: false` events (its text, then its function call, and
   *  to 2.6.0 a report with no content after the tool's response), and each
   *  holds the call's usage so far. So a report replaces its source's previous
   *  one when all of this shows one call (CallReport):
   *  - the previous event left the call unfinished: neither it nor a chunk before
   *    it had a finishReason, and it is not text followed by text, which ADK
   *    never makes of one call; or, with no chunk between them, this event has
   *    no content and follows the call's function call or media, or it is the
   *    text that was already streaming when the previous event came;
   *  - both have the same prompt count (the initial one, where Gemini reports a
   *    later prompt too), and the output count has not gone down.
   *  Only with host completion: without it a turn closes at its first finished
   *  reply and lacks the calls after it, so joining could only lower a total that
   *  is short already. Every report then counts, as before.
   *  A call that ends with no content reports twice too (emptyEnd).
   *  Anything else counts on its own. An event ADK's A2A relay forwards has no
   *  finishReason and is never split, so it replaces none and is replaced by none. */
  function countReport(event: AdkEvent, usage: NonNullable<AdkEvent["usageMetadata"]>, turnId: string): void {
    const source = JSON.stringify([turnId, eventSource(event)]);
    const reports = usageReportsByTurn.get(turnId) ?? [];
    usageReportsByTurn.set(turnId, reports);
    const slotBefore = openCallReport.get(source);
    const parts = event.content?.parts ?? [];
    const kind = parts.length === 0 ? "none" : parts.every((part) => typeof part.text === "string") ? "text" : "other";
    // A relayed event's usageMetadata can be of any type.
    const initial: unknown = typeof usage === "object" ? Reflect.get(usage, "initialPromptTokenCount") : undefined;
    const report: Omit<CallReport, "slot"> = {
      turnId,
      kind,
      prompt: typeof initial === "number" ? initial : usage.promptTokenCount,
      output: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
      unfinished: event.partial === false && kind !== "none" && event.finishReason === undefined && !streamEnded.has(source),
      split: event.partial === false && !isRelayedEvent(event),
      emptyEnd: event.partial === undefined && kind === "none" && event.finishReason !== undefined && !isRelayedEvent(event) ? endKey(event) : undefined,
      holdsText: kind !== "text" && heldText.has(source),
      chunksSince: false,
    };
    streamEnded.delete(source);
    if (kind === "text") heldText.delete(source);
    const closes = slotBefore?.emptyEnd !== undefined && slotBefore.turnId === turnId && !slotBefore.chunksSince && report.split && slotBefore.emptyEnd === endKey(event);
    const sameCall = hostCompletion && slotBefore !== undefined && (closes || continuesCall(slotBefore, report));
    const slot = sameCall ? slotBefore.slot : reports.length;
    reports[slot] = usage;
    let sum: NonNullable<AdkEvent["usageMetadata"]> | undefined;
    for (const each of reports) sum = accumulateUsage(sum, each);
    if (sum !== undefined) usageByTurn.set(turnId, sum);
    openCallReport.set(source, { ...report, slot });
  }

  /** A streamed chunk of a source: one with a finishReason ends its call's stream. */
  function noteChunk(event: AdkEvent, turnId: string): void {
    const source = JSON.stringify([turnId, eventSource(event)]);
    if (event.finishReason !== undefined) streamEnded.add(source);
    if ((event.content?.parts ?? []).some((part) => typeof part.text === "string" && part.text !== "")) heldText.add(source);
    const open = openCallReport.get(source);
    if (open !== undefined) open.chunksSince = true;
  }

  function maybeCloseTurn(
    event: AdkEvent,
    turnId: string,
    messageId: string,
    isPartial: boolean
  ): void {
    if (isPartial) noteChunk(event, turnId);
    if (isPartial || closedTurns.has(turnId)) return;
    // Every non-partial event contributes its per-round usage to the turn's
    // accumulator — including functionCall rounds, which never close the
    // turn themselves (see the usageByTurn doc above).
    if (event.usageMetadata !== undefined) countReport(event, event.usageMetadata, turnId);
    const parts = event.content?.parts ?? [];
    const hasFunctionCall = parts.some((p) => p.functionCall !== undefined);
    const interrupted = event.interrupted === true || interruptPending.has(turnId);
    // ── The pause close (R&D item 6, step 1) ──
    // SPEC §7 "the pause is the turn outcome" (SPEC.md:896): while an ask is
    // pending, the event with which ADK ENDS the pause (isAdkPauseEnd) closes
    // the turn `paused` from push(), with finishReason "paused". This runs
    // before the functionCall early-return, because the confirmation-request
    // event carries a (reserved) call. Items 12/18 now close on the real wire;
    // before, their close never fired and the turn flushed as an abort.
    const pending = pendingAsks.get(turnId);
    if (!interrupted && pending !== undefined && pending.length > 0 && isAdkPauseEnd(event)) {
      // The paused close waits for the invocation's end (SPEC §8.0 item 26).
      // ADK ends the invocation at a confirmation but not at a credential
      // request or a request-input call, so an ADK event can follow the pause
      // end in the same invocation and carry state and content: the model run
      // again when its stream ended with a usage-only chunk
      // (agents/llm_agent.js:458), an after-agent callback, the next sub-agent
      // of a SequentialAgent root. The close comes on the host-completion
      // event (hostComplete()) or from flush(), which closes a turn whose pause
      // end it saw (pauseEnded) as paused.
      pauseEnded.add(turnId);
      return;
    }
    const hasCompletion =
      event.turnComplete === true ||
      event.finishReason !== undefined ||
      event.errorCode !== undefined;
    // is_final_response: a non-partial event with no pending function call and not interrupted.
    if (hasFunctionCall || interrupted || !hasCompletion) return;
    // A bare Live turnComplete between a function response and the model's
    // reply ends the call generation, not the turn (see awaitingReply).
    if (event.finishReason === undefined && event.errorCode === undefined && awaitingReply.has(turnId)) return;
    // The error-close predicate, spelled ONCE: both errorCode AND errorMessage
    // present ⇒ turn.error (values captured here so the close below needs no
    // re-narrowing).
    // Looser than isErrorCode on purpose: any code that is not undefined still
    // closes the turn as an error. One that is no code for the message gives the
    // fixed statement and no code. A relay failure keeps its code, and its
    // message is its statement.
    const errorClose = errorCloseOf(event);
    // ── The nodeInfo gate (R&D item 6, step 1) ──
    // ADK's final-response rule is PER AGENT. On a Workflow invoke a node's
    // final text (nodeInfo present) is mid-invocation: closing the invocation
    // turn on it put the workflow's later events after the terminal and parked
    // reduce() (INV-MSG, SPEC.md:745/:757). So an event carrying nodeInfo never
    // closes the turn as success. It is a per-EVENT test, never a latch
    // (NodeTool puts nodeInfo into plain runs too). Error closes stay
    // immediate. A completed workflow closes success only on the host-completion
    // event (the `hostCompletion` opt-in, §8.0 host obligation 4); without it,
    // it flushes turn.abort.
    if (errorClose === undefined && event.nodeInfo !== undefined) return;
    // Host obligation 4 (opt-in): a success close waits for the
    // host-completion event, because the run may not be over (a
    // SequentialAgent's next agent, after-agent callback content). A close
    // while an ask is pending waits on every host (item 26: the invocation's
    // end, the host-completion event or flush()), because the model may run
    // again after a pause. The final response is stashed and closed unchanged,
    // so a stream ending here is byte-identical. Error closes stay immediate.
    if (errorClose === undefined && (hostCompletion || (pendingAsks.get(turnId)?.length ?? 0) > 0)) {
      deferredClose.set(turnId, event);
      if (finalOfPausingAgent(turnId, event)) finalWhileAsking.add(turnId);
      return;
    }
    // No ask is pending here, so a close without an error is a success. ADK can go on after either.
    closedOnArrival.add(turnId);
    closeOnFinalResponse(event, turnId, messageId, errorClose);
  }

  /** The paused close at the invocation's end. A final response stashed while
   *  the asks were pending closes as it would have on arrival (paused, with its
   *  safety and lossy-finish carries); otherwise a plain paused close. */
  function closePaused(turnId: string, messageId: string, asks: AgPausedAsk[]): void {
    const stashed = deferredClose.get(turnId);
    if (stashed !== undefined) {
      closeOnFinalResponse(stashed, turnId, messageId, undefined);
      return;
    }
    markClosed(turnId);
    const usage = usageOf(turnId);
    a.closeMessage(messageId);
    a.closeTurnDone(turnId, {
      outcome: { type: "paused", asks },
      finishReason: "paused",
      ...(usage !== undefined ? { usage } : {}),
    });
  }

  function markClosed(turnId: string): void {
    closedTurns.add(turnId);
    unknownSignalled.delete(turnId);
  }

  /** Say on the wire that something of an event was left out, for its type or
   *  because the package does not know it:
   *  once per turn, and for an event that opens none, once until the next turn. */
  function noteUnknown(event: AdkEvent, turnId: string | undefined, leftOut: boolean): void {
    const open = turnId !== undefined && !closedTurns.has(turnId);
    if (open ? unknownSignalled.has(turnId) : unknownSignalledOutside) return;
    if (!leftOut && !holdsUnknownNative(event)) return;
    unknownSignalledOutside = true;
    if (open) unknownSignalled.add(turnId);
    emitUnknownNative(a, turnId);
  }

  /** The close on a final response: lossy-finish metadata, message.end, then
   *  turn.error or turn.done (paused when asks are pending, else success). */
  function closeOnFinalResponse(
    event: AdkEvent,
    turnId: string,
    messageId: string,
    errorClose: { code?: string; message: string } | undefined,
  ): void {
    markClosed(turnId);
    const nativeFinish = event.finishReason ?? event.errorCode;
    const finish = resolveFinishReason(nativeFinish);
    const nativeText = wireText(nativeFinish);
    const rawFinish = nativeText === undefined ? undefined : publicErrorText(nativeText);
    // Lossy finish mappings (resolveFinishReason's lossy arms) land the wire
    // string as `message.metadata` before the message seals — the SAME
    // channel + key the vercel-ai facet uses for this datum
    // (`rawFinishReason`, finish-step metadata), so consumers probe one
    // channel across facets. Keyed by the TRUE wire field: an errorCode-only
    // soft close (Gemini block reason, no errorMessage) rides
    // `rawErrorCode`, never fabricated as a finishReason. Lossy-only (unlike
    // vercel-ai's unconditional carry) so no recorded cassette — all STOP
    // closes — gains noise. Runs exactly once per turn (real-close path,
    // closedTurns-guarded), never on partials; the error-close path skips it
    // (closeTurnError carries the wire errorCode verbatim in `code`).
    if (errorClose === undefined && rawFinish !== undefined && finish.lossy) {
      a.emit({
        type: "message.metadata",
        messageId,
        metadata: {
          [event.finishReason !== undefined ? "rawFinishReason" : "rawErrorCode"]: rawFinish,
        },
      });
    }
    a.closeMessage(messageId);
    // The turn's accrued usage rides its terminal on both closes (SPEC §4:
    // turn.error.usage mirrors turn.done), as the host-error close does.
    const usage = usageOf(turnId, event.usageMetadata);
    if (errorClose !== undefined) {
      a.closeTurnError(turnId, {
        message: errorClose.message,
        ...(errorClose.code !== undefined ? { code: errorClose.code } : {}),
        ...(usage !== undefined ? { usage } : {}),
      });
    } else {
      const safety = mapBlockedSafety(event.safetyRatings);
      // A turn with pending HITL asks (requestedAuthConfigs /
      // requestedToolConfirmations / adk_request_input, tracked by
      // `trackPendingAsk` above) closes PAUSED, not success: the asks are real,
      // unresolved requests the turn is parked on, never a fabricated success
      // (audit M26 / SPEC §8 items 12 + 18). A paused close carries
      // finishReason "paused" (the HITL value, R&D item 6 step 1), the same as
      // the pause-end close above.
      const asks = pendingAsks.get(turnId);
      const paused = asks !== undefined && asks.length > 0;
      a.closeTurnDone(turnId, {
        outcome: paused ? { type: "paused", asks } : { type: "success" },
        finishReason: paused ? "paused" : finish.value,
        // draft.4 (SPEC.md:941, §10 item 23): a lossy mapping carries the
        // native value verbatim in turn.done.finishReasonRaw. That is the value
        // finishReason was mapped from: the wire finishReason, or for an
        // errorCode-only soft close the errorCode. A paused close's "paused" is
        // not a fallback, so it takes no companion. message.metadata's
        // rawFinishReason/rawErrorCode carry stays for one cohort.
        ...(!paused && rawFinish !== undefined && finish.lossy ? { finishReasonRaw: rawFinish } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(safety !== undefined ? { safety } : {}),
      });
    }
  }

  /** Host obligation 4 bookkeeping: a call named in longRunningToolIds is
   *  pending until its functionResponse arrives. */
  function trackLongRunning(event: AdkEvent, turnId: string): void {
    const longRunningIds = event.longRunningToolIds ?? [];
    const pending = pendingLongRunning.get(turnId) ?? new Set<string>();
    for (const part of event.content?.parts ?? []) {
      const callId = stringMember(part.functionCall, "id");
      if (callId !== undefined && longRunningIds.includes(callId)) pending.add(callId);
      const responseId = stringMember(part.functionResponse, "id");
      if (responseId !== undefined) pending.delete(responseId);
    }
    pendingLongRunning.set(turnId, pending);
  }

  /** The host-completion event (SPEC §8.0 host obligation 4): the run returned
   *  normally. Each still-open turn closes from push(): paused when an ask is
   *  pending; left to flush() when a non-HITL long-running call is unanswered;
   *  otherwise success (the stashed final response's close, or a plain success
   *  close with the accumulated usage when the run ended on a non-final event,
   *  e.g. a completed Workflow). */
  function hostComplete(): void {
    for (const turnId of openTurns) {
      if (closedTurns.has(turnId)) continue;
      if (interruptPending.has(turnId)) {
        closeInterrupted(turnId);
        continue;
      }
      const messageId = `msg_${turnId}`;
      const asks = pendingAsks.get(turnId);
      if (asks !== undefined && asks.length > 0) {
        closePaused(turnId, messageId, asks);
        continue;
      }
      if ((pendingLongRunning.get(turnId)?.size ?? 0) > 0) continue;
      const stashed = deferredClose.get(turnId);
      if (stashed !== undefined) {
        closeOnFinalResponse(stashed, turnId, messageId, undefined);
        continue;
      }
      markClosed(turnId);
      const usage = usageOf(turnId);
      a.closeMessage(messageId);
      a.closeTurnDone(turnId, {
        outcome: { type: "success" },
        finishReason: "stop",
        ...(usage !== undefined ? { usage } : {}),
      });
    }
  }

  /** Host obligation 1: close every still-open turn, innermost first, as
   *  turn.error with the sentinel's code and message (and its usage, else the
   *  turn's accumulated usage). A success close stashed for the host-completion
   *  signal never fires, since the turn is now closed: the run did not
   *  complete. With no turn open, a fresh terminal turn carries the error, so
   *  it is never start-less. */
  let hostErrorTurns = 0;
  function hostError(hostErr: AdkHostError): void {
    const err: AdkHostError = { ...hostErr, code: publicErrorText(hostErr.code), message: failures.known.get(hostErr.message) ?? publicErrorText(hostErr.message) };
    let closed = 0;
    for (const turnId of [...openTurns].reverse()) {
      if (closedTurns.has(turnId)) continue;
      markClosed(turnId);
      const usage = err.usage ?? usageOf(turnId);
      a.closeMessage(`msg_${turnId}`);
      a.closeTurnError(turnId, { message: err.message, code: err.code, ...(usage !== undefined ? { usage } : {}) });
      closed++;
    }
    if (closed > 0) return;
    const turnId = `turn_${invokeStem}_host_error_${hostErrorTurns++}`;
    const messageId = ensureOpen(turnId);
    markClosed(turnId);
    a.closeMessage(messageId);
    a.closeTurnError(turnId, {
      message: err.message,
      code: err.code,
      ...(err.usage !== undefined ? { usage: err.usage } : {}),
    });
  }

  /** Whether an event is a relayed A2A Message in the user role: its
   *  `a2a:response` record is a message whose role is "user". It is text a
   *  remote A2A peer sent as a user turn, which ADK's RemoteA2AAgent yields
   *  among the agent's own relayed events (esm dist
   *  a2a/event_converter_utils.js messageToAdkEvent, authored "user" at
   *  @google/adk 2.4.0 and as the agent from 2.5.0). The record is read, not
   *  the content, so a Message with no parts (ADK builds no content for it) is
   *  recognised too. */
  function isRelayedUserMessage(event: AdkEvent): boolean {
    const metadata: unknown = event.customMetadata;
    if (!isJsonObject(metadata)) return false;
    const response: unknown = metadata["a2a:response"];
    return isJsonObject(response) && response["kind"] === "message" && response["role"] === "user";
  }

  /** Settles the hold a state record put on the turn's window (see
   *  `heldByStateRecord`): a later record of the same source keeps it; any
   *  other event lifts it, and one of another source or without a partial
   *  flag closes the window first. */
  function settleStateRecordHold(turnId: string, event: AdkEvent, stateRecord: boolean): void {
    const held = heldByStateRecord.get(turnId);
    if (held === undefined) return;
    const sameSource = held === eventSource(event);
    if (stateRecord && sameSource) return;
    heldByStateRecord.delete(turnId);
    if (!sameSource || event.partial === undefined) {
      streamedText.delete(turnId);
      windowAtMedia.delete(turnId);
    }
  }

  /** A turn's usage, read as Live's when its reports are. */
  function usageOf(turnId: string, fallback?: AdkEvent["usageMetadata"]): AgUsage | undefined {
    return mapUsage(usageByTurn.get(turnId) ?? fallback, liveSession && liveReportsOnly.get(turnId) === true);
  }

  /** A window a Live record kept open is for ADK's repeat of the text it holds.
   *  A full text that is no such repeat closes it first, at the record, so that
   *  text is read as if the record had ended its message. */
  function settleLiveHold(turnId: string, event: AdkEvent, parts: readonly AdkPart[], skipped: ReadonlySet<number>): void {
    if (event.partial === true) return;
    const text = parts
      .filter((p, idx) => !skipped.has(idx) && p.thought !== true && p.functionCall === undefined && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("");
    if (text.length === 0) return;
    for (const [key, held] of [...heldByLiveRecord]) {
      if (held.turnId !== turnId) continue;
      heldByLiveRecord.delete(key);
      const streamed = streamedText.get(key) ?? "";
      const repeats = streamed.startsWith(text) || streamed.endsWith(text) || text.startsWith(streamed);
      if (repeats && (!held.shapeOnly || isLiveRepeatShape(event))) continue;
      windowAtMedia.delete(key);
      if (held.since.length > 0) streamedText.set(key, held.since);
      else streamedText.delete(key);
    }
  }

  function drive(event: AdkEvent, relayEchoOmitted: number, leftOut: boolean): void {
    const limit = readLimit();
    const turnId = liveTurnFor(event, relayEchoOmitted > 0);
    // ADK re-yields a bare `{interrupted}` after a message that carried both
    // turnComplete and interrupted (utils/live_connection_utils.js, @google/adk
    // 2.1.0). For a generation the barge-in already closed, it adds nothing:
    // no new turn and no second terminal, so the facet emits nothing for it
    // (liveTurnFor returns undefined).
    if (turnId === undefined) {
      noteUnknown(event, undefined, leftOut);
      return;
    }
    if (isLiveEvidence(event)) liveSession = true;
    const received = event;
    if (repeatedThoughts !== undefined) event = withoutThoughts(event, repeatedThoughts);
    // What follows a finished turn without opening the next one adds no block
    // to it: its metadata is carried beside the turn (driveAdkTopLevel).
    if (closedOnArrival.has(turnId)) event = withoutContent(event);
    if (!openTurns.has(turnId) && /_g\d+$/.test(turnId) && isErrorAlone(event)) {
      // The run failed after a turn that ended: the next turn holds that
      // error, and no message.
      openTurns.add(turnId);
      markClosed(turnId);
      closedOnArrival.add(turnId);
      noteShownError(event);
      a.openTurn(turnId, threadId);
      noteUnknown(received, turnId, leftOut);
      a.closeTurnError(turnId, errorCloseOf(event) ?? { message: UNCODED_ERROR_STATEMENT });
      return;
    }
    const messageId = ensureOpen(turnId);
    // A relayed repeat of the forwarded request whose parts push() removed:
    // one content-free marker, after the opening of the turn the event maps
    // into.
    if (relayEchoOmitted > 0) a.emitExt("google", "relay-echo-omitted", { parts: relayEchoOmitted });
    const parts = event.content?.parts ?? [];
    const progress = relayedProgress(event);
    const isPartial = event.partial === true;
    // ADK renders an object `output` as the same event's text part, byte-equal
    // to JSON.stringify(output) (workflow/base_node.js toContent → valueToText).
    // When the node-data reduction changed that output, the rendering would
    // repeat what the reduction removed, so that one part is skipped here and
    // in the aggregate below. Nothing else matches: not a string output, not
    // a substring, not model text.
    const renderedOutput = changedOutputRendering(event.output);
    const skipped = new Set<number>();
    if (renderedOutput !== undefined)
      parts.forEach((p, idx) => {
        if (p.thought !== true && typeof p.text === "string" && p.text === renderedOutput) skipped.add(idx);
      });

    // STREAMED-text citations carrier (audit M22): groundingMetadata is
    // EVENT-level, not per-part. A Gemini grounding response carries the full
    // grounded answer in a single (non-thought, non-function-call) text part, so
    // the FIRST such part in this event's `parts[]` is the citation carrier for
    // ALL of this event's groundingSupports segments — attached at that one
    // part's text.end below (never a per-segment supplement block).
    const citations = mapGroundingCitations(event.groundingMetadata);
    const citedPartIndex =
      citations !== undefined
        ? parts.findIndex(
            (p, idx) => !skipped.has(idx) && p.thought !== true && p.functionCall === undefined && typeof p.text === "string",
          )
        : -1;

    // Review finding c-i/c-ii: resolve null-id functionResponse correlation
    // for the WHOLE event up front, in array order, BEFORE any tool.done is
    // emitted — Gemini's parallel-call convention is that a batch of results
    // mirrors its calls' array position (the same rationale `providerCallIndex`
    // records at mint time, §8 item 2). Doing this as one event-scoped pass
    // (rather than resolving inline as each part streams past) is what makes a
    // multi-response event's positional pairing an explicit, testable
    // guarantee instead of an accident of loop order. A lone response in its
    // own event is the degenerate one-element case of the same pass.
    const nullIdResponseIds = new Map<number, string | undefined>();
    parts.forEach((part, idx) => {
      const fr = part.functionResponse;
      // A JSON-null arm is carried by driveAdkPart; never dereference it here.
      if (fr === undefined || !isJsonObject(fr)) return;
      if (fr.id != null && fr.id.length > 0) return; // real id — resolved directly, not via this map
      nullIdResponseIds.set(idx, consumeMintedCallId(toolCallMint, turnId, fr.name));
    });
    // A response that matches no call is carried whole (driveAdkPart), so
    // nothing in it is left out.
    const unmatched = (idx: number) => nullIdResponseIds.has(idx) && nullIdResponseIds.get(idx) === undefined;
    noteUnknown(
      parts.some((_, idx) => unmatched(idx))
        ? { ...received, content: { ...received.content, parts: parts.map((p, idx) => (unmatched(idx) ? { ...p, functionResponse: undefined } : p)) } }
        : received,
      turnId,
      leftOut,
    );

    // A state record and nothing else (no content, no partial flag): it holds
    // the window it follows. The event after a record settles that hold first.
    const stateRecord = stateRecordOnly(event);
    settleStateRecordHold(turnId, event, stateRecord);
    settleLiveHold(turnId, event, parts, skipped);

    // §8.3 — verbatim port of the legacy suppression, with e.push(...) → a.<primitive>.
    // A relayed user Message is the peer's own text, never the aggregate
    // resend of the text the turn streamed: it is not read against the
    // window and does not close it as an aggregate, so the window stays open
    // for the agent's own aggregate. (ADK yields such a Message only as
    // partial:false; a partial one is read as before.)
    // ADK's aggregate that repeats its artifact's chunks exactly as ADK
    // aggregated them (adkAggregation) renders nothing.
    const mirrorKey = isPartial ? undefined : mirroredAggregate(event, parts, skipped);
    const mirrorText = mirrorKey !== undefined ? adkAggregation.get(mirrorKey)?.text : undefined;
    const alreadyStreamed = mirrorText ?? (!isPartial && isRelayedUserMessage(event) ? "" : (streamedText.get(turnId) ?? ""));
    const isAggregate = !isPartial && (alreadyStreamed.length > 0 || streamedBeside !== undefined);
    const aggregateText = isAggregate
      ? parts
          .filter(
            (p, idx) => !skipped.has(idx) && p.thought !== true && p.functionCall === undefined && typeof p.text === "string",
          )
          .map((p) => p.text ?? "")
          .join("")
      : "";
    const base = mirrorText ?? streamedBeside ?? repeatBase(turnId, alreadyStreamed, aggregateText);
    const suppressAggregateText =
      isAggregate && aggregateText.length > 0 && base.startsWith(aggregateText);
    let residualTail =
      isAggregate && !suppressAggregateText ? aggregateText.slice(base.length) : "";
    let accumulated = alreadyStreamed;

    // One agent's reply. What a relay of ADK's forwards has streams of its own.
    const replyKey = isRelayedEvent(event) ? undefined : JSON.stringify([turnId, event.author ?? null, event.branch ?? null]);
    parts.forEach((part, index) => {
      if (skipped.has(index)) return;
      const isAggregateText =
        isAggregate &&
        part.thought !== true &&
        part.functionCall === undefined &&
        typeof part.text === "string";
      if (isAggregateText) {
        if (suppressAggregateText) {
          // NOTE: fully-suppressed aggregate — this event emits NO text.end at all
          // for this part; its text.end already fired on an earlier PARTIAL event.
          // Gemini grounding metadata is not documented to land on an intermediate
          // partial, so this combination is believed unreachable; if it occurs,
          // citations are dropped rather than force-attached to the wrong
          // (already-sealed) block.
          accumulated += part.text ?? "";
          return;
        }
        if (residualTail.length > 0) {
          const id = mintBlockId(blockIds, "text");
          a.textStart(id, messageId);
          a.textDelta(id, messageId, residualTail);
          a.textEnd(id, messageId, index === citedPartIndex && citations !== undefined ? { citations } : undefined);
          residualTail = "";
        }
        accumulated += part.text ?? "";
        return;
      }
      if (replyKey !== undefined && sentInPieces.isRepeat(replyKey, part, isPartial)) return;
      const contributed = driveAdkPart(
        a,
        part,
        index,
        event,
        messageId,
        turnId,
        isPartial,
        limit,
        assembledToolCalls,
        answeredToolCalls,
        reserved.cards,
        toolCallMint,
        nullIdResponseIds,
        blockIds,
        progress,
        index === citedPartIndex ? citations : undefined
      );
      if (isPartial) accumulated += contributed;
    });

    if (isPartial) {
      streamedText.set(turnId, accumulated);
      if (accumulated !== "") lastStreamed.set(turnId, { source: eventSource(event), text: accumulated });
      const thoughts = parts.filter((p) => p.thought === true && typeof p.text === "string").map((p) => p.text ?? "").join("");
      if (thoughts !== "") streamedThoughts.set(turnId, (streamedThoughts.get(turnId) ?? "") + thoughts);
      const held = heldByLiveRecord.get(turnId);
      if (held !== undefined) held.since += accumulated.slice(alreadyStreamed.length);
      streamedSource.set(turnId, eventSource(event));
    } else if (stateRecord && isAggregate && streamedSource.get(turnId) === eventSource(event)) {
      heldByStateRecord.set(turnId, eventSource(event));
    } else if (isAggregate && isLiveRecord(event, parts)) {
      heldByLiveRecord.set(turnId, { turnId, since: "", shapeOnly: heldByLiveRecord.get(turnId)?.shapeOnly === true || isBareUsageReport(event) || isOfConnection(event) });
    } else if (isMediaInStream(event) && (!isAggregate || streamedSource.get(turnId) === eventSource(event))) {
      windowAtMedia.set(turnId, alreadyStreamed.length);
    } else if (isAggregate) {
      streamedText.delete(turnId);
      windowAtMedia.delete(turnId);
      heldByLiveRecord.delete(turnId);
    }
    if (mirrorKey !== undefined) adkAggregation.delete(mirrorKey);
    trackAdkAggregation(event, parts, skipped);

    // Round-3 review finding (regression on finding b): the resend window's
    // lifecycle is scoped PER CONTENT KEY, never per turn. `mintNullIdCallId`
    // (see the `ToolCallMintState` doc above) already clears each null-id
    // call's own contentKey entry as it's consumed while processing this
    // event's parts, above. There is deliberately NO blanket
    // `openWindowCounts.delete(turnId)` here anymore: that used to wipe the
    // WHOLE turn's window map on ANY non-partial event, including one that
    // carries no null-id calls for the still-open content key at all (a
    // different tool's real-id call, a text aggregate) — which silently
    // dropped a still-in-flight window and made its true aggregate resend
    // re-mint+re-emit a duplicate tool.start. Entries for windows whose
    // aggregate never arrives simply die with the invoke's closure — bounded,
    // per-invoke.

    if (!isPartial) trackLongRunning(event, turnId);
    const asksBefore = pendingAsks.get(turnId)?.length ?? 0;
    driveAdkTopLevel(a, event, messageId, turnId, pendingAsks, reserved, streamedTranscription, closedTurns.has(turnId), closedOnArrival.has(turnId), carriedModelVersion, limit, (box) => replyKey !== undefined && sentInPieces.isShown(replyKey, box, isPartial)); // standalone/content arms (Tasks 4–5)
    if (replyKey !== undefined && !isPartial && (event.finishReason !== undefined || parts.some((p) => typeof p.text === "string" || p.functionResponse !== undefined))) sentInPieces.delete(replyKey);
    if ((pendingAsks.get(turnId)?.length ?? 0) > asksBefore) {
      const authors = askingAuthors.get(turnId) ?? new Set<string | undefined>();
      authors.add(event.author);
      askingAuthors.set(turnId, authors);
    }
    // A turn gets ONE terminal: an interrupt on a turn that already closed
    // adds none. liveTurnFor sends an interrupt after an interrupt close or a
    // success close to the next generation, so this guards only the events
    // it keeps on a closed turn.
    if (event.interrupted === true && !closedTurns.has(turnId)) interruptPending.add(turnId);
    carryLiveUsageDetails(event, turnId, messageId, isPartial, limit);
    if (parts.some((p) => p.functionResponse !== undefined)) awaitingReply.add(turnId);
    else if (hasModelOutput(event)) awaitingReply.delete(turnId);
    maybeCloseTurn(event, turnId, messageId, isPartial);
    // The interrupted generation closes on its own turnComplete (its trailing
    // usageMetadata arrives before it), or at flush() / host completion.
    if (!isPartial && event.turnComplete === true && interruptPending.has(turnId)) closeInterrupted(turnId);
  }

  /** Gemini Live prices per modality (text vs audio), so its usage reports'
   *  `promptTokensDetails` / `responseTokensDetails` ride the message's
   *  metadata (a `message.metadata` event, key `usageDetails`), one entry per report, verbatim and never
   *  summed. Each report re-emits the whole list (message metadata folds by
   *  key, so the last emission holds every report). The list is the TURN's,
   *  like the turn-summed `usage`, and rides the turn's current message; a turn
   *  with more than one message carries it on the later one. Live path only:
   *  generateContent streams are unchanged. From `@google/adk` 2.7.0 the value of
   *  `responseTokensDetails` comes from `candidatesTokensDetails`. */
  function carryLiveUsageDetails(event: AdkEvent, turnId: string, messageId: string, isPartial: boolean, limit: ReadLimit): void {
    const um = event.usageMetadata;
    if (!isPartial && um !== undefined) {
      const bare = isBareUsageReport(event);
      const named = um.responseTokenCount !== undefined && um.candidatesTokenCount === undefined;
      // A report with neither output counter says nothing about whose it is.
      if (um.candidatesTokenCount !== undefined || um.responseTokenCount !== undefined) liveReportsOnly.set(turnId, bare && liveReportsOnly.get(turnId) !== false);
      const response = bare ? um.candidatesTokensDetails : um.responseTokensDetails;
      const read = withReadRecords({
        ...(um.promptTokensDetails !== undefined ? { promptTokensDetails: um.promptTokensDetails } : {}),
        ...(response !== undefined ? { responseTokensDetails: response } : {}),
      }, limit);
      // The kinds of the counts are read like texts.
      const counts = unreadNative(read, limit);
      const entry = isJsonObject(counts) ? counts : {};
      if ((bare || named) && Object.keys(entry).length > 0) pendingUsageDetails.set(turnId, [...(pendingUsageDetails.get(turnId) ?? []), entry]);
    }
    // A bare report's details wait until the invocation shows it is Live. The
    // turnComplete that closes a Live turn shows it; on a turn that closed
    // another way first, on an error for one, they ride after its terminal,
    // where message metadata still folds.
    const pending = pendingUsageDetails.get(turnId);
    if (pending === undefined || !liveSession) return;
    pendingUsageDetails.delete(turnId);
    const list = [...(usageDetailsByTurn.get(turnId) ?? []), ...pending];
    usageDetailsByTurn.set(turnId, list);
    a.emit({ type: "message.metadata", messageId, metadata: { usageDetails: list } });
  }

  /** The turn an event belongs to: `turn_<stem>_<key>` (or `turn_<stem>` with no
   *  key), with `_g<n>` for the n-th generation after a barge-in closed the
   *  previous one. `undefined` for ADK's bare `{interrupted}` re-yield: the one
   *  that directly follows a message carrying both turnComplete and
   *  interrupted (utils/live_connection_utils.js yields that message's final
   *  response, then the bare flag). Any other bare `{interrupted}` after a
   *  barge-in closed the generation interrupts the next one, and so does an
   *  `{interrupted}` after a success close. */
  function liveTurnFor(event: AdkEvent, omittedParts = false): string | undefined {
    const key = turnKey(event);
    const base = key !== undefined ? `turn_${invokeStem}_${key}` : `turn_${invokeStem}`;
    const reyield = previousBothFlags.get(base) === true;
    previousBothFlags.set(base, event.turnComplete === true && event.interrupted === true);
    streamedBeside = undefined;
    repeatedThoughts = undefined;
    closesOwnStream = readOwnStream(base, event);
    const sameError = repeatsError(base, event);
    const g = generationOf.get(base) ?? 0;
    const current = g === 0 ? base : `${base}_g${g}`;
    // An interruption after a close on arrival interrupts the next generation.
    // So does any other event that follows such a close and brings content:
    // ADK can go on after a final response (the model's answer after a tool, a
    // loop's next iteration, a sequence's next agent) and after an error (a
    // sequence's next agent, another try), and nothing may land after the
    // closed turn's end.
    const interruptsNext = closedOnArrival.has(current) && (event.interrupted === true || (bringsContent(event) && !sameError && !repeatsClosedTurn(current, event)));
    if (!interruptsNext) {
      // The turn that is open now is another agent's: the repeat of an error that closed an earlier one is no error of it.
      if (sameError && !closedTurns.has(current)) return undefined;
      if (!interruptClosed.has(current)) return current;
      // An event push() removed relayed-repeat parts from is not that
      // re-yield even when nothing is left of it: its marker needs a turn, so
      // it opens the next generation as an event with content would.
      if (reyield && event.interrupted === true && !hasLiveContent(event) && !omittedParts) return undefined;
    }
    generationOf.set(base, g + 1);
    return `${base}_g${g + 1}`;
  }

  /** The streamed text that ADK's aggregate `text` goes on from: the open
   *  window, or, when an image, a file or code came in between and the
   *  aggregate does not match the whole window, the part after it. Empty when
   *  neither matches: ADK then held text back that never streamed, and the
   *  aggregate is shown whole rather than cut in the wrong place. */
  function repeatBase(turnId: string, streamed: string, text: string): string {
    const at = windowAtMedia.get(turnId);
    if (at === undefined) return streamed;
    return [streamed, streamed.slice(at)].find((base) => base !== "" && (base.startsWith(text) || text.startsWith(base))) ?? "";
  }

  /** The error of this event has been shown, though the event is partial. */
  function noteShownError(event: AdkEvent): void {
    const key = turnKey(event);
    const source = JSON.stringify([key !== undefined ? `turn_${invokeStem}_${key}` : `turn_${invokeStem}`, eventSource(event)]);
    previousError.set(source, { error: JSON.stringify([event.errorCode, event.errorMessage]), closing: event.partial === false });
  }

  /** Keep what a source streams, and say whether this event is ADK's closing one that holds exactly that and nothing else.
   *  Called once for each event. */
  function readOwnStream(base: string, event: AdkEvent): boolean {
    const parts = event.content?.parts ?? [];
    if (isRelayedEvent(event) || !parts.some((part) => typeof part.text === "string" && part.text !== "")) return false;
    const source = JSON.stringify([base, eventSource(event)]);
    const own = ownStream.get(source) ?? { text: "", thoughts: "", signatures: [] };
    const speaking = (speakers.get(base) ?? new Set<string>()).add(source);
    speakers.set(base, speaking);
    const joined = (thought: boolean): string => parts.map((part) => (typeof part.text === "string" && (part.thought === true) === thought ? part.text : "")).join("");
    if (event.partial === true) {
      ownStream.set(source, { text: own.text + joined(false), thoughts: own.thoughts + joined(true), signatures: [...own.signatures, ...parts.flatMap((part) => (part.thought === true && typeof part.thoughtSignature === "string" ? [part.thoughtSignature] : []))] });
      return false;
    }
    ownStream.delete(source);
    if (event.partial === false && own.thoughts !== "" && joined(true) === own.thoughts) repeatedThoughts = own.signatures;
    const onlyText = parts.every((part) => typeof part.text === "string" || isEmptyPart(part));
    if (speaking.size > 1) streamedBeside = event.partial === false && joined(false).startsWith(own.text) ? own.text : "";
    return event.partial === false && onlyText && joined(false) === own.text && (joined(true) === own.thoughts || joined(true) === "");
  }

  /** Whether an event only reports an error again that its source has reported: with streaming, ADK's event that closes a
   *  call holds the error of the event before it, and a remote agent's closing event can hold an earlier failure of the
   *  same task. Called once for each event. */
  function repeatsError(base: string, event: AdkEvent): boolean {
    const source = JSON.stringify([base, eventSource(event)]);
    const previous = previousError.get(source);
    const { errorCode, errorMessage, customMetadata } = event;
    const error = errorCode !== undefined && errorMessage !== undefined ? JSON.stringify([errorCode, errorMessage]) : undefined;
    const closing = event.partial === false;
    // A partial event's error has not been shown yet, unless it gets a turn of its own (noteShownError).
    previousError.set(source, { error: event.partial === true ? undefined : error, closing });
    if (error === undefined) return false;
    const holdsMore = !closesOwnStream && (event.content?.parts ?? []).some((part) => !isEmptyPart(part));
    const task = isJsonObject(customMetadata) ? customMetadata["a2a:task_id"] : undefined;
    if (isJsonObject(customMetadata) && task !== undefined && task !== null) {
      const failure = JSON.stringify([source, task, error, event.usageMetadata ?? null]);
      // Only an event before the closing one is repeated by it, and once: the same failure in a later run of the task is new.
      if (event.turnComplete !== true || customMetadata["a2a:request"] === undefined) relayedErrors.add(failure);
      else if (relayedErrors.delete(failure)) return !holdsMore;
    }
    return closing && previous !== undefined && !previous.closing && previous.error === error && !holdsMore;
  }

  /** Whether an event only repeats text its closed turn streamed: ADK's
   *  aggregate, which the turn's window suppresses. */
  function repeatsClosedTurn(turnId: string, event: AdkEvent): boolean {
    const parts = event.content?.parts ?? [];
    if (event.partial === true || parts.length === 0) return false;
    if (streamedBeside !== undefined) return closesOwnStream;
    const streamed = streamedText.get(turnId) ?? "";
    if (!parts.every((p) => typeof p.text === "string" || isEmptyPart(p))) return false;
    // The repeat can hold the call's thoughts too, which the turn streamed.
    const thoughts = parts.filter((p) => p.thought === true).map((p) => p.text ?? "").join("");
    if (!(streamedThoughts.get(turnId) ?? "").includes(thoughts)) return false;
    const text = parts.filter((p) => p.thought !== true).map((p) => p.text ?? "").join("");
    if (text === "") return false;
    if (streamed !== "") return repeatBase(turnId, streamed, text).startsWith(text);
    // The event that closed the turn can have ended the window, as a finish
    // without content does. ADK's aggregate (partial: false) of the same source
    // is then still the repeat of that whole text: a new call would have
    // streamed its chunks first. A relayed event says nothing of the kind.
    const last = lastStreamed.get(turnId);
    return event.partial === false && !isRelayedEvent(event) && last?.source === eventSource(event) && last.text === text;
  }

  /** interrupted → turn.abort, after the event's own content and carries and
   *  after its message.end (INV-MSG: nothing of the turn follows its terminal).
   *  The turn is marked closed in the facet's own bookkeeping too (audit M21),
   *  so neither maybeCloseTurn nor flush() fabricates a later success. The
   *  message.end carries the turn's accumulated usage, as flush()'s does. */
  function closeInterrupted(turnId: string): void {
    interruptPending.delete(turnId);
    interruptClosed.add(turnId);
    markClosed(turnId);
    a.closeMessage(`msg_${turnId}`, usageOf(turnId));
    a.emit({ type: "turn.abort", turnId, reason: "interrupted" });
  }

  return {
    push(native: JsonValue): AgEvent[] {
      // withAtomicPush has already read the native as plain JSON (see
      // createAdkNormalizer). The host-error sentinel is checked first: an
      // Error-built one keeps its message, because core maps an Error to
      // {name, message, ...own enumerable}. A member named __proto__ is
      // dropped first, at every depth (SPEC §13.7), so no reader below sees
      // one.
      const { [UNSHOWN]: marked, ...unmarked } = isJsonObject(native) && Object.hasOwn(native, UNSHOWN) ? native : {};
      const own: JsonValue = marked === undefined ? native : unmarked;
      const read = withoutOauthEntries(withoutProtoMembers(own));
      reserved.unshown = unshownRequests(own, marked);
      const hostErr = hostErrorOf(read);
      if (hostErr !== undefined) {
        // Like the completion sentinel below, a host<->facet contract input
        // (SPEC §8.0 host obligation 1), not a framework native.
        hostError(hostErr);
        return a.drain();
      }
      if (isHostCompleteNative(read)) {
        // The host-completion sentinel is a host<->facet contract input (SPEC
        // §8.0 host obligation 4), like obligation 1's `__host_error__`: NOT a
        // framework native. So §8.0's graceful-degradation rule ("MUST NOT
        // silently drop a native event") does not bind it. With the option OFF
        // it is ignored by design and never reaches the wire as
        // ext.google.unparsed.
        if (hostCompletion) hostComplete();
        return a.drain();
      }
      // The words of a failed tool, and copies of a text that was replaced, are
      // replaced before any reader sees them (see nativeWithPublicFailures).
      // An ADK event is read without its empty members and those of a type the
      // facet does not read (readableEvent).
      const { event: readable, leftOut } = isAdkEvent(read) ? readableEvent(read) : { event: read, leftOut: false };
      // A failure whose code is null is a failure with a code that is no text.
      const failure = isJsonObject(read) && read["errorCode"] === null && read["errorMessage"] !== null && read["errorMessage"] !== undefined;
      const json = nativeWithPublicFailures(failure && isJsonObject(readable) ? { ...readable, errorCode: null } : readable, failures);
      // A relayed repeat of the forwarded request: its parts are removed before
      // any reader sees the event, and drive() marks how many were removed.
      const keep = relayEchoKeep(json);
      let event: JsonValue = json;
      let omitted = 0;
      if (keep !== undefined && isJsonObject(json)) {
        const stripped = withoutRelayEcho(json, keep);
        event = stripped.native;
        omitted = stripped.omitted;
      }
      if (!isAdkEvent(event)) {
        // Carried whole, less the A2A relay's bookkeeping entries,
        // with each ADK AuthCredential and each response named
        // adk_request_credential in it reduced in place (spec §8.0 item 28
        // (c), which reaches the unparsed payload): a native ADK did not
        // shape, such as one serialized from Python, can hold a state entry with
        // an exchanged token.
        a.emitExt("google", "unparsed", { native: unreadNative(reduceCarriedOrThrow(nativeWithoutReservedState(nativeWithCarriedMetadata(nativeWithErrorStatement(event))))) });
        return a.drain();
      }
      // An Interactions response's repeated close (see lastInteractionsEvent).
      const close = interactionsClose(event);
      if (close !== undefined && lastInteractionsEvent.get(close.interactionId) === close.mapped) return a.drain();
      if (close !== undefined) lastInteractionsEvent.set(close.interactionId, close.mapped);
      else if (typeof event.interactionId === "string") lastInteractionsEvent.delete(event.interactionId);
      drive(event, omitted, leftOut || asksWithoutId(event));
      return a.drain();
    },
    flush(): AgEvent[] {
      // Dangling open turns (interrupted stream before a final aggregate):
      // close their message; the ENGINE flush closes the turn itself with
      // turn.abort{stream-truncated} per INV-FLUSH — never success (audit M21).
      // This is deliberately true even when `pendingAsks` holds asks for one
      // of these turns: a HITL pause that never reached the REAL close path
      // (the is_final_response aggregate — see `maybeCloseTurn`) is an
      // INTERRUPTED stream, not a resolved pause. A truncated pause is a
      // truncation — `pendingAsks` is never consulted here (audit M26).
      // The synthetic message.end carries the turn's accumulated usage
      // (SPEC.md:779; R&D item 6 step 1), so a flushed turn, e.g. a completed
      // Workflow invoke until the host completion signal exists, still reports
      // the tokens it spent. There is never a turn.done here, so the usage
      // appears only once.
      for (const turnId of openTurns) {
        if (closedTurns.has(turnId)) continue;
        if (interruptPending.has(turnId)) {
          closeInterrupted(turnId);
          continue;
        }
        // A pause the stream saw end (its pause-end event, or a final response
        // of the pausing agent while an ask was pending) is a resolved pause,
        // not a truncation: it closes paused here (SPEC §8.0 item 26). Asks
        // with neither stay a truncation, as above.
        const asks = pendingAsks.get(turnId);
        if (asks !== undefined && asks.length > 0 && (pauseEnded.has(turnId) || finalWhileAsking.has(turnId))) {
          closePaused(turnId, `msg_${turnId}`, asks);
          continue;
        }
        markClosed(turnId);
        a.closeMessage(`msg_${turnId}`, usageOf(turnId));
      }
      return a.flush();
    },
  };
}
