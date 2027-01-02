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
 * A generation that follows a generation whose turn has already closed as
 * success opens the next turn (liveTurnFor), and an `{interrupted}` that
 * follows one interrupts the next generation, which closes
 * `turn.abort{interrupted}`. When that close is still held (with
 * `hostCompletion`, or while an ask is pending), what follows stays in that
 * turn and an interruption closes that same turn. One limit remains. When text is buffered at the interrupt, ADK yields only the text
 * aggregate, without the flag (utils/live_connection_utils.js), so this facet
 * sees no interrupt and the turn closes at flush as `stream-truncated`.
 */
import {
  type AgEvent,
  type AgBlock,
  type AgCitation,
  type AgFinishReason,
  type AgMeta,
  type AgInputToolResult,
  type AgOutcome,
  type AgPausedAsk,
  type AgSafety,
  AgUsage,
  AgProviderMeta,
  AgEmbeddedResource,
  AgResourceLinkBlock,
  HOST_ASK_END,
  HOST_TOOL_RESULT,
  HOST_ASK,
  HOST_CANCELLED,
  HOST_ERROR,
  HOST_COMPLETE,
  JsonValue,
  type Normalizer,
  StreamAssembler,
  type ToolOutcome,
  toJsonValue,
  toJsonValueSafe,
  type GrantModeOptions,
  type ToolViewOptions,
  withAtomicPush,
  publicAsk,
  withGrantModes,
  withToolViews,
  AGJSON_VERSION,
  checkCarryErrorText,
  checkCarryOptions,
  checkTargetRevision,
  publicErrorCode,
  publicErrorText,
  publicLink,
  sameArguments,
  publicTitle,
  readHostReport,
  REQUEST_FAILED,
  readLimit,
  unreadBlock,
  unreadNotice,
} from "@silverprotocol/core";
import { WAITING } from "./plugin-note.js";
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
  adkAuthConfigView,
} from "./auth-objects.js";
import { type EventReader, eventReaders } from "./carried-records.js";
import {
  ADK_CONFIRMATION_PENDING_ERROR,
  ADK_POLICY_REJECTION_PREFIX,
  ADK_REJECTION_ERROR_CODE,
  ADK_REJECTION_ERRORS,
  ADK_SIGN_IN_PENDING_RESULT,
  type FailureRules,
  failureText,
  RELAY_FAILURE_STATEMENT,
  rememberReplaced,
  UNCODED_ERROR_STATEMENT,
  fromServer,
  UNREADABLE,
  withoutCarriedCopies,
  withoutCopies,
  withPublicResponses,
  isRetryReport,
} from "./failure-text.js";
import { SentInPieces } from "./sent-in-pieces.js";
import { holdsUnshown, UNSHOWN, withNotice, withUnshownRequests } from "./not-all-shown.js";
import { isJsonObject, stringMember, withoutProtoMembers } from "./json-guards.js";
import { withoutMediaContent } from "./remember.js";
import { emitUnknownNative, holdsUnknownNative, isUnknownPart, kindOfPart, readableEvent } from "./unknown-native.js";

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
     *  (`FunctionResponsePart`: `inlineData` / `fileData`, each with its own
     *  `mediaProcessing` from `@google/genai` 2.32.0). No tool-result channel
     *  takes them as they are, so they ride verbatim (functionResponseCarry). */
    parts?: JsonValue[];
    /** genai `FunctionResponseScheduling` (SILENT | WHEN_IDLE | INTERRUPT …),
     *  for NON_BLOCKING calls. Rides verbatim (functionResponseCarry). */
    scheduling?: string;
    /** genai `FunctionResponse.willContinue`: more responses follow for a
     *  NON_BLOCKING call. Rides verbatim (functionResponseCarry). */
    willContinue?: boolean;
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
  /** Free-text error message accompanying errorCode for hard errors. An event
   *  with BOTH errorCode AND errorMessage is an in-band invocation error: the
   *  facet emits a non-terminal `error` event when it arrives, and the
   *  invocation's turn closes with turn.error at the invocation's end (spec
   *  §8.0 item 35). */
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
    /** UI widgets to render inline, as ADK for Python declares them. */
    renderUiWidgets?: Array<{ id?: string; provider?: string; payload?: JsonValue }>;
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
    /** The structured answer SetModelResponseTool validated for an agent's
     *  output schema (`setModelResponse?: unknown`, @google/adk 2.6.0
     *  event_actions.d.ts). ADK sets it on the tool's functionResponse event
     *  and on the final model event it yields with the answer as JSON text
     *  (agents/llm_agent.js). Carried through the `unmappedActions` ledger. */
    setModelResponse?: JsonValue;
    /** A compaction summary over a timestamp range of earlier events
     *  (`compaction?: EventCompaction`, @google/adk 2.6.0: startTimestamp,
     *  endTimestamp, compactedContent). Built by ADK's events summarizer and
     *  app compaction (apps/llm_event_summarizer.js, apps/compaction.js), whose
     *  events are appended to the session after a run rather than yielded, and
     *  round-tripped by the Vertex session service. Carried through the
     *  `unmappedActions` ledger. */
    compaction?: JsonValue;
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
    groundingChunks?: Array<{
      web?: { uri?: string; title?: string };
      retrievedContext?: { uri?: string; title?: string; pageNumber?: number };
      maps?: { uri?: string; title?: string; placeId?: string };
      image?: { sourceUri?: string; imageUri?: string; title?: string };
    }>;
    groundingSupports?: Array<{
      groundingChunkIndices?: number[];
      confidenceScores?: number[];
      segment?: { startIndex?: number; endIndex?: number; text?: string };
    }>;
    searchEntryPoint?: { renderedContent?: string };
    webSearchQueries?: string[];
    imageSearchQueries?: string[];
    retrievalQueries?: string[];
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
  /** LlmResponse fields new in `@google/adk` 2.6.0 (llm_response.d.ts), each
   *  carried via the event-level unmapped-fields provider-raw block, same
   *  ratchet precedent as `modelVersion`/`interactionId`:
   *  "Number of prompt tokens written to the prompt cache for this response"
   *  (set only when the app opts into context caching). */
  cacheCreationTokenCount?: number;
  /** "Average log probability of the generated tokens" (2.6.0). */
  avgLogprobs?: number;
  /** "Detailed log probabilities for chosen and top candidate tokens" (2.6.0;
   *  genai `LogprobsResult`). */
  logprobsResult?: JsonValue;
  /** "Context cache metadata if caching was used for this response" (2.6.0;
   *  models/cache_metadata.d.ts). */
  cacheMetadata?: JsonValue;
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
    case "IMAGE_PROHIBITED_CONTENT":
    case "IMAGE_RECITATION":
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
// Three kinds of customMetadata entry are not event data, and the facet does not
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
//   tool-call integrity stamp and a restored-history marker (SPEC §8.0 item
//   38).
// - This package's own plugin names there the calls that wait for a person.
// Only top-level entries are matched. Every other entry, including one a
// remote agent wrote and a value nested below a carried entry, rides
// unchanged.
const RELAY_BOOKKEEPING_KEYS: ReadonlySet<string> = new Set(["a2a:request", "a2a:response", "a2a:task_id", "a2a:context_id", "a2a:error"]);
const ADK_INTERNAL_METADATA_PREFIX = "__adk_internal_";

/** Whether a top-level customMetadata entry is one the facet does not carry. */
function isUncarriedMetadataKey(key: string): boolean {
  return key === WAITING || RELAY_BOOKKEEPING_KEYS.has(key) || key.startsWith(ADK_INTERNAL_METADATA_PREFIX);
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

/** What goes out in place of a native event's error message: a fixed statement,
 *  or its own words without known forms of keys when the app asked for them
 *  (failureText). Undefined when there is no message. */
function statementFor(code: unknown, message: unknown, native: object, carry: boolean): string | undefined {
  if (message === undefined || message === null) return undefined;
  if (!isErrorCode(code)) return UNCODED_ERROR_STATEMENT;
  if (isRelayFailure(code, native)) return RELAY_FAILURE_STATEMENT;
  return typeof message === "string" ? failureText("request", message, code, carry) : REQUEST_FAILED;
}

/** A native finish reason or error code as a string, for the members that hold
 *  one: a number or a boolean in its text form, undefined for anything else. */
function wireText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
}

/** The error code that decides about a native's message. The facet maps only
 *  `errorCode`, so of an event it maps that is the code; of a native it carries
 *  unparsed, a code in either spelling is, whatever the other holds. */
function errorCodeOf(native: { readonly [k: string]: JsonValue }): JsonValue | undefined {
  return isAdkEvent(native) || isErrorCode(native["errorCode"]) ? native["errorCode"] : native["error_code"];
}

/** An error code as a carried native may hold it: a free text in its place is left out. */
function carriedCode(code: JsonValue): JsonValue | undefined {
  return typeof code === "string" && isErrorCode(code) ? publicErrorCode(code) : code;
}

/** A native the facet carries unparsed, with every error message in it, in either
 *  spelling and at any depth, replaced by its statement (statementFor), as a new
 *  value. The content of a function response is not read here. */
function nativeWithErrorStatement(native: JsonValue, carry: boolean): JsonValue {
  if (Array.isArray(native)) return native.map((v) => nativeWithErrorStatement(v, carry));
  if (!isJsonObject(native)) return native;
  const statement = statementFor(errorCodeOf(native), native["errorMessage"] ?? native["error_message"], native, carry);
  return Object.fromEntries(
    Object.entries(native).flatMap(([k, v]): Array<[string, JsonValue]> => {
      if ((k === "errorMessage" || k === "error_message") && v !== null && statement !== undefined) return [[k, statement]];
      if (k === "errorCode" || k === "error_code") {
        const code = carriedCode(v);
        return code === undefined ? [] : [[k, code]];
      }
      return [[k, k === "functionResponse" || k === "function_response" ? v : nativeWithErrorStatement(v, carry)]];
    }),
  );
}

const isStatement = (text: string | undefined): boolean => text === UNCODED_ERROR_STATEMENT || text === RELAY_FAILURE_STATEMENT;

/** Every error message of a native, at any depth, with what stands in for it. */
function rememberMessages(native: JsonValue, rules: FailureRules): void {
  if (Array.isArray(native)) return native.forEach((v) => rememberMessages(v, rules));
  if (!isJsonObject(native)) return;
  // What a remote agent reported itself has a task id, or stands beside content:
  // with the option on, copies of it ride like any other tool's failure.
  const content = native["content"];
  const reported =
    rules.carry &&
    ((isJsonObject(content) && Array.isArray(content["parts"]) && content["parts"].length > 0) ||
      ["customMetadata", "custom_metadata"].some((key) => {
        const metadata = native[key];
        return isJsonObject(metadata) && Object.hasOwn(metadata, "a2a:task_id");
      }));
  for (const message of [native["errorMessage"], native["error_message"]]) {
    const statement = reported && typeof message === "string" ? publicErrorText(message) : statementFor(errorCodeOf(native), message, native, rules.carry);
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
  const copied = (value: JsonValue, where: "carried" | "state" | "result" = "carried"): JsonValue => withoutCopies(value, rules.known, where);
  const holders: ReadonlySet<string> = new Set(["output", "customMetadata", "custom_metadata", "nodeInfo", "node_info"]);
  const states: ReadonlySet<string> = new Set(["stateDelta", "state_delta", "agentState", "agent_state", "setModelResponse", "set_model_response", "compaction"]);
  const members = (holder: { readonly [k: string]: JsonValue }, f: (k: string, v: JsonValue) => JsonValue): JsonValue => {
    const entries = Object.entries(holder);
    const out = entries.map(([k, v]): [string, JsonValue] => [k, f(k, v)]);
    return out.some(([, v], i) => v !== entries[i]?.[1]) ? Object.fromEntries(out) : holder;
  };
  const content = (value: JsonValue): JsonValue => withPublicResponses(withResponses(value, (response) => copied(response, "result")), rules);
  // The responses first, so that the event's own copies of their texts are known.
  const answered = members(native, (k, v) => (mapped && k !== "content" && k !== "actions" ? v : content(v)));
  if (!isJsonObject(answered) || rules.known.size === 0) return answered;
  // ADK can write a node's output as a text as well: that text follows the output.
  const output = answered["output"];
  const after = output === undefined ? undefined : copied(output);
  const rendered = typeof output === "object" && after !== output ? new Map([[JSON.stringify(output), JSON.stringify(after)]]) : undefined;
  return members(answered, (k, v) => {
    if (holders.has(k)) return copied(v);
    if (k === "actions" && isJsonObject(v)) return members(v, (m, state) => (states.has(m) ? copied(state, m === "stateDelta" || m === "state_delta" ? "state" : "carried") : state));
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

/** Whether a native is a result that the input converter reports: ADK's own events always name their invocation. */
function isReported(native: unknown): native is { [k: string]: unknown } {
  try {
    if (!isJsonObject(native) || native["invocationId"] !== undefined || !isJsonObject(native["content"])) return false;
    const parts = native["content"]["parts"];
    return Array.isArray(parts) && parts.length > 0 && parts.every((part) => isJsonObject(part) && isJsonObject(part["functionResponse"]));
  } catch {
    return false; // a live object can throw when it is read; the push below deals with it
  }
}

/** What a native says now, or nothing when it can't be read to the end. */
function copyToKeep(native: unknown, errorMessages: boolean): JsonValue | undefined {
  try {
    return toJsonValue(toJsonValueSafe(native, { errorMessages }));
  } catch {
    return undefined; // the push below deals with it
  }
}

/** Whether a native is an event of ADK's, or the app's word that the run is over. */
function isOfRun(native: unknown): boolean {
  try {
    if (native instanceof Error) return true;
    return isJsonObject(native) && (isAdkEvent(native) || native["type"] === HOST_COMPLETE || native["type"] === HOST_CANCELLED || native["type"] === HOST_ERROR);
  } catch {
    return false;
  }
}

/** The invocation that an event names. */
function invocationOf(native: unknown): string | undefined {
  try {
    const id: unknown = isJsonObject(native) ? native["invocationId"] : undefined;
    return typeof id === "string" && id !== "" ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The tools whose results an event holds, by the call's id: after an approval, a result comes in a run that never saw its call. */
function toolsOfResults(native: unknown): [string, string | undefined][] {
  try {
    const content: unknown = isJsonObject(native) ? native["content"] : undefined;
    const parts: unknown = isJsonObject(content) ? content["parts"] : undefined;
    return (Array.isArray(parts) ? parts : []).flatMap((part: unknown): [string, string | undefined][] => {
      const result: unknown = isJsonObject(part) ? (part["functionResponse"] ?? part["function_response"]) : undefined;
      return isJsonObject(result) && typeof result["id"] === "string" ? [[result["id"], typeof result["name"] === "string" ? result["name"] : undefined]] : [];
    });
  } catch {
    return []; // a live object can throw when it is read
  }
}

/** The calls that an event asks for a yes to, by id, with their tools. */
function toolsAskedAbout(native: unknown): [string, string][] {
  try {
    const content: unknown = isJsonObject(native) ? native["content"] : undefined;
    const parts: unknown = isJsonObject(content) ? content["parts"] : undefined;
    return (Array.isArray(parts) ? parts : []).flatMap((part: unknown): [string, string][] => {
      const call: unknown = isJsonObject(part) ? (part["functionCall"] ?? part["function_call"]) : undefined;
      const args = isJsonObject(call) && call["name"] === ADK_REQUEST_CONFIRMATION && isJsonObject(call["args"]) ? call["args"] : undefined;
      const original = memberOf(args, "originalFunctionCall");
      const [id, name] = [stringMember(original, "id"), stringMember(original, "name")];
      return id !== undefined && name !== undefined ? [[id, name]] : [];
    });
  } catch {
    return []; // a live object can throw when it is read
  }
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
  // A report without any count is none.
  if (um === undefined || !USAGE_SUM_FIELDS.some((field) => um[field] !== undefined)) return undefined;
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

/** The per-kind count members of AgUsage, which sumUsage sums with an absent
 *  count read as 0. */
const USAGE_COUNTS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "toolUseInputTokens",
  "serverToolRequests",
] as const;

/** The aggregate members of AgUsage, which sumUsage sums only when both
 *  records carry them: a total or a cost one record lacks would understate
 *  the sum (spec §4: totals are copied, never computed). */
const USAGE_AGGREGATES = ["totalTokens", "totalTokensRaw", "costUsd"] as const;

/** The field-wise sum of two usage records: each per-kind count present in
 *  either is summed (an absent count is 0), each aggregate only when both
 *  carry it (otherwise it is omitted), per model too; every other member is
 *  the first record's, else the second's. Either absent returns the other. */
function sumUsage(a: AgUsage | undefined, b: AgUsage | undefined): AgUsage | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const out: AgUsage = { ...b, ...a };
  for (const key of USAGE_COUNTS) {
    const x = a[key];
    const y = b[key];
    if (x !== undefined || y !== undefined) out[key] = (x ?? 0) + (y ?? 0);
  }
  for (const key of USAGE_AGGREGATES) {
    const x = a[key];
    const y = b[key];
    if (x !== undefined && y !== undefined) out[key] = x + y;
    else delete out[key];
  }
  if (a.byModel !== undefined || b.byModel !== undefined) {
    const byModel: { [model: string]: AgUsage } = {};
    for (const model of new Set([...Object.keys(a.byModel ?? {}), ...Object.keys(b.byModel ?? {})])) {
      const sum = sumUsage(a.byModel?.[model], b.byModel?.[model]);
      if (sum !== undefined) byModel[model] = sum;
    }
    out.byModel = byModel;
  }
  return out;
}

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
  /** A last chunk with no content, as when a model spends its budget on thinking or is blocked: in SSE, ADK yields it as an event without `partial`, and the event that closes
   *  the call then has the same finish reason, error and report (utils/streaming_utils.js): this, as a key. */
  readonly emptyEnd: string | undefined;
  /** It came while streamed text still waited for its finished event. */
  readonly holdsText: boolean;
  /** Whether the source streamed a chunk after it. */
  chunksSince: boolean;
}

/** How a model call ended, by its event: the finish reason, the error and the token count. */
function endKey(event: AdkEvent): string {
  return canonicalJson(JsonValue.parse([event.finishReason ?? null, event.errorCode ?? null, event.errorMessage ?? null, event.usageMetadata ?? null]));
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

/** Whether a relayed chunk starts a text of its own. Only an artifact comes in
 *  pieces that say so: a chunk with `append: false` starts the artifact again. A
 *  status update holds a message, whole as far as it tells, and so does a task. */
function isRelayedWhole(event: AdkEvent): boolean {
  const metadata: unknown = event.customMetadata;
  const response = isJsonObject(metadata) ? metadata["a2a:response"] : undefined;
  return isJsonObject(response) && (response["kind"] === "artifact-update" ? response["append"] === false : response["kind"] === "status-update" || response["kind"] === "task" || response["kind"] === "message");
}

/** Whether an event is one ADK's A2A relay forwards: it has a relay entry in its
 *  customMetadata. */
function isRelayedEvent(event: AdkEvent): boolean {
  const metadata: unknown = event.customMetadata;
  return isJsonObject(metadata) && Object.keys(metadata).some((key) => RELAY_BOOKKEEPING_KEYS.has(key));
}

type UsageReport = NonNullable<AdkEvent["usageMetadata"]>;
/** The counts that a turn's sum can't have, because one of its reports leaves them out and others don't (spec §8.0 item 4). A
 *  report whose other counts make up its total shows that the missing one was zero: a reply that only thought has no output
 *  count. On Live, Google's total leaves the thoughts out. The other counts are nothing to add where they are missing (README,
 *  "A count that one reply lacks"). */
function countsNotKnown(all: readonly UsageReport[]): ReadonlySet<string> {
  // Vertex AI can put a report with its `trafficType` alone on the chunks before a reply's last one: it reports no count.
  const reports = all.filter((report) => USAGE_SUM_FIELDS.some((field) => report[field] !== undefined));
  const lacks = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const { promptTokenCount: input, candidatesTokenCount, responseTokenCount, thoughtsTokenCount, toolUsePromptTokenCount, totalTokenCount: total } of reports) {
    const output = candidatesTokenCount ?? responseTokenCount;
    const rest = (input ?? 0) + (output ?? 0) + (toolUsePromptTokenCount ?? 0);
    const addsUp = total !== undefined && (rest === total || rest + (thoughtsTokenCount ?? 0) === total);
    if (input === undefined && !addsUp) lacks.inputTokens++;
    if (output === undefined && !addsUp) lacks.outputTokens++;
    if (total === undefined) lacks.totalTokens++;
  }
  return new Set((["inputTokens", "outputTokens", "totalTokens"] as const).filter((count) => lacks[count] > 0 && lacks[count] < reports.length));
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

// ─── ADK's prompt-block event (errorCode) → prompt.blocked (spec §4) ─────────
/**
 * The errorCode values that mark an ADK event as a blocked prompt: genai
 * 2.24.0's `BlockedReason` values and the Gemini API's spelling of the
 * unspecified one. In StreamingMode NONE, @google/adk 2.1.0's
 * `createLlmResponse` (models/llm_response.js) turns a blocked prompt into an
 * event whose errorCode is the block reason, with no finishReason, no content
 * and no safety ratings. Exported so the e2e suite's genai pin test
 * (e2e/src/adk-prompt-block-reasons.pin.test.ts) can hold it against genai's
 * own `BlockedReason`. It restates the peer's native values, so it changes
 * when they do.
 *
 * @beta
 */
export const ADK_PROMPT_BLOCK_REASONS: readonly string[] = [
  "BLOCKED_REASON_UNSPECIFIED",
  "SAFETY",
  "OTHER",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "IMAGE_SAFETY",
  "MODEL_ARMOR",
  "JAILBREAK",
  "BLOCK_REASON_UNSPECIFIED",
];
const PROMPT_BLOCK_REASONS: ReadonlySet<string> = new Set(ADK_PROMPT_BLOCK_REASONS);

/** The block reason when an event is an ADK prompt block (a treated errorCode,
 *  no finishReason, which a response-level block keeps beside errorCode, no
 *  content parts, and not relayed), else undefined. ADK's A2A relay marks each
 *  event it forwards with an a2a:response entry in customMetadata and drops the
 *  finishReason, so a relayed prompt block and a relayed response-level block
 *  with the same code arrive alike: no relayed event is read as a prompt block. */
function adkPromptBlockReason(event: AdkEvent): string | undefined {
  const code: unknown = event.errorCode;
  const relayed = isJsonObject(event.customMetadata) && Object.hasOwn(event.customMetadata, "a2a:response");
  return typeof code === "string" &&
    PROMPT_BLOCK_REASONS.has(code) &&
    event.finishReason === undefined &&
    (event.content?.parts ?? []).length === 0 &&
    !relayed
    ? code
    : undefined;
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
function inlineDataBlock(d: { mimeType: string; data: string; displayName?: string }, thoughtSignature?: string): AgBlock {
  const source = { type: "base64", mediaType: d.mimeType, data: d.data } as const;
  // genai 2.24.0 Blob.displayName: the file arm's own `filename` (SPEC §2) is
  // its home; image/audio have no name slot, so it rides providerMetadata.
  // Absent ⇒ byte-identical.
  const named =
    d.displayName !== undefined || thoughtSignature !== undefined
      ? { providerMetadata: AgProviderMeta.parse({ google: { ...(d.displayName !== undefined ? { displayName: d.displayName } : {}), ...(thoughtSignature !== undefined ? { thoughtSignature } : {}) } }) }
      : {};
  if (d.mimeType.startsWith("image/")) return { type: "image", source, ...named };
  if (d.mimeType.startsWith("audio/")) return { type: "audio", source, ...named };
  // Everything else (video/*, application/*, text/*, …) rides the file arm
  // (spec §2: video = mediaType video/*). It is still a typed media block.
  return { type: "file", source, ...(d.displayName !== undefined ? { filename: d.displayName } : {}), ...signedWith(thoughtSignature) };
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
  limit: EventReader,
  signed: SignedMember = {},
): void {
  a.contentBlock(messageId, {
    type: "provider-raw",
    vendor: "google",
    raw: limit.records(reduceCarried(JsonValue.parse({ [field]: arm }))),
    ...signed,
  });
}

/** A part of which the facet can map nothing: its notice in one provider-raw
 *  block (SPEC.md §8.0, graceful degradation), which names the part's kind and
 *  holds nothing else of it. With `carryOriginal` the part itself, less what no
 *  carry of the facet sends: credentials, as in every other carry
 *  (reduceCarried), and the entries under ADK's reserved names and of the
 *  relay's bookkeeping, at any depth. */
function carryUnknownPart(a: StreamAssembler, messageId: string, part: JsonValue, limit: EventReader): void {
  const kept = (v: JsonValue): JsonValue => {
    if (Array.isArray(v)) return v.map(kept);
    if (!isJsonObject(v)) return v;
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !isAdkReservedStateKey(k) && !isUncarriedMetadataKey(k))
        .map(([k, x]): [string, JsonValue] => [k, kept(x)]),
    );
  };
  a.contentBlock(messageId, unreadBlock("google", { unit: "part", reason: "unknown", name: kindOfPart(part), original: part }, { ...limit.unread, reduce: (v) => reduceCarried(kept(v)) }));
}

// genai `FunctionResponse` members a `tool.done` has no slot for: `parts` (the
// result's media), `scheduling` and `willContinue` (NON_BLOCKING calls; the
// spec gives the last two an input-side home only, on an `AgInput` result).
// On the resolved arm they ride one provider-raw block, keyed by the wire Part
// field name like `carryUnmappableArm`, with the response's own `name` and
// `id` (each when the native has it) so a reader can tell which call it
// qualifies.
// `undefined` when the response has none of them, so such a response maps
// exactly as before. A reserved-credential answer never takes this carry: its
// allowlist is the id, the name and the scrubbed response (scrubAdkAuthConfig).
function functionResponseCarry(fr: NonNullable<AdkPart["functionResponse"]>): JsonValue | undefined {
  if (fr.name === ADK_REQUEST_CREDENTIAL) return undefined;
  const carried: { [k: string]: JsonValue } = {};
  if (fr.parts !== undefined) carried["parts"] = JsonValue.parse(fr.parts);
  if (fr.scheduling !== undefined) carried["scheduling"] = JsonValue.parse(fr.scheduling);
  if (fr.willContinue !== undefined) carried["willContinue"] = JsonValue.parse(fr.willContinue);
  if (Object.keys(carried).length === 0) return undefined;
  return {
    functionResponse: {
      ...(fr.id !== undefined ? { id: JsonValue.parse(fr.id) } : {}),
      ...(fr.name !== undefined ? { name: JsonValue.parse(fr.name) } : {}),
      ...carried,
    },
  };
}

/** A second result of a call as it is carried: whole, without what nobody knows beside the response. reduceCarried reduces
 *  the answer to a sign-in. */
const repeatedResponse = (fr: NonNullable<AdkPart["functionResponse"]>, limit: EventReader): JsonValue => limit.record("functionResponse", reduceCarried(JsonValue.parse(fr)));

/** A response, and without what nobody knows where it is the report of ADK's retry plugin. */
function withKnownReport(response: { [k: string]: JsonValue } | undefined, limit: EventReader): { [k: string]: JsonValue } | undefined {
  const read = response !== undefined && isRetryReport(response) ? limit.record("retryReport", response) : response;
  return isJsonObject(read) ? read : undefined;
}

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
/** ADK's own tool with which a model lets the user choose. */
const ADK_USER_CHOICE = "get_user_choice";

/** Per-normalizer pause-family bookkeeping (item 26): reserved-call ids already
 *  asked, and per turn the ORIGINAL tool-call ids those asks cover (so items
 *  12/18 yield no second ask for them). */
/** The first responses of calls that wait for a yes or a sign-in, by turn and call: see heldResponse(). */
type HeldResponses = Map<string, Map<string, { readonly source: string; readonly emit: () => void }>>;
/** `unshown`: the ids of the calls in the native being read that have arguments that no event holds, and of the requests for an
 *  approval of such a call. */
type ReservedAskState = { asked: Set<string>; originalsByTurn: Map<string, Set<string>>; unshown: ReadonlySet<string>; readonly cards: Map<string, JsonValue> };

/** Whether a call only asks a person about another call: for a yes, or for a sign-in. The ask says all of it, so the call is
 *  no tool of the stream (spec §8.0 item 26). */
const asksAboutCall = (name: unknown): boolean => name === ADK_REQUEST_CONFIRMATION || name === ADK_REQUEST_CREDENTIAL;
/** The id of ADK's own request behind an ask, under which ADK takes the answer. */
const requestIdOf = (ask: AgPausedAsk): string | undefined => stringMember(ask.metadata, "requestCallId") ?? ask.toolCallId;

/** A member of `v` by camelCase or snake_case name. */
function memberOf(v: JsonValue | undefined, name: string): JsonValue | undefined {
  if (!isJsonObject(v)) return undefined;
  if (Object.hasOwn(v, name)) return v[name];
  const snake = snakeKey(name);
  return Object.hasOwn(v, snake) ? v[snake] : undefined;
}

/** ADK's sentence for a tool that says nothing itself (tools/tool_confirmation.js). It tells a programmer how to answer. */
const isAdkHint = (hint: string): boolean => /^Please approve or reject the tool call [^\n]{0,300}\(\) by responding with a FunctionResponse with an expected ToolConfirmation payload\.$/.test(hint);

/** The calls in a native, by their id, that have arguments that no event will hold, and the requests for an approval of such a
 *  call. Read before push() leaves them out. */
function unshownRequests(native: JsonValue, marked: JsonValue | undefined): ReadonlySet<string> {
  const parts = memberOf(memberOf(native, "content"), "parts");
  if (!Array.isArray(parts)) return new Set();
  const numbers = Array.isArray(marked) ? marked.filter((id) => typeof id === "string") : [];
  return new Set([...numbers, ...parts.flatMap((part) => {
    const call = memberOf(part, "functionCall");
    const own = memberOf(call, "args");
    const args = stringMember(call, "name") === ADK_REQUEST_CONFIRMATION ? memberOf(memberOf(own, "originalFunctionCall"), "args") : own;
    return args !== undefined && holdsUnshown(args) ? [stringMember(call, "id") ?? ""] : [];
  })]);
}

/** How a question of ADK's is read. The person has to see what will run, so the call in it stays as it is on its card; the value
 *  that a client sends back stays too, but for a login. */
const HOW_A_QUESTION_IS_READ = { stays: ["originalFunctionCall"], comesBack: ["payload"] };
/** The input of ADK's own request for an answer as it stands in the question. No tool runs by it. */
function asInTheQuestion(input: JsonValue): JsonValue {
  if (!isJsonObject(input)) return input;
  const { message, response_schema: schema, payload } = input;
  const read = publicAsk({ message: message ?? null, schema: schema ?? null, metadata: { payload: payload ?? null } }, HOW_A_QUESTION_IS_READ);
  const inIt: ReadonlyMap<string, JsonValue> = new Map([["message", read.message], ["response_schema", read.schema], ["payload", read.metadata.payload]]);
  return Object.fromEntries(Object.entries(input).map(([name, value]) => [name, inIt.get(name) ?? value]));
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
  limit: EventReader,
  isUnshown: boolean,
): { ask: AgPausedAsk; originalId?: string } {
  if (name === ADK_REQUEST_INPUT) {
    const schema = args["response_schema"];
    const message = stringMember(args, "message");
    const payload = args["payload"];
    return {
      ask: {
        askId: callId,
        kind: isJsonObject(schema) ? "form" : "text",
        toolCallId: callId,
        ...(message !== undefined ? { message } : {}),
        ...(isJsonObject(schema) ? { schema } : {}),
        ...(payload !== undefined ? { metadata: { payload } } : {}),
      },
    };
  }
  if (name === ADK_USER_CHOICE) {
    const options = Array.isArray(args["options"]) ? args["options"] : [];
    return { ask: { askId: callId, kind: "choice", toolCallId: callId, choices: options.map((label, i) => ({ id: `${i}`, label: String(label) })) } };
  }
  if (name === ADK_REQUEST_CREDENTIAL) {
    const originalId =
      stringMember(args, "functionCallId") ?? stringMember(args, "function_call_id");
    const authConfig = memberOf(args, "authConfig") ?? null;
    const message = stringMember(args, "message");
    const view = adkAuthConfigView(authConfig);
    const scrubbed = scrubAdkAuthConfig(authConfig);
    // Where the user signs in, made by ADK for this request. publicAsk() lets only a web address out.
    const url = stringMember(memberOf(memberOf(scrubbed, "exchangedAuthCredential"), "oauth2"), "authUri") ?? stringMember(memberOf(memberOf(scrubbed, "exchangedAuthCredential"), "oauth2"), "auth_uri");
    return {
      ask: {
        askId: `auth_${callId}`,
        kind: "auth",
        ...(originalId !== undefined ? { toolCallId: originalId } : {}),
        ...(message !== undefined ? { message } : {}),
        ...(view !== undefined ? { authConfig: view } : {}),
        ...(url !== undefined ? { url } : {}),
        metadata: { requestCallId: callId, authConfig: scrubbed },
      },
      ...(originalId !== undefined ? { originalId } : {}),
    };
  }
  // adk_request_confirmation: args {originalFunctionCall {id, name, args}, toolConfirmation {hint, confirmed, payload}}.
  const original = memberOf(args, "originalFunctionCall");
  const originalId = stringMember(original, "id");
  const confirmation = memberOf(args, "toolConfirmation");
  const hint = stringMember(confirmation, "hint");
  const confirmed = memberOf(confirmation, "confirmed");
  const payload = memberOf(confirmation, "payload");
  const metadata: { [k: string]: JsonValue } = { requestCallId: callId };
  if (typeof confirmed === "boolean") metadata["confirmed"] = confirmed;
  if (payload !== undefined) metadata["payload"] = payload;
  const carried = original === undefined ? undefined : reduceCarried(original);
  if (carried !== undefined) metadata["originalFunctionCall"] = limit.record("functionCall", carried);
  const own = hint !== undefined && !isAdkHint(hint) ? hint : undefined;
  const message = isUnshown || carried !== original ? withNotice(own) : own;
  return {
    ask: {
      askId: `approval_${callId}`,
      kind: "approval",
      ...(originalId !== undefined ? { toolCallId: originalId } : {}),
      ...(message !== undefined ? { message } : {}),
      metadata,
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

/** The agent whose event it is. */
const agentOf = (event: AdkEvent | undefined): string | undefined =>
  typeof event?.author === "string" && event.author !== "" && event.author !== "user" ? event.author : undefined;

/** Whether an event holds what a person said in a Live session, and nothing that would need a message of the agent. */
function isPersonsSpeech(event: AdkEvent): boolean {
  const { inputTranscription, modelVersion: _model, branch: _branch, partial: _partial, ...rest } = event;
  return typeof inputTranscription?.text === "string" && onlyStateChange(rest);
}

/** An event of a person without what the person said: ADK repeats it from the session, and it is nothing that the agent says
 *  (spec §8.0, a person's words on the framework's stream). A call and a result stay. What a remote agent was relayed is no
 *  person's, whatever its author is. `undefined`: nothing else is in it. */
function withoutPersonsWords(event: AdkEvent): AdkEvent | undefined {
  if (event.author !== "user" || event.content === undefined || event.content === null) return event;
  for (const bag of [event.customMetadata, Reflect.get(event, "custom_metadata")]) if (isJsonObject(bag) && Object.hasOwn(bag, "a2a:response")) return event;
  const kept = (event.content.parts ?? []).filter((part) => isJsonObject(part) && (part.functionCall !== undefined || part.functionResponse !== undefined));
  const { content, ...rest } = event;
  const { partial: _partial, branch: _branch, ...members } = rest;
  if (kept.length === 0) return isEmptyObject(rest.actions?.stateDelta ?? {}) && onlyStateChange(members) ? undefined : rest;
  return { ...rest, content: { ...content, parts: kept } };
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

/** Whether an event is about the connection of a Live session and nothing else. ADK gives one before anybody has spoken. */
function isOfConnection(event: AdkEvent): boolean {
  if (![...OF_CONNECTION].some((name) => Object.hasOwn(event, name))) return false;
  const rest = Object.fromEntries(Object.entries(event).filter(([name]) => !OF_CONNECTION.has(name) && name !== "modelVersion"));
  return onlyStateChange(rest) && Object.keys(event.actions?.stateDelta ?? {}).length === 0;
}
const OF_CONNECTION: ReadonlySet<string> = new Set(["liveSessionResumptionUpdate", "goAway", "liveSessionId"]);

/** Whether an event after a finished turn needs a turn of its own: it has a part
 *  other than an empty text, a transcription, a request to the user, an error, a
 *  prompt block, a node's output, a token count, an interruption, or an end of
 *  its own. An event with only actions, search results or metadata needs none:
 *  an empty turn would end as aborted after a run that ended well. */
function needsTurn(event: AdkEvent): boolean {
  const emptyPart = (part: AdkPart): boolean => Object.entries(part).every(([key, value]) => value === undefined || (key === "text" && value === ""));
  if (!(event.content?.parts ?? []).every(emptyPart)) return true;
  if (event.inputTranscription !== undefined || event.outputTranscription !== undefined) return true;
  if (event.interrupted === true || event.turnComplete === true) return true;
  const asks = [event.actions?.requestedAuthConfigs, event.actions?.requestedToolConfirmations];
  if (asks.some((entries) => entries !== undefined && !isEmptyObject(entries))) return true;
  return [event.errorCode, event.errorMessage, event.promptFeedback, event.output, event.usageMetadata, event.finishReason].some((member) => member !== undefined && member !== null);
}

/** Carry what has no AgJSON target: in a provider-raw block of the turn's
 *  message, or, after a finished turn, which no block can follow, in an ext
 *  event that names no turn. Both hold the same value, reduced the same way. */
function carryRaw(a: StreamAssembler, messageId: string, afterTurn: boolean, members: { readonly [k: string]: unknown }, limit: EventReader, signed: SignedMember = {}): void {
  const raw = limit.records(reduceCarried(JsonValue.parse(members)));
  if (isJsonObject(raw) && Object.keys(raw).length === 0) return; // nothing of it was known
  if (afterTurn) a.emitExt("google", "after-turn", { native: raw });
  else a.contentBlock(messageId, { type: "provider-raw", vendor: "google", raw, ...signed });
}
/** Gemini's signature of a part, on the block that stands for the part. Gemini wants it back unchanged. */
type SignedMember = { providerMetadata?: AgProviderMeta };
const signedWith = (thoughtSignature: string | undefined): SignedMember => (thoughtSignature !== undefined ? { providerMetadata: AgProviderMeta.parse({ google: { thoughtSignature } }) } : {});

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
 *  look alike, so the record holds the window and the source's next event
 *  decides (see `heldByStateRecord`). */
function stateRecordOnly(ev: AdkEvent): boolean {
  const delta: unknown = ev.actions?.stateDelta;
  if (!isJsonObject(delta) || Object.keys(delta).length === 0) return false;
  const { branch: _branch, ...rest } = ev;
  return onlyStateChange(rest);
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
//      or actions.requestedAuthConfigs → the call waits, and this is ADK's first
//      response for it: held (isAdkPausePlaceholder, releaseHeld). Where it
//      goes out after all, the rules below read it, but for rule 4.
//   3. A declined approval → "denied", no errorText, no isError: an `error`
//      equal to a rejection literal or starting with the policy-engine prefix,
//      or an error_code/errorCode of CONFIRMATION_REJECTED.
//   4. An `error` equal to ADK's confirmation-pending literal → held too:
//      the pause placeholder, on whichever event it arrives (§8.0 item 25 (a),
//      rc.7). Where it goes out after all, the tool did not run, and rule
//      5 reads it. A response without an id is not held and stays "ok".
//      On a batch that answers a gated call beside another call, ADK yields the
//      placeholder on an event whose actions do not name it, and the
//      confirmation request on a later event. Rule 3 runs first, so a
//      rejection code beside the literal stays "denied"; rule 1 runs first,
//      so the literal beside isError:true stays "error". Only the exact
//      string under `error` matches.
//   5. An `error` present and not null/false/0/"" → "error" + isError, with
//      errorText when it is a string and errorCode from a string
//      error_code/errorCode.
//   6. Otherwise "ok" (incl. `{status:"error", …}`, out of scope per item 25).
// `content` carries the response as the facet reads it (functionResponseToToolDoneFields):
// verbatim, but for the words of a failure (publicResponse in failure-text.ts).
// Literals pinned at @google/adk 2.1.0: function_tool.js:144,
// security_plugin.js:75 and :113, run_skill_inline_script_tool.js:160-163.
// The pending literal: function_tool.js :240 and
// computer_use/computer_use_tool.js :84 at 2.6.0.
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

/** Whether this package's plugin says of a call that its tool asked for a yes: beside another call's result, ADK doesn't. */
function isMarkedWaiting(toolCallId: string, event: AdkEvent): boolean {
  const marked: unknown = isJsonObject(event.customMetadata) ? event.customMetadata[WAITING] : undefined;
  return Array.isArray(marked) && marked.includes(toolCallId);
}

/** A call with which ADK itself asks a person. */
const isReservedCall = ({ functionCall: fc }: AdkPart): boolean => isJsonObject(fc) && (fc["name"] === ADK_REQUEST_INPUT || fc["name"] === ADK_REQUEST_CREDENTIAL || fc["name"] === ADK_REQUEST_CONFIRMATION);

/** What a function response reads as. `held`: it goes out after it was held (rules 2 and 4), so ADK's own sentence that
 *  the call waits, for a yes or for a sign-in, is a failure, for the call did not go through. */
function classifyFunctionResponse(
  response: { readonly [k: string]: JsonValue } | undefined,
  held = false,
): ToolResultClassification {
  if (response === undefined) return { outcome: "ok" };
  if (response["isError"] === true) return { outcome: "error", isError: true };
  const error = response["error"];
  const code = stringMember(response, "error_code") ?? stringMember(response, "errorCode");
  if (
    code === ADK_REJECTION_ERROR_CODE ||
    (typeof error === "string" &&
      (ADK_REJECTION_ERRORS.has(error) || error.startsWith(ADK_POLICY_REJECTION_PREFIX)))
  ) {
    return { outcome: "denied" };
  }
  if (error === ADK_CONFIRMATION_PENDING_ERROR && !held) return { outcome: "ok" };
  if (held && response["result"] === ADK_SIGN_IN_PENDING_RESULT && Object.keys(response).length === 1) return { outcome: "error", isError: true, errorText: ADK_SIGN_IN_PENDING_RESULT };
  if (error !== undefined && error !== null && error !== false && error !== 0 && error !== "") {
    return {
      outcome: "error",
      isError: true,
      ...(typeof error === "string" ? { errorText: error } : {}),
      ...(publicErrorCode(code) !== undefined ? { errorCode: publicErrorCode(code) } : {}),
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
  uiData?: JsonValue;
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
 *  with an `interactionId`), and what the facet maps of it: the event in
 *  sorted-key JSON, with a message it leaves out replaced by its statement, and
 *  without `id` and `timestamp`, the two members it maps to nothing that ADK
 *  sets afresh on every event it yields (NO_EMIT_EVENT_MEMBERS). `undefined`
 *  for any other event. See `lastInteractionsEvent`. */
function interactionsClose(native: unknown): { interactionId: string; mapped: string } | undefined {
  // ADK also yields `partial: false` mid-response, with `turnComplete: false`:
  // each media delta and each finished function call (@google/adk 2.3.0 and
  // 2.4.0, dist/esm/models/interactions_utils.js :490-498 and :521-526). Those
  // are not closes, and two equal ones in a row are two parts.
  if (!isJsonObject(native) || native["partial"] !== false || native["turnComplete"] !== true) return undefined;
  const interactionId = native["interactionId"];
  if (typeof interactionId !== "string" || interactionId.length === 0) return undefined;
  const { id: _id, timestamp: _timestamp, ...mapped } = native;
  return { interactionId, mapped: canonicalJson(nativeWithErrorStatement(mapped, true)) };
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

/** A well-formed media type. */
const MEDIA_TYPE = /^[a-z]+\/[\w.+-]+(?: ?; ?[\w-]+=[\w.+-]+)*$/i;

/** Whether a mimeType is a well-formed one of the kind, with or without
 *  parameters (`audio/L16;rate=24000`). */
function isMediaType(kind: "image" | "audio", mimeType: string): boolean {
  return mimeType.toLowerCase().startsWith(`${kind}/`) && MEDIA_TYPE.test(mimeType);
}

/** An MCP `resource` part of a tool result (an embedded resource) as one `resource` block, with its `annotations`
 *  and `_meta`. Any other member of the part rides one provider-raw block right after it, as for a resource
 *  link. A `resource` with a member AgJSON doesn't have, without a `uri`, or with a malformed `mimeType` gives
 *  undefined: the part stays whole in one provider-raw block. */
function embeddedResourceBlocks(part: { readonly [k: string]: JsonValue }): AgBlock[] | undefined {
  const reduced = reduceCarried(part);
  if (!isJsonObject(reduced)) return undefined;
  const { type: _type, resource: native, annotations: nativeAnnotations, _meta: nativeMeta, ...others } = reduced;
  const resource = fitMember(AgEmbeddedResource, native);
  if (resource === undefined || (resource.mimeType !== undefined && !MEDIA_TYPE.test(resource.mimeType))) return undefined;
  const annotations = fitMember(AgResourceLinkBlock.shape.annotations, nativeAnnotations);
  const meta = fitMember(AgResourceLinkBlock.shape._meta, nativeMeta);
  const rest = {
    ...others,
    ...(nativeAnnotations !== undefined && annotations === undefined ? { annotations: nativeAnnotations } : {}),
    ...(nativeMeta !== undefined && meta === undefined ? { _meta: nativeMeta } : {}),
  };
  return [
    { type: "resource", resource, ...(annotations !== undefined ? { annotations } : {}), ...(meta !== undefined ? { _meta: meta } : {}) },
    ...(Object.keys(rest).length > 0 ? [{ type: "provider-raw" as const, vendor: "google", raw: rest }] : []),
  ];
}

/** An MCP `image` or `audio` part of a tool result as a block a client can show,
 *  with its `annotations` and `_meta`. Any other member rides one provider-raw block right
 *  after it, as for a resource link. A part without string `data` and `mimeType`,
 *  or whose `mimeType` is of another kind, gives undefined and stays one
 *  provider-raw block: a client can build a data URL from the block's media type. */
function mcpMediaBlocks(part: JsonValue): AgBlock[] | undefined {
  if (!isJsonObject(part) || (part["type"] !== "image" && part["type"] !== "audio")) return undefined;
  const { type, data, mimeType, annotations: native, _meta: nativeMeta, ...others } = part;
  if (typeof data !== "string" || typeof mimeType !== "string" || !isMediaType(type, mimeType)) return undefined;
  const annotations = fitMember(AgResourceLinkBlock.shape.annotations, native);
  const meta = fitMember(AgResourceLinkBlock.shape._meta, nativeMeta === undefined ? undefined : reduceCarried(nativeMeta));
  const rest = {
    ...others,
    ...(native !== undefined && annotations === undefined ? { annotations: native } : {}),
    ...(nativeMeta !== undefined && meta === undefined ? { _meta: nativeMeta } : {}),
  };
  const source = { type: "base64" as const, mediaType: mimeType, data };
  return [
    { type: type === "image" ? "image" : "audio", source, ...(annotations !== undefined ? { annotations } : {}), ...(meta !== undefined ? { _meta: meta } : {}) },
    ...(Object.keys(rest).length > 0 ? [{ type: "provider-raw" as const, vendor: "google", raw: reduceCarried(rest) }] : []),
  ];
}

/** The kinds of a content part in MCP's schema (2025-11-25). */
const MCP_KINDS: ReadonlySet<string> = new Set(["text", "image", "audio", "resource", "resource_link"]);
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
        if (t === "resource") {
          const embedded = embeddedResourceBlocks(part);
          if (embedded !== undefined) {
            out.push(...embedded);
            continue;
          }
        }
      }
      const media = mcpMediaBlocks(part);
      if (media !== undefined) {
        out.push(...media);
        continue;
      }
      // Preserve any other non-text MCP content part losslessly as a provider-raw
      // block (a resource, resource_link, image or audio part that is not
      // MCP-schema-valid, see the functions above).
      // One of a kind that MCP adds later goes out whole too, less what is named or formed like a key. MCP's form is the sign of a
      // connected server here: ADK's events have no other.
      const kind = isJsonObject(part) ? part["type"] : undefined;
      const isNew = typeof kind === "string" && !MCP_KINDS.has(kind);
      out.push({ type: "provider-raw", vendor: "google", raw: isNew ? fromServer(reduceCarried(part)) : reduceCarried(part) });
    }
    const meta = response["_meta"];
    return {
      content: out,
      ...(response["structuredContent"] !== undefined
        ? { structuredContent: response["structuredContent"] }
        : {}),
      // With `_meta.ui`, whatever stands in it, it is an MCP App's view data as well (spec §2.1), as in every package.
      // ADK gives the model the whole
      // response, so it stands in both places; a copy, since each reaches another consumer.
      ...(response["structuredContent"] !== undefined && isJsonObject(meta) && meta["ui"] !== undefined
        ? { uiData: structuredClone(response["structuredContent"]) }
        : {}),
      ...(meta !== null && typeof meta === "object" && !Array.isArray(meta)
        ? { _meta: meta as AgMeta }
        : {}),
    };
  }
  // ADK wraps a text that a tool returned as `{result: text}` (agents/functions.js; ADK-Python does the
  // same): the block is that text, which every client can show.
  const { result, ...others } = response;
  if (typeof result === "string" && Object.keys(others).length === 0) return { content: [{ type: "text", text: result }] };
  // Non-MCP plain object result → a typed `data` block keyed by the tool name,
  // which the block needs; a response without one leaves it empty.
  return { content: [{ type: "data", name: name ?? "", data: response }] };
}

// ─── groundingMetadata.groundingChunks → source ids and payloads ──────────────
// A turn can hold several grounded model calls, and each counts its chunks from
// 0; in SSE, ADK also repeats a call's metadata on the event that closes it. So
// a turn gives each distinct chunk one id: a chunk it has seen keeps its id and
// yields no second `source`, and a new one takes `grounding_<index>`, or the
// next number no chunk of the turn uses.

/** One turn's latest message: its id, its number in the turn, the agent it
 *  names, and for a message agents on branches share, those agents. */
interface TurnMessage {
  readonly id: string;
  readonly count: number;
  readonly author: string | undefined;
  readonly branchAuthors: Set<string> | undefined;
  /** The model that `message.start` names. */
  readonly model: string | undefined;
}

/** The event with the model's name as clients get it. The name comes from the provider or from an app's own model class, and a
 *  known form of a key or a login in it does not go out. */
function withPublicModelName(event: AdkEvent): AdkEvent {
  const { modelVersion } = event;
  if (typeof modelVersion !== "string") return event;
  const name = publicErrorText(modelVersion);
  return name === modelVersion ? event : { ...event, modelVersion: name };
}

/** The model's name on an event, as ADK gives it: on Live the one the app asked for, else the one Google reports. */
const modelNameOf = (event: AdkEvent | undefined): string | undefined =>
  typeof event?.modelVersion === "string" && event.modelVersion !== "" ? event.modelVersion : undefined;

/** One turn's grounding sources. */
interface GroundingSources {
  /** A chunk (as sorted-key JSON, with its count among equal chunks of its set) → its id. */
  readonly idByChunk: Map<string, string>;
  /** Every number an id has. */
  readonly used: Set<number>;
  /** No number below it is free. */
  next: number;
  /** The model call each source (aggregateWindowKey) is in. */
  readonly calls: Map<string, GroundedCall>;
}

/** What one model call's metadata has said so far. */
interface GroundedCall {
  /** The ids of its latest chunk list, by index. */
  ids: readonly string[];
  /** Ids of indices it cited that no list of its own has held yet. */
  readonly waiting: Map<number, string>;
  /** A chunk of it had a finishReason: only ADK's repeat still belongs to it. */
  ended: boolean;
}

/** A new id: the index's own number, or the first free one when it is taken. */
function mintSourceId(sources: GroundingSources, index: number): string {
  let number = index;
  if (sources.used.has(index)) {
    while (sources.used.has(sources.next)) sources.next += 1;
    number = sources.next;
  }
  sources.used.add(number);
  return `grounding_${number}`;
}

/** The model call an event's grounding metadata belongs to. A call's indices
 *  count its own chunks, so nothing of an ended call is read for the next. */
function groundedCallOf(sources: GroundingSources, source: string, event: AdkEvent): GroundedCall {
  const open = sources.calls.get(source);
  const answered = (event.content?.parts ?? []).some((part) => part.functionResponse !== undefined);
  const call = open === undefined || answered || (open.ended && event.partial === true) ? { ids: [], waiting: new Map<number, string>(), ended: false } : open;
  const finished = event.finishReason !== undefined || event.turnComplete === true;
  if (event.partial !== true && (finished || call.ended)) sources.calls.delete(source);
  else {
    if (event.partial === true && finished) call.ended = true;
    sources.calls.set(source, call);
  }
  return call;
}

/** Read a chunk list: the call's source ids by index, and the sources to emit.
 *  A chunk its call cited before listing it takes the id that citation has,
 *  also when the turn knows the page: the citation must find it. */
function readGroundingChunks(sources: GroundingSources, call: GroundedCall, chunks: unknown): ReadonlyArray<{ id: string; index: number; chunk: JsonValue }> {
  if (!Array.isArray(chunks)) return [];
  const added: Array<{ id: string; index: number; chunk: JsonValue }> = [];
  const equalSoFar = new Map<string, number>();
  call.ids = chunks.map((raw: unknown, index): string => {
    const chunk = JsonValue.parse(raw ?? null);
    const json = canonicalJson(chunk);
    const nth = equalSoFar.get(json) ?? 0;
    equalSoFar.set(json, nth + 1);
    const key = `${nth}:${json}`;
    const cited = call.waiting.get(index);
    const known = sources.idByChunk.get(key);
    if (cited === undefined && known !== undefined) return known;
    const id = cited ?? mintSourceId(sources, index);
    call.waiting.delete(index);
    if (known === undefined) sources.idByChunk.set(key, id);
    added.push({ id, index, chunk });
    return id;
  });
  return added;
}

/** A support's chunk indices, or none when one is not a list position: the list
 *  comes from the provider or a relayed remote agent. */
function chunkIndicesOf(indices: unknown): number[] {
  if (!Array.isArray(indices)) return [];
  const positions = indices.filter((i: unknown): i is number => Number.isSafeInteger(i) && Number(i) >= 0);
  return positions.length === indices.length ? positions : [];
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

/** The `source` payload of one grounding chunk. A chunk with a web address is a
 *  link; any other is a document with its title. For a chunk that is not a web
 *  page, providerMetadata.google names its kind and holds what a host needs to
 *  find it. Where a retrieved document is kept goes out only with the option
 *  `carryDocumentAddress` (spec §8.0, ADK retrieved documents): without it, it is a document
 *  whatever the form of its address. Its title stays as Google gives it, also where
 *  it is a path. The passage a retrieval tool read (`text`, `ragChunk`), its custom
 *  metadata and Maps review snippets are not carried: they can hold more of a
 *  private document than the answer shows. */
function groundingSource(chunk: JsonValue, carryDocumentAddress: boolean): Pick<Extract<AgEvent, { type: "source" }>, "source" | "providerMetadata"> {
  const kinds = isJsonObject(chunk) ? Object.keys(chunk).filter((k) => isJsonObject(chunk[k])) : [];
  const known = ["web", "retrievedContext", "maps", "image"].find((k) => kinds.includes(k));
  // A kind this facet does not know: a document that names the kind only.
  if (known === undefined && kinds[0] !== undefined) return { source: { type: "document" }, providerMetadata: AgProviderMeta.parse({ google: { groundingChunk: kinds[0] } }) };
  const kind = known;
  const held = isJsonObject(chunk) && kind !== undefined ? chunk[kind] : undefined;
  const text = (key: string): string | undefined => (held !== undefined && isJsonObject(held) ? stringMember(held, key) : undefined);
  const address = (key: string): string | undefined => {
    const given = text(key);
    return given === undefined ? undefined : linkOf(given);
  };
  const given = text("title");
  const title = given === undefined ? undefined : titleOf(given, ["uri", "sourceUri", "imageUri"].map(text).find((one) => one === given));
  const retrieved = kind === "retrievedContext";
  const uri = kind === "image" ? (address("sourceUri") ?? address("imageUri")) : retrieved && !carryDocumentAddress ? undefined : address("uri");
  const isLink = uri !== undefined && (kind === "web" || /^https?:/i.test(uri));
  const source = isLink
    ? { url: uri, ...(title !== undefined ? { title } : {}) }
    : { type: "document" as const, ...(title !== undefined ? { title } : {}) };
  if (kind === undefined || kind === "web") return { source };
  const page = held !== undefined && isJsonObject(held) ? finiteNumber(held["pageNumber"]) : undefined;
  const placeId = retrieved ? undefined : text("placeId");
  const imageUri = retrieved ? undefined : address("imageUri");
  return {
    source,
    providerMetadata: AgProviderMeta.parse({
      google: {
        groundingChunk: kind,
        ...(uri !== undefined && !isLink ? { uri } : {}),
        ...(page !== undefined ? { pageNumber: page } : {}),
        ...(placeId !== undefined ? { placeId } : {}),
        ...(imageUri !== undefined ? { imageUri } : {}),
      },
    }),
  };
}

// ─── groundingMetadata.groundingSupports → ONE citations[] (audit M22) ────────
// Each `groundingSupports` entry is a distinct SEGMENT of the SAME grounded text
// output (its own offsets + sourceIds, self-contained), so collecting them into
// one array — attached to the ONE streamed text block's `text.end` — is correct:
// no per-segment supplement block, no duplicate-fold.
function mapGroundingCitations(
  gm: AdkEvent["groundingMetadata"],
  sources: GroundingSources,
  call: GroundedCall,
): AgCitation[] | undefined {
  if (gm?.groundingSupports === undefined || gm.groundingSupports.length === 0) return undefined;
  // An index with no chunk yet has an id only a later list of its call can use,
  // so it never names another call's page.
  const idAt = (index: number): string => {
    const known = call.ids[index] ?? call.waiting.get(index);
    if (known !== undefined) return known;
    const id = mintSourceId(sources, index);
    call.waiting.set(index, id);
    return id;
  };
  return gm.groundingSupports.map((support: unknown): AgCitation => {
    // genai types these members (numbers, a string, number lists). A value of
    // another type has no AgCitation home: the citation takes the member's
    // default (0, "", []) or, for the optional scores, omits it, and the
    // event-level carry holds the native value verbatim
    // (groundingSupportsCarry). Nothing is filtered: ADK pairs each score with
    // the chunk index at the same position.
    const read = readSupport(support);
    return {
      kind: "offset",
      unit: "byte",
      startIndex: read.startIndex ?? 0,
      endIndex: read.endIndex ?? 0,
      bounds: "[start,end)",
      sourceIds: chunkIndicesOf(read.chunkIndices).map(idAt),
      ...(read.scores !== undefined ? { confidenceScores: read.scores } : {}),
      citedText: read.text ?? "",
      indexFrame: "response",
    };
  });
}

/** One grounding support's members as AgCitation takes them. An absent or
 *  JSON-null member reads as its default; a member of another type reads as undefined, and its
 *  native value is named in `unmapped`. */
function readSupport(support: unknown): {
  startIndex: number | undefined;
  endIndex: number | undefined;
  text: string | undefined;
  chunkIndices: number[] | undefined;
  scores: number[] | undefined;
  unmapped: { [k: string]: JsonValue };
} {
  const unmapped: { [k: string]: JsonValue } = {};
  const member = (key: string): unknown => (isJsonObject(support) ? support[key] : undefined);
  const segment = member("segment");
  const seg = (key: string): unknown => (isJsonObject(segment) ? segment[key] : undefined);
  const startRaw = seg("startIndex");
  const endRaw = seg("endIndex");
  const textRaw = seg("text");
  const startIndex = startRaw === undefined || startRaw === null ? 0 : finiteNumber(startRaw);
  const endIndex = endRaw === undefined || endRaw === null ? 0 : finiteNumber(endRaw);
  const text = textRaw === undefined || textRaw === null ? "" : typeof textRaw === "string" ? textRaw : undefined;
  const segmentMapped = (segment === undefined || segment === null || isJsonObject(segment)) && startIndex !== undefined && endIndex !== undefined && text !== undefined;
  if (!segmentMapped) unmapped["segment"] = JsonValue.parse(segment);
  const indicesRaw = member("groundingChunkIndices");
  const chunkIndices = indicesRaw === undefined || indicesRaw === null ? [] : chunkIndexList(indicesRaw);
  if (chunkIndices === undefined) unmapped["groundingChunkIndices"] = JsonValue.parse(indicesRaw);
  const scoresRaw = member("confidenceScores");
  const scores = scoresRaw === undefined || scoresRaw === null ? [] : finiteScores(scoresRaw);
  if (scores === undefined) unmapped["confidenceScores"] = JsonValue.parse(scoresRaw);
  return { startIndex, endIndex, text, chunkIndices, scores, unmapped };
}

/** The value when it is a finite number, else undefined. */
function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The value when it is a list of finite numbers, else undefined. */
function finiteScores(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const scores: number[] = [];
  for (const score of value) {
    const n = finiteNumber(score);
    if (n === undefined) return undefined;
    scores.push(n);
  }
  return scores;
}

/** The value when it is a list of chunk indexes (non-negative integers), else
 *  undefined. */
function chunkIndexList(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const indices: number[] = [];
  for (const index of value) {
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
    indices.push(index);
  }
  return indices;
}

/** What the model searched for. No event has a place for it, so it rides the event-level carry, once for a reply. */
function searchQueries(gm: AdkEvent["groundingMetadata"], isShown: (queries: string) => boolean): { [k: string]: JsonValue } {
  const found: { [k: string]: JsonValue } = {};
  for (const name of ["webSearchQueries", "imageSearchQueries", "retrievalQueries"] as const) {
    const queries: unknown = gm?.[name];
    if (queries === undefined || queries === null || (Array.isArray(queries) && queries.length === 0)) continue;
    const value = JsonValue.parse(queries);
    if (!isShown(JSON.stringify([name, value]))) found[name] = value;
  }
  return found;
}

/** The grounding supports' members that mapGroundingCitations could not map,
 *  verbatim at their native path: one entry per support, in order, holding
 *  those members (the whole `segment` when one of its members did not map)
 *  and nothing for a support that mapped whole. Undefined when every support
 *  mapped. */
function groundingSupportsCarry(gm: AdkEvent["groundingMetadata"]): { [k: string]: JsonValue } | undefined {
  const supports: unknown = gm?.groundingSupports;
  if (!Array.isArray(supports)) return undefined;
  let any = false;
  const entries = supports.map((support: unknown): JsonValue => {
    const { unmapped } = readSupport(support);
    if (Object.keys(unmapped).length > 0) any = true;
    return unmapped;
  });
  return any ? { groundingSupports: entries } : undefined;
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

/** The steps with which two branches both begin. */
function commonStart(a: readonly string[], b: readonly string[]): string[] {
  const end = a.findIndex((step, i) => step !== b[i]);
  return a.slice(0, end === -1 ? a.length : end);
}

/** Whether an event holds a value elsewhere: as its text in JSON, or as a tool's result, which ADK wraps in an
 *  object when it is none (buildResponseEvent in agents/functions.js). */
function holdsAnswer(event: AdkEvent, value: JsonValue): boolean {
  const wanted = canonicalJson(value);
  const parts = event.content?.parts ?? [];
  const results = parts.flatMap(({ functionResponse: fr }): JsonValue[] => {
    const response = isJsonObject(fr) ? fr["response"] : undefined;
    if (!isJsonObject(response)) return [];
    const [only, ...others] = Object.entries(response);
    return [response, ...(only !== undefined && others.length === 0 && (only[0] === "result" || only[0] === "results") ? [only[1]] : [])];
  });
  const text = parts.flatMap((part) => (part.thought !== true && typeof part.text === "string" ? [part.text] : [])).join("");
  let read: JsonValue = text;
  try {
    read = JsonValue.parse(JSON.parse(text));
  } catch {
    // A text that is no JSON is the text itself.
  }
  return [...results, text, read].some((held) => canonicalJson(held) === wanted);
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

/** An event's parts with each part that holds text beside a payload member,
 *  or two or more payload members, split into one part per payload member in
 *  driveAdkPart's arm order, after a part holding its text (a genai Part holds
 *  one kind of data, so such a part is malformed; every arm returns, and each
 *  arm after the first would never map). The first part keeps the text, the
 *  thought signature and every unmapped member (they are carried once); each
 *  payload part holds its member alone, marked as thought when the original
 *  part was. So the parts map as the same event with the split parts would
 *  (but for the positions below): the text in its text or reasoning block,
 *  and each payload member through its own arm, credential scrubs included
 *  (SPEC.md §8.0, graceful degradation: no native value is dropped
 *  silently). Any other part is
 *  unchanged, and an event with no such part keeps its array. `origin` holds,
 *  for each resulting part, the index of the native part it came from: a
 *  null-id call's providerCallIndex and tool.start's `index` record that
 *  original position (SPEC.md §8.0 item 2), never the split one. */
function splitPayloadParts(parts: readonly AdkPart[]): { parts: readonly AdkPart[]; origin: readonly number[] } {
  if (!parts.some((p) => payloadCount(p) > (typeof p.text === "string" ? 0 : 1))) return { parts, origin: parts.map((_, i) => i) };
  const out: AdkPart[] = [];
  const origin: number[] = [];
  for (const [nativeIndex, part] of parts.entries()) {
    const textual = typeof part.text === "string";
    if (payloadCount(part) <= (textual ? 0 : 1)) {
      out.push(part);
      origin.push(nativeIndex);
      continue;
    }
    const { functionCall, functionResponse, inlineData, executableCode, codeExecutionResult, fileData, ...rest } = part;
    const mark: AdkPart = part.thought === true ? { thought: true } : {};
    const halves: AdkPart[] = [];
    if (functionCall !== undefined) halves.push({ functionCall, ...mark });
    if (functionResponse !== undefined) halves.push({ functionResponse, ...mark });
    if (inlineData !== undefined) halves.push({ inlineData, ...mark });
    if (executableCode !== undefined) halves.push({ executableCode, ...mark });
    if (codeExecutionResult !== undefined) halves.push({ codeExecutionResult, ...mark });
    if (fileData !== undefined) halves.push({ fileData, ...mark });
    const [first, ...others] = halves;
    const split: AdkPart[] = textual || first === undefined ? [rest, ...halves] : [{ ...rest, ...first }, ...others];
    out.push(...split);
    for (let k = 0; k < split.length; k++) origin.push(nativeIndex);
  }
  return { parts: out, origin };
}

/** How many of driveAdkPart's payload members a part holds. */
function payloadCount(part: AdkPart): number {
  let n = 0;
  if (part.functionCall !== undefined) n++;
  if (part.functionResponse !== undefined) n++;
  if (part.inlineData !== undefined) n++;
  if (part.executableCode !== undefined) n++;
  if (part.codeExecutionResult !== undefined) n++;
  if (part.fileData !== undefined) n++;
  return n;
}

/** The state of a remote task as ADK's A2A relay records it, in A2A's own word; undefined where the event records none. A
 *  status whose message has the user's role is a repeated request and no word of the agent's (CONFORMANCE §10.62 (d)). */
function remoteTaskState(event: AdkEvent): string | undefined {
  const bag: unknown = event.customMetadata;
  const response: unknown = isJsonObject(bag) ? bag["a2a:response"] : undefined;
  if (!isJsonObject(response) || (response["kind"] !== "status-update" && response["kind"] !== "task")) return undefined;
  const status = response["status"];
  return stringMember(memberOf(status, "message"), "role") === "user" ? undefined : stringMember(status, "state");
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

/** Writes one chunk of streamed text or thinking to its source's open block. */
type StreamedPart = (kind: "text" | "reasoning", text: string, signature: string | undefined, remoteTaskState: string | undefined, citations?: AgCitation[]) => void;

/** A block a source is streaming: its chunks are deltas of one block. */
interface StreamBlock {
  readonly kind: "text" | "reasoning";
  readonly id: string;
  readonly messageId: string;
  readonly remoteTaskState: string | undefined;
  text: string;
  signature: string | undefined;
  /** The citations its chunks brought, once each, by their JSON: ADK sends a
   *  call's grounding metadata again on later events. */
  readonly citations: Map<string, AgCitation>;
  /** A chunk with a finishReason came: the source's next chunk is another call's. */
  finished: boolean;
}

/** Whether a part holds the text of a summary ADK had written of older events. A chunk of one, which ADK
 *  does not send, streams as any text does. */
function isSummaryText(event: AdkEvent, part: AdkPart): part is AdkPart & { text: string } {
  return event.isCompacted === true && event.partial !== true && part.thought !== true && typeof part.text === "string" && part.text !== "";
}

/** The text of a summary's event, as its compaction blocks hold it. */
function summaryTextOf(event: AdkEvent): string {
  return (event.content?.parts ?? []).flatMap((part) => (isSummaryText(event, part) ? [part.text] : [])).join("");
}

/** The text of a content whose parts hold nothing else; undefined for any other, and for none. */
function plainText(content: JsonValue | undefined): string | undefined {
  const parts = memberOf(content, "parts");
  if (!Array.isArray(parts)) return undefined;
  const texts = parts.flatMap((part) => (isJsonObject(part) && typeof part["text"] === "string" && Object.keys(part).length === 1 ? [part["text"]] : []));
  return texts.length === parts.length && texts.join("") !== "" ? texts.join("") : undefined;
}

/** Whether a call in a partial event is only a piece of one. The last piece has neither a name nor arguments. */
const isPieceOfCall = (call: { readonly [k: string]: unknown }, isOneOpen: boolean): boolean =>
  call["args"] === undefined && (Array.isArray(call["partialArgs"]) || call["willContinue"] === true || (isOneOpen && typeof call["name"] !== "string"));

function driveAdkPart(
  a: AgentAssembler,
  part: AdkPart,
  index: number,
  nativeIndex: number,
  event: AdkEvent,
  messageId: string,
  turnId: string,
  isPartial: boolean,
  limit: EventReader,
  _assembledToolCalls: Set<string>,
  /** Turns with a call whose arguments stream. */
  streamsCall: Set<string>,
  answeredToolCalls: Set<string>,
  heldResponses: HeldResponses,
  /** The arguments on each call's card, by its id. */
  cards: Map<string, JsonValue>,
  mint: ToolCallMintState,
  nullIdResponseIds: Map<number, string | undefined>,
  blockIds: BlockIdMint,
  progress: RelayedProgress | undefined,
  citations?: AgCitation[],
  stream?: StreamedPart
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
  // The signature of media, of code, or of a server-side tool's call or result
  // stands on the part's own block (SPEC.md §10 item 85 (d)). One that no block
  // below can hold, of a function response or alone in its part, rides this
  // carry as it came (SPEC.md §8 item 8).
  const signatureHasHome = typeof part.text === "string" || (part.thought === true && !thoughtPayload) || stringMember(part.functionCall, "name") !== undefined;
  const ownSignature = !signatureHasHome && typeof part.thoughtSignature === "string" && part.thoughtSignature !== "" ? part.thoughtSignature : undefined;
  const isServerTool = part.toolCall !== undefined || part.toolResponse !== undefined;
  const hasBlock = part.inlineData !== undefined || part.executableCode !== undefined || part.codeExecutionResult !== undefined || part.fileData !== undefined;
  const signed = signedWith(ownSignature);
  if (ownSignature !== undefined && !isServerTool && !hasBlock) unmappedPartFields["thoughtSignature"] = ownSignature;
  if (Object.keys(unmappedPartFields).length > 0) {
    carryRaw(a, messageId, false, unmappedPartFields, limit, isServerTool ? signed : {});
  }

  // ── REASONING (thought:true) → reasoning.start/delta/end + opaque signature ──
  if (part.thought === true && !thoughtPayload) {
    if (stream !== undefined) {
      stream("reasoning", typeof part.text === "string" ? part.text : "", part.thoughtSignature, progress?.parts.has(nativeIndex) === true ? progress.state : undefined);
      return "";
    }
    const id = mintBlockId(blockIds, "reasoning");
    a.reasoningStart(id, messageId);
    // typeof, not `!== undefined`: a JSON-null text is absent (null guard).
    if (typeof part.text === "string" && part.text.length > 0) {
      const remoteTaskState = progress?.parts.has(nativeIndex) === true ? progress.state : undefined;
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
    if (stream !== undefined) {
      stream("text", part.text, part.thoughtSignature, undefined, citations);
      return part.text;
    }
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
    // Streamed arguments, with ADK's switch for them: each event holds a piece, the last one of ADK the whole call. A client
    // gets the whole. If it never comes, ADK has run nothing and keeps nothing of the call either.
    if (isPartial && isJsonObject(part.functionCall) && isPieceOfCall(part.functionCall, streamsCall.has(turnId))) {
      streamsCall.add(turnId);
      return "";
    }
    // A call without a name is no call the wire can hold.
    if (!isJsonObject(part.functionCall) || typeof part.functionCall.name !== "string") {
      carryUnmappableArm(a, messageId, "functionCall", part.functionCall, limit);
      return "";
    }
    const fc = part.functionCall;
    if (asksAboutCall(fc.name)) return ""; // its ask holds what the call says (driveAdkTopLevel)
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
    // The native part's position, not the split one (see splitPayloadParts).
    const providerCallIndex = realId !== null ? undefined : nativeIndex;
    // The native is this push's own copy, and plain JSON (withAtomicPush): copying a long input again takes its time.
    const args: unknown = fc.args ?? {};
    const given: JsonValue = isJsonObject(args) ? args : JsonValue.parse(args);
    const input = fc.name === ADK_REQUEST_INPUT ? asInTheQuestion(given) : given;
    const longRunning =
      event.longRunningToolIds !== undefined && event.longRunningToolIds.includes(toolCallId)
        ? true
        : undefined;
    a.landing(messageId);
    a.toolStart({
      toolCallId,
      name: fc.name,
      index: nativeIndex,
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
    if (realId !== null && asksAboutCall(fr.name)) return ""; // the answer to a question, whose call is no tool of the stream
    const toolCallId = realId ?? nullIdResponseIds.get(index);
    if (toolCallId === undefined) {
      // Orphan response (review finding c-iii): no pending mint exists under
      // this name. Minting a fresh id here would fabricate a dangling
      // tool.done with no matching tool.start — exactly the M47-review bug.
      // A notice says that one came; with `carryOriginal` the response goes
      // along.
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
      a.emitExt("google", "unparsed", unreadNotice({ unit: "part", reason: "unplaced", name: "functionResponse", original: { functionResponse: carriedResponse } }, limit.unread));
      return "";
    }
    // A call has one result in an invoke (spec §5.0 INV-BLOCK). A second one, as ADK before 2.5.0 yields
    // when progressive streaming makes it run a tool twice, rides whole in a block instead.
    if (answeredToolCalls.has(toolCallId)) {
      a.contentBlock(messageId, { type: "provider-raw", vendor: "google", raw: { functionResponse: repeatedResponse(fr, limit) } });
      return "";
    }
    // A JSON-null response is absent (null guard): it was dereferenced below.
    const response = isJsonObject(fr.response) ? fr.response : undefined;
    // A reserved-credential answer carries the client's credential: its content
    // AND its classification use the allowlisted form (see scrubAdkAuthConfig),
    // so nothing omitted can resurface through errorText.
    const carried = fr.name === ADK_REQUEST_CREDENTIAL ? scrubbedResponse(fr.response) : withKnownReport(response, limit);
    // ADK's own sentence says it too: beside another call's result, ADK (from 2.5.0) takes the names off the event.
    // Without an id nothing pairs the question with the call, so such a response goes out as it comes.
    const waits = isAdkPausePlaceholder(toolCallId, event.actions) || isMarkedWaiting(toolCallId, event) || (realId !== null && response?.["error"] === ADK_CONFIRMATION_PENDING_ERROR && classifyFunctionResponse(response).outcome === "ok");
    const unmapped = functionResponseCarry(fr);
    const readResult = (): FunctionResponseToolDoneFields & ToolResultClassification => {
      try {
        return { ...functionResponseToToolDoneFields(fr.name, carried), ...classifyFunctionResponse(carried, waits) };
      } catch {
        return { content: [], outcome: "error", isError: true, errorText: UNREADABLE };
      }
    };
    const emit = (): void => {
      answeredToolCalls.add(toolCallId);
      if (unmapped !== undefined) {
        a.contentBlock(messageId, { type: "provider-raw", vendor: "google", raw: limit.records(reduceCarried(unmapped)) });
      }
      // A result for a call this invoke never opened (spec §5.0 INV-XINV): ADK's
      // resume processors re-run a call an earlier invoke paused on and yield
      // its response in the resuming invoke. It lands in its own role:"tool"
      // message, whose id derives from this invoke's turn as well, so a call id
      // reused across invokes still names a fresh message. A null-id response
      // resolves a call minted in this invoke and never takes this path.
      const resultMessageId =
        realId !== null && !_assembledToolCalls.has(toolCallId) ? `${turnId}:${toolCallId}:result` : undefined;
      a.toolDone({
        toolCallId,
        // SPEC §8.0 item 25: see classifyFunctionResponse.
        ...readResult(),
        // The tool's result is the answer: ADK asks the model no more. A call that asks for a yes has the mark for its wait.
        ...(!waits && event.actions?.skipSummarization === true ? { skipSummarization: true } : {}),
        turnId,
        ...(resultMessageId !== undefined ? { messageId: resultMessageId } : {}),
        providerMetadata:
          fr.thoughtSignature !== undefined && fr.thoughtSignature.length > 0
            ? AgProviderMeta.parse({ google: { thoughtSignature: fr.thoughtSignature } })
            : undefined,
      });
    };
    // A call that waits has no result yet: its first response only says so, or holds what the tool returned beside its
    // request. It is held, and goes out only if the turn does not pause for this call (releaseHeld). A later response
    // takes its place.
    const held = heldResponses.get(turnId) ?? new Map();
    heldResponses.set(turnId, held);
    held.delete(toolCallId);
    if (waits) held.set(toolCallId, { source: aggregateWindowKey(turnId, event), emit });
    else emit();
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
        inlineDataBlock({ mimeType, data, ...(displayName !== undefined ? { displayName: publicTitle(displayName) } : {}) }, ownSignature),
      );
    } else {
      carryUnmappableArm(a, messageId, "inlineData", part.inlineData, limit, signed);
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
        ...signed,
      });
    } else {
      carryUnmappableArm(a, messageId, "executableCode", part.executableCode, limit, signed);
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
        ...signed,
      });
    } else {
      carryUnmappableArm(a, messageId, "codeExecutionResult", part.codeExecutionResult, limit, signed);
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
        ...signed,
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
      carryUnmappableArm(a, messageId, "fileData", part.fileData, limit, signed);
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
  carriedModelVersion: Map<string, string>,
  messageModel: () => string | undefined,
  lastPlaces: { turnId: string; readonly byAuthor: Map<unknown, string> },
  turnClosed: boolean,
  afterTurn: boolean,
  addedSources: ReadonlyArray<{ id: string; index: number; chunk: JsonValue }>,
  carryErrorText: boolean,
  carryDocumentAddress: boolean,
  personSays: (turnId: string, block: AgBlock) => void,
  sentText: string | undefined,
  limit: EventReader,
  isShown: (box: string) => boolean,
): void {
  /** A question of ADK's: what a client gets now and what the paused close names is the same. */
  const tellAsk = (turn: string, made: AgPausedAsk): void => {
    const ask = publicAsk(made, HOW_A_QUESTION_IS_READ);
    a.emit({ type: "hitl.ask", ...ask });
    trackPendingAsk(pendingAsks, turn, ask);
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
    const block: AgBlock = { type: "text", text: t.text, _meta: { "agjson/transcription": { role, kind: "transcription" } } };
    if (role === "input") personSays(turnId, block);
    else a.contentBlock(messageId, block);
  }

  // `interrupted` → turn.abort is closed in drive(), after this event's own
  // content and carries (see closeInterrupted), never here mid-event.

  // ── prompt block → prompt.blocked: one record per block event while the turn
  // is open, never after its terminal. A record runs before the close logic, so
  // it precedes the terminal the same event may bring; the terminal itself is
  // unchanged. An event carrying promptFeedback is recorded from it (a
  // dual-shape event records once); otherwise ADK's own shape records: a treated
  // errorCode with no finishReason and no content (adkPromptBlockReason), reason
  // mapped as below and no safety, since that event carries no ratings.
  if (turnClosed) {
    // no record after the turn's terminal
  } else if (event.promptFeedback?.blockReason !== undefined) {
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
    // lossless finishReason takes no finishReasonRaw. No ADK-built event
    // carries promptFeedback at @google/adk 2.1.0, so this arm serves events
    // built elsewhere; ADK's own shape is the branch below.
    a.emit({
      type: "prompt.blocked",
      reason,
      ...(reason === "other" ? { reasonRaw: blockReason } : {}),
      ...(safety !== undefined ? { safety } : {}),
    });
  } else {
    const blockReason = adkPromptBlockReason(event);
    if (blockReason !== undefined) {
      const reason = mapBlockReason(blockReason);
      a.emit({ type: "prompt.blocked", reason, ...(reason === "other" ? { reasonRaw: blockReason } : {}) });
    }
  }

  // ── groundingMetadata → source + display.required ──────────────────────────
  // groundingSupports (per-segment citations) are handled BEFORE this function
  // runs — collected by `mapGroundingCitations` and attached to the streamed text
  // block's `text.end.citations` in `drive()`/`driveAdkPart` (audit M22: was N
  // id-less per-segment supplement blocks, one per grounding segment).
  if (event.groundingMetadata !== undefined) {
    const gm = event.groundingMetadata;
    // chunkIndex rides where the id's number is not the chunk's own index.
    for (const { id, index, chunk } of addedSources) {
      a.emit({ type: "source", sourceId: id, ...groundingSource(chunk, carryDocumentAddress), ...(id !== `grounding_${index}` ? { chunkIndex: index } : {}) });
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
  // adk_request_credential or adk_request_confirmation, or a long-running
  // get_user_choice. Each yields ONE ask. That of a confirmation or a credential
  // names the call that waits (toolCallId), and in metadata.requestCallId the
  // reserved call, under whose id ADK takes the answer. When items 12/18 surface the
  // same request (actions keyed by the original id), the reserved call's ask is
  // the one: the original id is recorded, and those loops skip it. On the real
  // engine the reserved call arrives before, or on the same event as, those
  // actions. Deduped by id across the partial/aggregate re-send.
  if (event.partial !== true) {
    for (const part of event.content?.parts ?? []) {
      const fc = part.functionCall;
      if (!isJsonObject(fc)) continue;
      const name = fc["name"];
      const args = isJsonObject(fc["args"]) ? fc["args"] : {};
      const callId = stringMember(fc, "id");
      const chooses = name === ADK_USER_CHOICE && callId !== undefined && event.longRunningToolIds?.includes(callId) === true && Array.isArray(args["options"]) && args["options"].every((option) => typeof option === "string");
      if (name !== ADK_REQUEST_INPUT && !asksAboutCall(name) && !chooses) continue;
      if (callId === undefined || callId.length === 0 || reserved.asked.has(callId)) continue;
      reserved.asked.add(callId);
      const { ask, originalId } = reservedCallAsk(String(name), callId, args, limit, reserved.unshown.has(callId) || isOtherThanCard(args, reserved.cards));
      if (originalId !== undefined) {
        const originals = reserved.originalsByTurn.get(turnId) ?? new Set<string>();
        originals.add(originalId);
        reserved.originalsByTurn.set(turnId, originals);
      }
      tellAsk(turnId, ask);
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
      for (const [callId, authConfig] of Object.entries(actions.requestedAuthConfigs)) {
        if (askedOriginals?.has(callId) === true) continue;
        const view = adkAuthConfigView(authConfig);
        const ask: AgPausedAsk = {
          askId: `auth_${callId}`,
          kind: "auth",
          toolCallId: callId,
          ...(view !== undefined ? { authConfig: view } : {}),
          metadata: { authConfig: scrubAdkAuthConfig(JsonValue.parse(authConfig)) },
        };
        tellAsk(turnId, ask);
      }
    }
    // actions.requestedToolConfirmations asks nobody: a person is asked where ADK itself makes a request, an
    // adk_request_confirmation call (spec §8.0 items 18 and 26). In a live session, and where a tool asks again after a no,
    // ADK makes none, and no answer could reach it.
    // One state.delta per native state change, partial events included; see
    // scrubStateMap for the entries it omits. ADK gives every event a
    // stateDelta, so one that is empty, or of which nothing remains, says
    // nothing and is not sent (spec §8.0 item 28 (b)).
    if (actions.stateDelta !== undefined) {
      const patch = scrubStateMap(actions.stateDelta);
      if (!isEmptyObject(patch)) a.emit({ type: "state.delta", patch });
    }

    const unmappedActions: { [k: string]: JsonValue } = {};
    // ADK's createEventActions() gives EVERY event an empty artifactDelta
    // (events/event_actions.js, @google/adk 2.1.0), so an empty object is not
    // carried: it says nothing, and carrying it put a provider-raw block on
    // every event (the per-event carry SPEC §8.0 item 23 declines). Any other
    // value, including a null or non-object one from a stored native, is
    // carried verbatim as before.
    const artifactDelta: unknown = actions.artifactDelta;
    if (artifactDelta !== undefined && !(isJsonObject(artifactDelta) && Object.keys(artifactDelta).length === 0))
      unmappedActions["artifactDelta"] = JsonValue.parse(artifactDelta);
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
    // 2.6.0: setModelResponse is the answer a model gave for the app's output
    // schema, and compaction a summary of earlier session events; both can hold
    // anything a session holds, so both take the node-data reduction.
    // The answer has its place in the turn's result (noteStructuredAnswer). No copy of it rides here when
    // the event holds it as its text or as the tool's result, as ADK's two events do.
    if (actions.setModelResponse !== undefined && !holdsAnswer(event, actions.setModelResponse)) {
      const carried = carryNodeValue(actions.setModelResponse);
      if (carried !== undefined) unmappedActions["setModelResponse"] = carried.value;
    }
    if (actions.compaction !== undefined) {
      // The summary itself is a block; its times, and anything in it but text, ride as they came.
      const summary = afterTurn ? undefined : plainText(memberOf(actions.compaction, "compactedContent"));
      if (summary !== undefined) a.contentBlock(messageId, { type: "compaction", text: summary });
      else if (!afterTurn && memberOf(actions.compaction, "compactedContent") === undefined) a.contentBlock(messageId, { type: "compaction" }); // its text stayed on the server
      const carried = carryNodeValue(summary === undefined || !isJsonObject(actions.compaction) ? actions.compaction : Object.fromEntries(Object.entries(actions.compaction).filter(([key]) => snakeKey(key) !== "compacted_content")));
      if (carried !== undefined) unmappedActions["compaction"] = carried.value;
    }
    if (Object.keys(unmappedActions).length > 0) {
      carryRaw(a, messageId, afterTurn, unmappedActions, limit);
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
  // `author`/`timestamp` are ALSO real AdkEvent fields (same manifest
  // inventory) but are DELIBERATELY NOT folded into this bag (`author` is read
  // only by the aggregate window: its key, aggregateWindowKey, and the
  // same-author lookup in windowCandidates).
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
  // Where in the run an event comes from. A Workflow and a ParallelAgent put it on every chunk of a
  // streamed response, so a partial event carries it only when the last event of the same author in
  // this turn had another. The author's text is in a text block of its own, so a reader still knows which
  // place each chunk belongs to when the chunks of several agents alternate.
  const place: { [k: string]: JsonValue } = {};
  if (event.candidateIndex !== undefined) place["candidateIndex"] = event.candidateIndex;
  if (event.branch !== undefined) place["branch"] = event.branch;
  if (event.nodeInfo !== undefined) place["nodeInfo"] = JsonValue.parse(event.nodeInfo);
  if (event.isolationScope !== undefined) place["isolationScope"] = JsonValue.parse(event.isolationScope);
  const placeKey = canonicalJson(place);
  if (lastPlaces.turnId !== turnId) {
    lastPlaces.turnId = turnId;
    lastPlaces.byAuthor.clear();
  }
  const newPlace = event.partial !== true || turnClosed || lastPlaces.byAuthor.get(event.author) !== placeKey;
  lastPlaces.byAuthor.set(event.author, placeKey);
  const carryPlace = (...members: string[]): void => {
    for (const member of members) if (newPlace && place[member] !== undefined) unmappedEvent[member] = place[member];
  };
  carryPlace("candidateIndex", "branch");
  // A message names the model of the event that opened it (modelNameOf), so only another name is carried
  // here. For a partial event, only when it differs from the last one its message had: @google/adk 2.7.0
  // puts the name on every chunk of a streamed response, and the Live API's chunks had it before.
  if (event.modelVersion !== undefined) {
    const last = carriedModelVersion.get(turnId);
    if (event.modelVersion !== messageModel() && !((event.partial === true || turnClosed) && last === event.modelVersion)) unmappedEvent["modelVersion"] = event.modelVersion;
    carriedModelVersion.set(turnId, event.modelVersion);
  }
  if (event.interactionId !== undefined) unmappedEvent["interactionId"] = event.interactionId;
  // 2.6.0 LlmResponse fields: context-cache accounting and log probabilities.
  if (event.cacheCreationTokenCount !== undefined)
    unmappedEvent["cacheCreationTokenCount"] = JsonValue.parse(event.cacheCreationTokenCount);
  if (event.cacheMetadata !== undefined) unmappedEvent["cacheMetadata"] = JsonValue.parse(event.cacheMetadata);
  if (event.avgLogprobs !== undefined) unmappedEvent["avgLogprobs"] = JsonValue.parse(event.avgLogprobs);
  if (event.logprobsResult !== undefined) unmappedEvent["logprobsResult"] = JsonValue.parse(event.logprobsResult);
  // CompactedEvent subtype projection (1.5.0 peer bump; see the AdkEvent
  // field docs). A run of an agent with `contextCompactors` yields it (run on
  // 2.6.0 and 2.7.0), its text in `content` and again in `compactedContent`:
  // the second copy is left out when the blocks hold the same. `isScratchpad`
  // present-checks (never truthiness) so an explicit `false` still rides.
  if (event.isCompacted !== undefined) unmappedEvent["isCompacted"] = event.isCompacted;
  if (event.startTime !== undefined) unmappedEvent["startTime"] = event.startTime;
  if (event.endTime !== undefined) unmappedEvent["endTime"] = event.endTime;
  const record = event.actions?.compaction;
  if (event.isCompacted === true && event.partial !== true && !afterTurn && event.compactedContent === undefined && summaryTextOf(event) === "" && (record === undefined || record === null)) a.contentBlock(messageId, { type: "compaction" });
  if (event.compactedContent !== undefined) {
    // ADK's own event for a summary made after a run holds it in its actions as well.
    const inBlocks = summaryTextOf(event) || (afterTurn ? "" : plainText(memberOf(event.actions?.compaction, "compactedContent")) ?? "");
    const copied = typeof event.compactedContent === "string" && event.compactedContent !== "" && event.isCompacted === true;
    // The event of a stored session can hold the copy alone.
    if (copied && inBlocks === "" && !afterTurn) a.contentBlock(messageId, { type: "compaction", text: event.compactedContent });
    else if (!copied || event.compactedContent !== inBlocks) unmappedEvent["compactedContent"] = event.compactedContent;
  }
  if (event.isScratchpad !== undefined) unmappedEvent["isScratchpad"] = event.isScratchpad;
  // Workflow-plane quartet (2.0.0 peer bump; see the AdkEvent field docs):
  // stamped only by dist/esm/workflow/* (and round-tripped by the Vertex
  // session service); a plain LlmAgent runAsync stream carries it only via a
  // NodeTool. It fires on every Workflow invoke (the e2e workflow capture
  // agent, observed offline on the real 2.1.0 engine). Present-checks
  // throughout (`route` may legitimately be `false`/`0`; `output` may be any
  // JSON value incl. null); `nodeInfo` rides above, as a WHOLE object. `nodeInfo` is
  // also READ by maybeCloseTurn's per-event gate and by isAdkPauseEnd.
  // An agent's step: ADK gives its whole answer again as the step's value, and says so in nodeInfo.
  if (event.output !== undefined && !(event.nodeInfo?.messageAsOutput === true && typeof event.output === "string" && event.output === sentText)) {
    const carried = carryNodeValue(event.output);
    if (carried !== undefined) unmappedEvent["output"] = carried.value;
  }
  if (event.route !== undefined) unmappedEvent["route"] = JsonValue.parse(event.route);
  carryPlace("nodeInfo", "isolationScope");
  if (event.citationMetadata !== undefined)
    unmappedEvent["citationMetadata"] = withCitedLinks(JsonValue.parse(event.citationMetadata));
  const grounding = { ...groundingSupportsCarry(event.groundingMetadata), ...searchQueries(event.groundingMetadata, isShown) };
  if (Object.keys(grounding).length > 0) unmappedEvent["groundingMetadata"] = grounding;
  if (event.customMetadata !== undefined) {
    const kept = carriedMetadata(JsonValue.parse(event.customMetadata));
    if (kept !== undefined) unmappedEvent["customMetadata"] = kept;
  }
  // A message that is no in-band invocation error (spec §8.0 item 35, which
  // maps the code and message as a pair): what goes out in its place rides here
  // (statementFor), with the code when it is one, a number or a boolean.
  const message: unknown = event.errorMessage;
  if (inBandErrorOf(event, carryErrorText) === undefined && message !== undefined && message !== null) {
    const code: unknown = event.errorCode;
    const own = typeof code === "number" || typeof code === "boolean" ? code : publicErrorCode(code);
    if (own !== undefined) unmappedEvent["errorCode"] = own;
    unmappedEvent["errorMessage"] = statementFor(code, message, event, carryErrorText) ?? REQUEST_FAILED;
  }
  // The same failure in Python's spelling, which the facet does not map: the
  // block says that there was one.
  const pythonMessage: unknown = Reflect.get(event, "error_message");
  if ((message === undefined || message === null) && typeof pythonMessage === "string" && pythonMessage !== "")
    unmappedEvent["error_message"] = statementFor(event.errorCode, pythonMessage, event, carryErrorText) ?? REQUEST_FAILED;
  if (Object.keys(unmappedEvent).length > 0) {
    carryRaw(a, messageId, afterTurn, unmappedEvent, limit);
  }
}

// ─── stateful factory: createAdkNormalizer ────────────────────────────────────
/**
 * The schema revisions this package can emit for: what the option `target` accepts. Today that
 * is its own only. It can be read without creating a normalizer.
 *
 * @beta
 */
export const ACCEPTED_REVISIONS: readonly string[] = Object.freeze([AGJSON_VERSION]);

/** Options for {@link createAdkNormalizer}. */
export interface AdkNormalizerOptions extends ToolViewOptions, GrantModeOptions {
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
  /**
   * `true` sends the words of a failure that ADK, the runtime or a provider
   * wrote: of an error, and of a tool that failed. Without it a fixed text goes
   * out, with the code, and only your server has the reason. With it, known forms
   * of keys, tokens and passwords are still removed; a value without a known form
   * can't be recognised. Anything but `true` or `false` throws an
   * `UnsupportedOptionError` here.
   *
   * @beta
   */
  carryErrorText?: boolean;
  /**
   * Send clients the text of a summary that ADK had a model write of a long conversation. By default they get only
   * the sign that there was one, and the times it covers.
   */
  carrySummary?: boolean;
  /**
   * Tell clients where a document that a search tool found is kept (`gs://…`, or the link of a page). By default they get
   * its title and page number. Turn it on if your agent searches a public website and your clients show its links.
   *
   * @beta
   */
  carryDocumentAddress?: boolean;
  /**
   * Send clients what this version can't read: an event that is none of ADK's, a result without a call id that matches no open call, a part of
   * a kind it does not know, and an unknown member in a record of Google or ADK that goes out whole; less known forms of
   * keys. By default none of it is sent, and a short notice tells what it was, why, and at most the name of its kind.
   *
   * @beta
   */
  carryOriginal?: boolean;
  /**
   * How many events that can't be read a very long run survives, a whole number from 0 to 16. Without it: 2. Each one
   * costs about as much memory and time again as the package itself, once the run is past 5,000 events. A run shorter
   * than that survives any number. Any other value throws an `UnsupportedOptionError` here.
   *
   * @beta
   */
  spares?: number;
  /**
   * The schema revision to emit for, when a client reads an older one: a value of
   * {@link ACCEPTED_REVISIONS}. Leave it out for this package's own schema. A value that is not
   * on the list throws an `UnsupportedRevisionError` here, not later in the stream.
   *
   * @beta
   */
  target?: string;
}

/**
 * The host-completion event (SPEC §8.0 host obligation 4): `{ type: "__host_complete__", result? }`. `result` is the
 * structured answer of the run, when your app has checked one: it is the turn's result (`turn.done.outcome.result`), also
 * in place of the one that ADK names.
 */
export const ADK_HOST_COMPLETE_TYPE = HOST_COMPLETE;

/**
 * Says of one call, by its id, that it waits for its result from your client: `{ type: "__host_open_call__", toolCallId }`.
 * Push it before `__host_complete__`, with the option `hostCompletion`. The turn then closes as `paused` and names the call in
 * `outcome.openCalls`, as it does by itself for a `LongRunningFunctionTool`. It is for calls of which ADK's events don't say
 * that they wait, as with ADK's setting `pauseOnToolCalls`. A call that has a result, or that the open turn doesn't hold, can't
 * be named, and neither can one whose details can't all be shown: a notice (`ext.google.unparsed`) goes out in its place.
 */
export const ADK_HOST_OPEN_CALL = "__host_open_call__";

/** What stands on the wire for a report of the host that is none by its form. It repeats nothing of it. */
const MALFORMED_REPORT = "A report of the app could not be read.";

/**
 * SPEC §8.0 host obligation 1: when the ADK runtime THROWS instead of ending
 * the stream (e.g. for a graph Workflow node's unrecovered error; its LLM-call
 * limit is an in-band error instead), the host catches it and pushes
 * `{ type: "__host_error__", code, message, usage?, invocationId? }`. The
 * open turn closes `turn.error` with that code and message and the turn's
 * usage plus `usage`, which covers only work the stream did not report (so
 * a host passes the usage of unreported work, never a total); a turn whose
 * pause was signalled closes paused first, and the error then closes on a
 * new top-level turn (spec §8.0 item 26). The shape matches the OpenAI
 * facet's sentinel. The message
 * goes to whoever reads the stream, so a host writes it itself and never passes
 * on the caught one. The caught Error may be the sentinel (`Object.assign(err,
 * { type: "__host_error__", code })`), and then a fixed text stands for its
 * message, unless the option `carryErrorText` is on.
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
// ─── ADK in-band invocation errors (spec §8.0 item 35) ───────────────────────
// ADK yields an in-band invocation error (errorCode AND errorMessage) without
// ending the invocation: a SequentialAgent runs its next sub-agent, a Workflow
// node retries, a callback or a further model round follows. So the turn never
// closes on one: the push() that receives it emits the non-terminal `error`
// event, and the invocation's turn closes with one turn.error at the
// invocation's end (the host-completion event, a host-terminal event or
// flush()), never as success.

/** The `errorCode` of the seal `@google/adk` (2.3.0, `runAsync`) appends when
 *  a client abort ends the invocation (events/abort_events.js, read by ADK's
 *  own `isAbortEvent` on this value alone). */
const ADK_ABORT_SEAL_CODE = "INVOCATION_ABORTED";

/** Spec §8.0 item 35: the client-abort seal is keyed on its `errorCode` value
 *  alone, never on content or author (a seal with no call to answer carries
 *  no content). It is outside item 35. */
function isAbortSeal(event: AdkEvent): boolean {
  return event.errorCode === ADK_ABORT_SEAL_CODE;
}

/** A failure as the facet emits it. */
type PublicFailure = { readonly code?: string; readonly message: string; readonly retriable?: true };

/** An in-band invocation error as the facet emits it, and its native words. */
type InBandError = PublicFailure & { /** What a repeat is recognised by: the words ADK gave, never emitted, or the statement that stands for them (items 35 and 36). */ readonly native: string };

/** Spec §8.0 item 35: an in-band invocation error carries both errorCode and
 *  errorMessage. The client-abort seal is not one. */
function inBandErrorOf(event: AdkEvent, carry: boolean): InBandError | undefined {
  if (isAbortSeal(event)) return undefined;
  const code: unknown = event.errorCode;
  const message: unknown = event.errorMessage;
  // Looser than isErrorCode on purpose: a code that is a blank string still
  // closes the turn as an error. It is no code for the message, though, so the
  // error has the fixed statement and no code. A relay failure keeps its code,
  // and its message is its statement.
  if (typeof code !== "string" || typeof message !== "string") return undefined;
  const text = statementFor(code, message, event, carry) ?? message;
  const own = publicErrorCode(code);
  return { ...(own !== undefined ? { code: own } : {}), message: text, native: isStatement(text) ? text : message, ...(canPass(code, message) ? { retriable: true } : {}) };
}

/** Whether a failure can pass by itself, by the HTTP status of the model's server: a limit on requests, an overload, a fault
 *  there. ADK gives the status as the code, but not for a limit: that one has the code of an unknown error, and a text that
 *  begins with ADK's own advice for it (models/google_llm.js, 2.7.0). */
const canPass = (code: string, message: string): boolean => ["408", "429", "500", "502", "503", "504"].includes(code) || message.startsWith(ADK_LIMIT_ADVICE);
const ADK_LIMIT_ADVICE = "\nOn how to mitigate this issue, please refer to:\n\nhttps://google.github.io/adk-docs/agents/models/google-gemini/#error-code-429-resource_exhausted\n";

/** The previous event of one source, for item 35's SSE repeat: whether it
 *  carried `partial: false`, the in-band error it carried, its usage report,
 *  and the slot that report took among the turn's counted reports (absent when
 *  it was not counted). */
interface PreviousSourceEvent {
  partialFalse: boolean;
  error: InBandError | undefined;
  usage: NonNullable<AdkEvent["usageMetadata"]> | undefined;
  usageSlot: number | undefined;
}

/** An in-band invocation error seen on one source, for item 35's relay
 *  repeat: its code and native message, and its usage report and `a2a:task_id`
 *  entry as sorted-key JSON ("" when absent). */
interface InBandErrorRecord {
  code: string | undefined;
  message: string;
  usage: string;
  taskId: string;
}

/** The record item 35's relay repeat compares for one in-band error. */
function inBandErrorRecord(event: AdkEvent, error: InBandError): InBandErrorRecord {
  const metadata: unknown = event.customMetadata;
  return {
    code: error.code,
    message: error.native,
    usage: event.usageMetadata !== undefined ? canonicalJson(JsonValue.parse(event.usageMetadata)) : "",
    taskId: isJsonObject(metadata) && Object.hasOwn(metadata, "a2a:task_id") ? canonicalJson(metadata["a2a:task_id"] ?? null) : "",
  };
}

/** Item 35's relay repeat: `RemoteA2AAgent` stamps an `a2a:request` entry on
 *  each relayed event that carries `turnComplete: true`, and at @google/adk
 *  2.1.0 it reports a remote failure that carries no content only in that
 *  closing event, so one failure can reach the facet twice. The closing event
 *  repeats an earlier in-band error of the same source when the code, message
 *  and usage report are equal (an absent report matches only an absent one)
 *  and both carry the same `a2a:task_id` entry, present on both. */
function isRelayRepeat(event: AdkEvent, record: InBandErrorRecord, earlier: readonly InBandErrorRecord[]): boolean {
  const metadata: unknown = event.customMetadata;
  if (event.turnComplete !== true || !isJsonObject(metadata) || !Object.hasOwn(metadata, "a2a:request")) return false;
  if (record.taskId === "") return false;
  return earlier.some(
    (e) => e.taskId === record.taskId && e.code === record.code && e.message === record.message && e.usage === record.usage,
  );
}

/** Whether an event is a relayed A2A Message in the user role: its
 *  `a2a:response` record is a message whose role is "user". It is text the
 *  peer sent as a user turn, never the relaying agent's model output. The
 *  record is read, not the content, so a Message with no parts (ADK builds no
 *  content for it) is recognised too. */
function isRelayedUserMessage(event: AdkEvent): boolean {
  const metadata: unknown = event.customMetadata;
  if (!isJsonObject(metadata)) return false;
  const response: unknown = metadata["a2a:response"];
  return isJsonObject(response) && response["kind"] === "message" && response["role"] === "user";
}

/** The author an event's aggregate windows are keyed under: its own, except
 *  for a relayed user Message, which is keyed "user". @google/adk 2.4.0
 *  authored that event "user"; from 2.5.0 RemoteA2AAgent authors it as itself
 *  (esm dist a2a/event_converter_utils.js messageToAdkEvent, :72 at 2.4.0 and
 *  :77 at 2.5.0). Under the agent's author the peer's text was read as the
 *  agent's aggregate resend (cut to a suffix, or dropped), it closed the
 *  window the agent's true aggregate then needed, and it shared the agent's
 *  in-band error source. ADK reserves "user" as an author (esm dist
 *  agents/base_agent.js:389-391 at 2.5.0), so no agent's own windows share
 *  that key. */
function windowAuthorOf(event: AdkEvent): unknown {
  return isRelayedUserMessage(event) ? "user" : event.author;
}

/** The aggregate window's key: the turn plus the event's source (author,
 *  branch and node path). A missing or non-string value is its own key, never
 *  equal to an empty string. */
function aggregateWindowKey(turnId: string, event: AdkEvent, stream: string | null = relayStreamOf(event)): string {
  const author: unknown = windowAuthorOf(event);
  const branch: unknown = event.branch;
  const path: unknown = event.nodeInfo?.path;
  return JSON.stringify([
    turnId,
    typeof author === "string" ? author : null,
    typeof branch === "string" ? branch : null,
    typeof path === "string" ? path : null,
    stream,
  ]);
}

/** What a relayed event is, read from the native relay record ADK's
 *  RemoteA2AAgent attaches: its A2A task (the `a2a:task_id` entry, null when
 *  the reply carried none) and its stream, one artifact's chunks and their
 *  aggregate (`artifact:<id>`), the status messages (`status`), or a Task or
 *  Message that restates the task (`snapshot`). null for an event that is not
 *  relayed. */
function relayOf(event: AdkEvent): { task: string | null; stream: string } | null {
  const metadata: unknown = event.customMetadata;
  if (!isJsonObject(metadata)) return null;
  const response: unknown = metadata["a2a:response"];
  if (!isJsonObject(response)) return null;
  const taskId: unknown = metadata["a2a:task_id"];
  const task = typeof taskId === "string" ? taskId : null;
  const kind: unknown = response["kind"];
  const artifact: unknown = response["artifact"];
  if (kind === "artifact-update" && isJsonObject(artifact) && typeof artifact["artifactId"] === "string")
    return { task, stream: `artifact:${artifact["artifactId"]}` };
  if (kind === "status-update") return { task, stream: "status" };
  if (kind === "task" || kind === "message") return { task, stream: "snapshot" };
  return null;
}

/** The window-key part of a relayed stream: the task and the stream, so a new
 *  relay pass (a new A2A task) never reads the windows of an earlier one. */
function relayStreamKey(task: string | null, stream: string): string {
  return JSON.stringify([task, stream]);
}

/** The A2A stream a relayed event belongs to, scoped by its task; null for
 *  every event that is not relayed. */
function relayStreamOf(event: AdkEvent): string | null {
  const relay = relayOf(event);
  return relay === null ? null : relayStreamKey(relay.task, relay.stream);
}

/** The open windows a non-partial event reads and closes: the one under its
 *  own key; else, for an event without a branch, every open window of the
 *  same turn, author and node path. `own`, `relay` and `wantStream` are the
 *  event's own window key, relay record and relay stream, read once by the
 *  caller. */
function windowCandidates(
  windows: ReadonlyMap<string, string>,
  turnId: string,
  event: AdkEvent,
  own: string,
  relay: { task: string | null; stream: string } | null,
  wantStream: string | null,
): string[] {
  if (windows.has(own)) return [own];
  // A relayed artifact with no chunks of its own can repeat the status text
  // of its own task (a peer that sends its answer as status messages, then
  // the same text as its final artifact).
  if (relay !== null && relay.stream.startsWith("artifact:")) {
    const status = aggregateWindowKey(turnId, event, relayStreamKey(relay.task, "status"));
    if (windows.has(status)) return [status];
  }
  if (typeof event.branch === "string") return [];
  return sourceWindows(windows, turnId, event, true)
    .filter(([, stream]) => stream === wantStream)
    .map(([key]) => key);
}

/** The open windows of the source of an event, as [key, stream] pairs: the
 *  same turn, author and node path, and the same branch unless anyBranch. */
function sourceWindows(windows: ReadonlyMap<string, string>, turnId: string, event: AdkEvent, anyBranch: boolean): Array<[string, unknown]> {
  const author: unknown = windowAuthorOf(event);
  const branch: unknown = event.branch;
  const path: unknown = event.nodeInfo?.path;
  const wantAuthor = typeof author === "string" ? author : null;
  const wantBranch = typeof branch === "string" ? branch : null;
  const wantPath = typeof path === "string" ? path : null;
  const out: Array<[string, unknown]> = [];
  for (const key of windows.keys()) {
    const parsed: unknown = JSON.parse(key);
    if (
      Array.isArray(parsed) &&
      parsed[0] === turnId &&
      parsed[1] === wantAuthor &&
      (anyBranch || parsed[2] === wantBranch) &&
      parsed[3] === wantPath
    )
      out.push([key, parsed[4]]);
  }
  return out;
}

/** The windows a relayed Task or Message restates: its task's open artifact
 *  windows, in the order they opened, and its task's status window. */
function snapshotWindows(
  windows: ReadonlyMap<string, string>,
  turnId: string,
  event: AdkEvent,
  task: string | null,
): { artifacts: string[]; status: string[] } {
  const own = sourceWindows(windows, turnId, event, false);
  const artifacts = own.filter(([, stream]) => {
    if (typeof stream !== "string") return false;
    const parsed: unknown = JSON.parse(stream);
    return Array.isArray(parsed) && parsed[0] === task && typeof parsed[1] === "string" && parsed[1].startsWith("artifact:");
  });
  const status = relayStreamKey(task, "status");
  return { artifacts: artifacts.map(([key]) => key), status: own.filter(([, stream]) => stream === status).map(([key]) => key) };
}

/** The streamed text a relayed Task or Message is read against. ADK renders a
 *  Task as its artifacts' parts, then its status message's (taskToAdkEvent), so
 *  the snapshot is matched in that order: against the artifacts and the status
 *  text together (a task still in the state it streamed), else the artifacts
 *  alone (its status message is new, and renders), else the status text alone.
 *  The first reading the snapshot repeats is taken; with none, the first. */
function snapshotReading(artifactText: string, statusText: string, text: string): string {
  const readings = [artifactText + statusText, artifactText, statusText].filter((r) => r.length > 0);
  const repeats = (r: string) => text.startsWith(r) || r.startsWith(text) || r.endsWith(text);
  return readings.find(repeats) ?? readings[0] ?? "";
}

/** The relay windows an event of the relaying agent ends without being
 *  relayed itself: ADK's RemoteA2AAgent reports a failed request with an
 *  event of its own (errorMessage, turnComplete, no relay record), which ends
 *  every relayed stream of that author and node path. */
function relayWindowsEndedBy(
  windows: ReadonlyMap<string, string>,
  turnId: string,
  event: AdkEvent,
  relay: { task: string | null; stream: string } | null,
): string[] {
  if (relay !== null) return [];
  if (event.errorMessage === undefined && event.turnComplete !== true) return [];
  return sourceWindows(windows, turnId, event, true)
    .filter(([, stream]) => stream !== null)
    .map(([key]) => key);
}

/** The relay record (`a2a:response`) of an event ADK's RemoteA2AAgent relayed. */
function relayRecordOf(event: AdkEvent): { readonly [k: string]: JsonValue } | undefined {
  const metadata: unknown = event.customMetadata;
  if (!isJsonObject(metadata)) return undefined;
  const response: unknown = metadata["a2a:response"];
  return isJsonObject(response) ? response : undefined;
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

/** ADK's aggregate carrying nothing the facet maps but its text and state:
 *  no usage, grounding or citations, and no metadata entry but the relay's
 *  own (RELAY_BOOKKEEPING_KEYS). ADK merges the chunks' metadata into it,
 *  and a peer's entry can start with "a2a:" too. */
function isBareAdkRelayAggregate(event: AdkEvent): boolean {
  if (!isAdkRelayAggregate(event)) return false;
  if (event.usageMetadata !== undefined || event.groundingMetadata !== undefined || event.citationMetadata !== undefined) return false;
  const metadata: unknown = event.customMetadata;
  return isJsonObject(metadata) && Object.keys(metadata).every((k) => RELAY_BOOKKEEPING_KEYS.has(k));
}

export function createAdkNormalizer(options: AdkNormalizerOptions = {}): Normalizer {
  checkTargetRevision(options.target, ACCEPTED_REVISIONS);
  // The per-invoke id stem, drawn ONCE here, OUTSIDE the inner, so a rebuild
  // re-drives to the same ids and no push() reads randomness.
  const invokeStem = options.invokeId ?? `adk_${mintInvokeNonce()}`;
  const { carryErrorText: carry, carrySummary } = checkCarryOptions(options); // the others of the family have nothing to carry here
  const inner = withAtomicPush(() => createInnerAdkNormalizer(options, invokeStem), { remember: withoutMediaContent, errorMessages: carry, ...(options.spares !== undefined ? { spares: options.spares } : {}) });
  const push = (native: unknown): AgEvent[] => inner.push(withUnshownRequests(thrownErrorAsNative(carrySummary ? native : withoutSummary(native), carry), ADK_REQUEST_CONFIRMATION));
  // What the input converter reports stands before the run's first event, whose invocation it can't know: it waits
  // for that event, so that it is part of the run's turn and not of one beside it.
  let begun = false;
  let reported: { [k: string]: unknown }[] = [];
  const release = (invocationId?: string): AgEvent[] => {
    begun = true;
    const events = reported;
    reported = [];
    return events.flatMap((event) => push(invocationId === undefined ? event : { ...event, invocationId }));
  };
  const whole: Normalizer = {
    push: (native) => {
      if (!begun && isReported(native)) {
        // A copy that can be read safely: the app's own object could throw later, or say something else by then.
        const kept = copyToKeep(native, carry);
        if (isReported(kept)) {
          reported.push(kept);
          return [];
        }
      }
      // What is not of the run, as a question that the app reports, says nothing about when it begins.
      if (!begun && !isOfRun(native)) return push(native);
      if (reported.length === 0) {
        begun = true;
        return push(native);
      }
      return [...release(invocationOf(native)), ...push(native)];
    },
    flush: () => [...release(), ...inner.flush()],
  };
  const asked = new Map<string, string>(); // the tool of each call that ADK asks about: the call itself can stand in an earlier run
  const readAsked = (native: unknown): void => {
    for (const [id, name] of toolsAskedAbout(native)) asked.set(id, name);
  };
  const withModes = (viewed: Normalizer): Normalizer => {
    const made = withGrantModes(viewed, options, (id) => {
      const name = asked.get(id);
      return name === undefined ? undefined : { name };
    });
    if (made === viewed) return viewed;
    return { push: (native) => (readAsked(native), made.push(native)), flush: () => made.flush() };
  };
  if (options.toolView === undefined) return withModes(withToolViews(whole, options));
  const tools = new Map<string, string | undefined>(); // of the results that this push gives out
  const viewed = withToolViews(whole, options, (id) => {
    const name = tools.get(id);
    return name === undefined ? undefined : { name };
  });
  return withModes({
    push: (native) => {
      for (const [id, name] of toolsOfResults(native)) if (!tools.has(id)) tools.set(id, name); // the card shows the first of two results
      const events = viewed.push(native);
      if (reported.length === 0) tools.clear();
      return events;
    },
    flush: () => viewed.flush(),
  });
}

/** A caught Error as a plain native: its message is what the runtime said, not a
 *  text the app wrote, so it goes out as ADK's own words do. Any other value
 *  comes back as it is. Read here, since core reads an Error as plain data before
 *  the inner normalizer sees it. */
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
  let holdsTimes = false;
  try {
    holdsTimes = isJsonObject(record);
  } catch {
    // Even asking whether it is a list throws for a revoked proxy.
  }
  const usage = only(read(native, "usageMetadata"), "number", ["promptTokenCount", "cachedContentTokenCount", "candidatesTokenCount", "thoughtsTokenCount", "toolUsePromptTokenCount", "totalTokenCount"]);
  return {
    ...only(native, "string", ["id", "invocationId", "author", "branch"]),
    ...only(native, "number", ["timestamp", "startTime", "endTime"]),
    ...only(native, "boolean", ["isScratchpad"]),
    ...(Object.keys(usage).length > 0 ? { usageMetadata: usage } : {}),
    ...(holdsTimes ? { actions: { compaction: only(record, "number", ["startTimestamp", "endTimestamp", "start_timestamp", "end_timestamp"]) } } : {}),
    ...(isCompacted || !holdsTimes ? { isCompacted: true } : {}),
  };
}

function thrownErrorAsNative(native: unknown, carry: boolean): unknown {
  const raw = native;
  if (typeof raw !== "object" || raw === null) return native;
  try {
    if (!(raw instanceof Error) && Object.prototype.toString.call(raw) !== "[object Error]") return native;
    const code: unknown = Reflect.get(raw, "code");
    const message: unknown = Reflect.get(raw, "message");
    const text = failureText("request", typeof message === "string" ? message : "", code, carry);
    if (Reflect.get(raw, "type") !== ADK_HOST_ERROR_TYPE) return { ...Object(toJsonValueSafe(raw, { errorMessages: false })), message: text };
    const usage = toJsonValueSafe(Reflect.get(raw, "usage") ?? null);
    return { type: ADK_HOST_ERROR_TYPE, code: typeof code === "string" ? code : "", message: text, ...(usage !== null ? { usage } : {}) };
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

/** How many closed turns the facet still knows, for an event of theirs that comes late. */
const TURNS_KEPT = 64;
/** How many ids of messages it knows. The ids of calls stay for the whole run: a second result can come at any time. */
const IDS_KEPT = 4096;

/** Drops the oldest entries of a Map or Set, so that no more than `limit` stay. */
function keepLatest(kept: { readonly size: number; keys(): Iterable<string>; delete(key: string): boolean }, limit: number): void {
  for (const oldest of kept.keys()) {
    if (kept.size <= limit) return;
    kept.delete(oldest);
  }
}

/** The stream's events, with each block of the agent in the message where it belongs: see `landing`. */
class AgentAssembler extends StreamAssembler {
  /** The message a new block goes into, by the one that its event was given. */
  landing: (messageId: string) => string = (messageId) => messageId;
  override textStart(id: string, messageId: string, ...more: DropTwo<StreamAssembler["textStart"]>): void {
    super.textStart(id, this.landing(messageId), ...more);
  }
  override textDelta(id: string, messageId: string, ...more: DropTwo<StreamAssembler["textDelta"]>): void {
    super.textDelta(id, this.landing(messageId), ...more);
  }
  override textEnd(id: string, messageId: string, ...more: DropTwo<StreamAssembler["textEnd"]>): void {
    super.textEnd(id, this.landing(messageId), ...more);
  }
  override reasoningStart(id: string, messageId: string, ...more: DropTwo<StreamAssembler["reasoningStart"]>): void {
    super.reasoningStart(id, this.landing(messageId), ...more);
  }
  override reasoningDelta(id: string, messageId: string, ...more: DropTwo<StreamAssembler["reasoningDelta"]>): void {
    super.reasoningDelta(id, this.landing(messageId), ...more);
  }
  override reasoningEnd(id: string, messageId: string, ...more: DropTwo<StreamAssembler["reasoningEnd"]>): void {
    super.reasoningEnd(id, this.landing(messageId), ...more);
  }
  override contentBlock(messageId: string, ...more: DropOne<StreamAssembler["contentBlock"]>): void {
    super.contentBlock(this.landing(messageId), ...more);
  }
  /** A block of a person's own message. */
  personBlock(messageId: string, block: AgBlock): void {
    super.contentBlock(messageId, block);
  }
}
type DropOne<F extends (...args: never[]) => unknown> = Parameters<F> extends [unknown, ...infer Rest] ? Rest : never;
type DropTwo<F extends (...args: never[]) => unknown> = Parameters<F> extends [unknown, unknown, ...infer Rest] ? Rest : never;

function createInnerAdkNormalizer(options: AdkNormalizerOptions, invokeStem: string): Normalizer {
  const hostCompletion = options.hostCompletion === true;
  const a = new AgentAssembler();
  const threadId = options.threadId ?? "google";
  // §8.3 per-instance accumulator (replaces the module-level streamedText Map),
  // keyed by aggregateWindowKey (turn + source):
  const streamedText = new Map<string, string>();
  const sentInPieces = new SentInPieces();
  // The windows a state record holds (stateRecordOnly): the source's next
  // event that is neither a chunk, any `partial: false` event (ADK's SSE
  // aggregator and Live path mark their repeats so) nor another state record
  // closes the window first, as the call the record followed had ended; any
  // of those three keeps it open, as the record came from inside the call.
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
  const heldByStateRecord = new Set<string>();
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
  // Per turn: the last modelVersion of its open message (see driveAdkTopLevel).
  const carriedModelVersion = new Map<string, string>();
  // Where in the run each author's last event came from, for one turn only.
  const lastPlaces = { turnId: "", byAuthor: new Map<unknown, string>() };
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
  // The usage reports summed into usageByTurn, in order, so the report that an
  // in-band error's repeat supersedes can be replaced (spec §8.0 item 35).
  const usageReportsByTurn = new Map<string, Array<NonNullable<AdkEvent["usageMetadata"]>>>();
  // Spec §8.0 item 35: per turn, the invocation's first in-band invocation
  // error (errorCode AND errorMessage). The turn never closes on one, never
  // closes as success after one, and closes with one turn.error at the
  // invocation's end.
  const firstInBandError = new Map<string, InBandError>();
  // Per source: the slot of a usage report its model call can still replace
  // (countReport).
  const openCallReport = new Map<string, CallReport>();
  // Sources whose current model call has streamed a chunk with a finishReason.
  const streamEnded = new Set<string>();
  // Sources that streamed text or thinking no finished event has repeated yet.
  const heldText = new Set<string>();
  // Per turn and source (author, branch, node path): the previous event, for
  // item 35's SSE repeat, and the in-band errors seen, for its relay repeat.
  const previousBySource = new Map<string, PreviousSourceEvent>();
  // Per turn, the token count and the agent of its last event, when that event
  // had a finish reason (repeatsClosedReport).
  const lastReport = new Map<string, string>();
  const inBandErrorsBySource = new Map<string, InBandErrorRecord[]>();
  // Per-turn HITL asks emitted by the two `actions.requested*` arms (audit
  // M26) — populated in emission order by `trackPendingAsk` inside
  // `driveAdkTopLevel`. Consulted ONLY by `maybeCloseTurn`'s REAL close path
  // (the is_final_response aggregate); the `flush()` truncation path never
  // reads it — see the comment there.
  const pendingAsks = new Map<string, AgPausedAsk[]>();
  const heldResponses: HeldResponses = new Map();
  let flushing = false;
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
    (pendingAsks.get(turnId)?.length ?? 0) > 0 && (askingAuthors.get(turnId)?.has(event.author) === true || hostAsked.has(turnId));
  // Turns with a question that the host reported: no agent asked it, so any final response while it is open ends the pause.
  const hostAsked = new Set<string>();
  /** The ids of those questions, as many as MOST_ASK_IDS says. */
  const askedByHost = new Set<string>();
  /** The turns that questions opened and no event of a run has gone into. The value: whether the run's first event does. */
  const askTurns = new Map<string, boolean>();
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
  // Turns a final response closed as success before the invocation ended
  // (without the host-completion event only). ADK keeps running after such a
  // final (a SequentialAgent's next sub-agent, a LoopAgent's next iteration),
  // and content that follows opens the next generation of the turn rather
  // than landing after its terminal (spec §8.0: framework content that
  // arrives after a terminal opens a new turn).
  const successClosed = new Set<string>();
  // Turns that closed on the app's word that the run returned: ADK's abort seal says nothing about them any more.
  const hostCompleted = new Set<string>();
  // Turns of a run that the app stopped, that failed, or that ADK's abort seal closed. What still comes of such a run opens
  // and closes nothing: the turn takes no block after its terminal, and a new one would show an answer after the stop.
  const stoppedTurns = new Map<string, { /** The app has heard that something came. */ told: boolean }>();
  // The open turns that have had the `error` event about something the package does
  // not know in an ADK event (see unknown-native.ts), which each turn has at
  // most once, and whether one was emitted since the last turn opened, for an
  // event outside an open turn. A turn leaves the set when it closes, however it
  // closes, so the set does not grow with the session.
  const unknownSignalled = new Set<string>();
  let unknownSignalledOutside = false;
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
  /** Per turn, the agents that have said or called something since their last tool's result. */
  const hasSpoken = new Map<string, Set<string>>();
  /** Turns whose newest model call gave its count of tokens, no reason, and nothing to read. */
  const isSilent = new Set<string>();
  /** The calls that a turn's events hold, by id, and whether their events hold all of the arguments. */
  const callsOf = new Map<string, Map<string, boolean>>();
  /** Per turn, the remote agents (by name) whose task waits, with the state in A2A's own word. */
  const remoteWaits = new Map<string, Map<string, string>>();
  /** The event of a turn's last long-running call, when its finish reason says more than an ordinary end. */
  const finalCall = new Map<string, AdkEvent>();
  const assembledToolCalls = new Set<string>(); // FC dedup across partial/aggregate (Task 3)
  const streamsCall = new Set<string>();
  // The last answer, and its value when it is a structured one: see noteStructuredAnswer.
  let lastAnswer: { readonly turnId: string; readonly branch: readonly string[]; readonly value: JsonValue | undefined; readonly beside: boolean } | undefined;
  const answeredToolCalls = new Set<string>(); // calls whose result this invoke has sent (INV-BLOCK)
  // Null-id call mint state (audit M47) — per-invoke ordinal counter + the
  // content/name correlation maps; lives exactly as long as this Normalizer
  // instance (one invoke, per §8.0's lifetime rule).
  // Per-turn, per-kind block ordinals (INV-BLOCK); lives as long as the invoke.
  const blockIds: BlockIdMint = new Map();
  // Per aggregate window (aggregateWindowKey): the block its source is streaming,
  // and the thinking streamed since the window opened, for ADK's repeat of it.
  const streamBlocks = new Map<string, StreamBlock>();
  const streamedThoughts = new Map<string, string>();
  // Per turn: the citations its text blocks hold, by their JSON.
  const placedCitations = new Map<string, Set<string>>();
  // Per window: its thinking blocks, for a signature only the repeat holds.
  const thoughtBlocks = new Map<string, StreamBlock[]>();
  const sealedMessages = new Set<string>();
  /** The open message of a person, by turn, and how many a turn has had. */
  const personsMessage = new Map<string, string>();
  const personsMessages = new Map<string, number>();
  /** The open turns without a message of the agent: a person spoke first, or a result of an earlier run's call came first
   *  (spec §5.0 INV-XINV). The agent's message opens with its first block. */
  const unopened = new Set<string>();
  /** A message of the agent that a person's message followed, while an event still names it → its turn. */
  const movedTo = new Map<string, string>();
  /** The event that is read now. */
  let driven: AdkEvent | undefined;
  // Each turn's latest message (ensureOpen).
  const messageByTurn = new Map<string, TurnMessage>();
  // The author whose streamed text a turn is in the middle of (ensureOpen).
  const streamingAuthor = new Map<string, string>();
  // Each turn's grounding sources, so an id names one source (readGroundingChunks).
  const groundingByTurn = new Map<string, GroundingSources>();
  // How failures go out, and the last texts that were replaced.
  const failures: FailureRules = { carry: checkCarryErrorText(options.carryErrorText), known: new Map() };
  const { carryOriginal, carryDocumentAddress } = checkCarryOptions(options);
  const readerOf = eventReaders(failures.carry, carryOriginal, (notice) => a.emitExt("google", "unparsed", notice));
  const toolCallMint: ToolCallMintState = {
    nextOrdinal: 0,
    openWindowCounts: new Map<string, Map<string, number>>(),
    pendingIdsByName: new Map<string, string[]>(),
  };

  /** Write one streamed chunk to the source's open block. A chunk of the other
   *  kind, of another message, or with a second signature ends that block and
   *  opens the next one. So does the first chunk after one with a finishReason,
   *  a further part of one event (`apart`), and a
   *  remote agent's progress text, which ADK's A2A relay sends one whole message
   *  at a time. */
  function streamChunk(key: string, given: string, kind: "text" | "reasoning", text: string, signature: string | undefined, remoteTaskState: string | undefined, citations?: AgCitation[], apart = false): void {
    const signed = typeof signature === "string" && signature.length > 0 ? signature : undefined;
    let block = streamBlocks.get(key);
    const says = text !== "" || signed !== undefined || citations !== undefined;
    const messageId = says ? a.landing(given) : given;
    if (messageId !== given) block = streamBlocks.get(key);
    if (block !== undefined && (apart || block.finished || block.kind !== kind || block.messageId !== messageId || block.remoteTaskState !== remoteTaskState || (signed !== undefined && block.signature !== undefined && block.signature !== signed))) {
      endStreamBlock(key);
      block = undefined;
    }
    if (block === undefined) {
      if (text === "" && signed === undefined && citations === undefined) return;
      block = { kind, id: mintBlockId(blockIds, kind), messageId, remoteTaskState, text: "", signature: undefined, citations: new Map(), finished: false };
      streamBlocks.set(key, block);
      if (kind === "reasoning") thoughtBlocks.set(key, [...(thoughtBlocks.get(key) ?? []), block]);
      if (kind === "text") a.textStart(block.id, messageId, signed !== undefined ? { providerMetadata: AgProviderMeta.parse({ google: { thoughtSignature: signed } }) } : undefined);
      else a.reasoningStart(block.id, messageId);
    }
    if (signed !== undefined) block.signature = signed;
    for (const citation of citations ?? []) block.citations.set(JSON.stringify(citation), citation);
    if (text !== "") block.text += text;
    if (text === "") {
      // Nothing to append.
    } else if (kind === "text") a.textDelta(block.id, messageId, text);
    else {
      streamedThoughts.set(key, (streamedThoughts.get(key) ?? "") + text);
      a.reasoningDelta(block.id, messageId, text, remoteTaskState !== undefined ? { providerMetadata: AgProviderMeta.parse({ google: { remoteTaskState } }) } : undefined);
    }
    // Gemini signs a thought on its last chunk. The signature leaves with that
    // chunk: a flush() after a cut must not emit it (INV-FLUSH).
    if (kind === "reasoning" && signed !== undefined) endStreamBlock(key);
  }

  /** End the block a source is streaming, with its signature and, for text, the
   *  citations of the text it holds. */
  function endStreamBlock(key: string, citations?: AgCitation[]): void {
    const block = streamBlocks.get(key);
    if (block === undefined) return;
    streamBlocks.delete(key);
    for (const citation of citations ?? []) block.citations.set(JSON.stringify(citation), citation);
    if (block.kind === "text") {
      const opts = {
        ...(block.signature !== undefined ? { providerMetadata: AgProviderMeta.parse({ google: { thoughtSignature: block.signature } }) } : {}),
        ...(block.citations.size > 0 ? { citations: [...block.citations.values()] } : {}),
      };
      a.textEnd(block.id, block.messageId, Object.keys(opts).length > 0 ? opts : undefined);
      return;
    }
    a.reasoningEnd(block.id, block.messageId, { provider: "google" });
    if (block.signature !== undefined) a.reasoningOpaque(block.id, block.messageId, { kind: "signature", value: block.signature, provider: "google" });
  }

  /** Give streamed thinking the signature only its repeat holds: the unsigned
   *  block with the repeat's text, else the latest one. The block has ended, and
   *  the signature follows its end, as always. False when its message has ended
   *  too: nothing can follow there. */
  function signThought(key: string, text: string, signature: string | undefined): boolean {
    if (typeof signature !== "string" || signature === "") return true;
    const blocks = thoughtBlocks.get(key) ?? [];
    if (blocks.some((block) => block.signature === signature)) return true;
    const unsigned = blocks.filter((block) => block.signature === undefined);
    const block = unsigned.find((each) => each.text === text) ?? unsigned.at(-1);
    if (block === undefined || sealedMessages.has(block.messageId)) return false;
    block.signature = signature;
    a.reasoningOpaque(block.id, block.messageId, { kind: "signature", value: signature, provider: "google" });
    return true;
  }

  /** End each block whose window closed. */
  function endClosedStreams(): void {
    for (const key of [...streamBlocks.keys()]) if (!streamedText.has(key)) endStreamBlock(key);
    for (const key of [...thoughtBlocks.keys()]) {
      if (streamedText.has(key)) continue;
      streamedThoughts.delete(key);
      thoughtBlocks.delete(key);
    }
  }

  /** What an aggregate's thinking adds to the thinking its source streamed: ""
   *  for ADK's repeat of it, the tail when it is longer, the whole text when it
   *  is no repeat. */
  function newThinking(key: string, text: string): string {
    const streamed = streamedThoughts.get(key) ?? "";
    if (streamed === "" || text === "") return text;
    if (streamed.startsWith(text)) {
      streamedThoughts.set(key, streamed.slice(text.length));
      return "";
    }
    if (streamed.endsWith(text)) return "";
    return text.startsWith(streamed) ? text.slice(streamed.length) : text;
  }

  /** Close a turn's message, after the blocks still streaming into it. */
  /** Close what a turn has open: the person's message, then the agent's, which has the usage. */
  function closeMessages(turnId: string, usage?: AgUsage): void {
    if (unopened.has(turnId) && usage !== undefined) openAgentMessage(turnId, driven); // a count of tokens is the agent's
    closePersonsMessage(turnId);
    if (!unopened.delete(turnId)) closeMessageOf(messageOf(turnId), usage);
  }
  function closePersonsMessage(turnId: string): void {
    const id = personsMessage.get(turnId);
    if (id === undefined) return;
    personsMessage.delete(turnId);
    a.closeMessage(id);
  }

  /** What a person said in a Live session goes into a message of the person (spec §2, the transcription mark). The agent's
   *  message stays open beside it for its count of tokens, and takes no further block: what the agent says next opens a new
   *  one (landing). */
  function personSays(turnId: string, block: AgBlock): void {
    let id = personsMessage.get(turnId);
    if (id === undefined) {
      const before = messageByTurn.get(turnId);
      if (before !== undefined) for (const [key, one] of [...streamBlocks]) if (one.messageId === before.id) endStreamBlock(key);
      const count = (personsMessages.get(turnId) ?? 0) + 1;
      personsMessages.set(turnId, count);
      id = `msg_${turnId}_u${count}`;
      personsMessage.set(turnId, id);
      a.openMessage({ id, role: "user", turnId, threadId });
    }
    a.personBlock(id, block);
  }

  /** The agent's message that takes a block given for `messageId`. While a person's message is open, the agent's is one from
   *  before it, or none yet: so the person's ends here, and a new message of the agent opens. */
  a.landing = (messageId) => {
    if (personsMessage.size === 0 && unopened.size === 0 && movedTo.size === 0) return messageId;
    const moved = movedTo.get(messageId);
    const turnId = moved ?? [...personsMessage.keys(), ...unopened].find((turn) => messageOf(turn) === messageId);
    if (turnId === undefined) return messageId;
    if (personsMessage.has(turnId) || unopened.has(turnId)) {
      const before = messageByTurn.get(turnId)?.id;
      closePersonsMessage(turnId);
      if (before !== undefined) closeMessageOf(before);
      openAgentMessage(turnId, driven);
      if (messageOf(turnId) !== messageId) movedTo.set(messageId, turnId);
    }
    return messageOf(turnId);
  };

  function closeMessageOf(messageId: string, usage?: AgUsage): void {
    for (const [key, block] of [...streamBlocks]) if (block.messageId === messageId) endStreamBlock(key);
    a.closeMessage(messageId, usage);
    keepLatest(sealedMessages.add(messageId), IDS_KEPT);
  }

  /** The turn's message an event's content lands in, opening the turn and the
   *  message as needed. A message has one author: ADK puts the events of several
   *  agents in one invocation, so when another agent's content arrives the
   *  message closes and the turn's next one opens (`msg_<turn>`, then
   *  `msg_<turn>_m2`), named by its agentName.
   *  - An event with no content, or no agent as its author, stays in the open
   *    message.
   *  - Agents that run at once interleave, chunk by chunk, on branches
   *    (ParallelAgent) or, run by a parent's own code, without one. A fold attaches a block to the message its turn opened
   *    last (SPEC §5), so they share one message, which names no agent. ADK's
   *    A2A relay repeats a branch's text without the branch: an author seen on a
   *    branch stays in that message. */
  function ensureOpen(turnId: string, event?: AdkEvent): string {
    const author = agentOf(event);
    const onBranch = typeof event?.branch === "string" && event.branch !== "";
    // A Live transcription of the agent's speech is content too.
    const speaks = author !== undefined && ((event?.content?.parts ?? []).length > 0 || typeof event?.outputTranscription?.text === "string" || event?.isCompacted === true);
    const interrupted = streamingAuthor.get(turnId);
    // Its finished event ends an agent's stream, and so does a function call: the
    // agent waits for the result, and an agent that the tool runs speaks next.
    const streams = event?.partial === true && speaks && !(event.content?.parts ?? []).some((part) => part.functionCall !== undefined);
    if (author !== undefined && streams) streamingAuthor.set(turnId, author);
    else if (interrupted === author) streamingAuthor.delete(turnId);
    const current = messageByTurn.get(turnId);
    if (current === undefined) {
      if (closedTurns.has(turnId)) return messageOf(turnId); // it ended without a message of the agent, and gets none now
      if (!unopened.has(turnId)) {
        openTurns.add(turnId);
        unknownSignalledOutside = false;
        forgetOldTurns();
        a.openTurn(turnId, threadId);
        tellResults(turnId);
      }
      // Nothing of the agent's yet: its message opens with its first block.
      if (event !== undefined && (isPersonsSpeech(event) || holdsEarlierResults(event) || personsMessage.has(turnId))) {
        unopened.add(turnId);
        return messageOf(turnId);
      }
    } else {
      if (author === undefined || !speaks || closedTurns.has(turnId)) return current.id;
      if (onBranch && current.branchAuthors !== undefined) {
        current.branchAuthors.add(author);
        return current.id;
      }
      if (current.branchAuthors !== undefined ? current.branchAuthors.has(author) : !onBranch && current.author === author) return current.id;
      closePersonsMessage(turnId);
      closeMessageOf(current.id);
    }
    return openAgentMessage(turnId, event, interrupted);
  }

  /** Whether an event holds nothing but results of calls that an earlier run opened: each is a message of its own. */
  function holdsEarlierResults(event: AdkEvent): boolean {
    const parts = event.content?.parts ?? [];
    return parts.length > 0 && parts.every((part) => {
      const id = stringMember(part.functionResponse, "id");
      return id !== undefined && id !== "" && !assembledToolCalls.has(id);
    });
  }

  /** Open the turn's next message of the agent. `interrupted`: the agent that was still streaming. */
  function openAgentMessage(turnId: string, event?: AdkEvent, interrupted?: string): string {
    unopened.delete(turnId);
    const author = agentOf(event);
    const onBranch = typeof event?.branch === "string" && event.branch !== "";
    const current = messageByTurn.get(turnId);
    // An agent that speaks while another is still streaming runs beside it, also
    // where ADK sets no branch.
    const beside = current !== undefined && !onBranch && interrupted !== undefined && interrupted !== author;
    const shared = onBranch || beside;
    const count = (current?.count ?? 0) + 1;
    const id = count === 1 ? `msg_${turnId}` : `msg_${turnId}_m${count}`;
    const model = shared ? undefined : modelNameOf(event); // a shared message can hold the text of several models
    carriedModelVersion.delete(turnId); // a name that comes later in a message without one is carried
    messageByTurn.set(turnId, { id, count, author, branchAuthors: shared ? new Set([author, beside ? interrupted : undefined].filter((name) => name !== undefined)) : undefined, model });
    a.openMessage({ id, role: "assistant", turnId, threadId, ...(model !== undefined ? { model } : {}), ...(author !== undefined && !shared ? { agentName: author } : {}) });
    return id;
  }

  /** The id of a turn's latest message. */
  const messageOf = (turnId: string): string => messageByTurn.get(turnId)?.id ?? `msg_${turnId}`;

  function maybeCloseTurn(
    event: AdkEvent,
    turnId: string,
    messageId: string,
    isPartial: boolean
  ): void {
    if (isPartial || closedTurns.has(turnId)) return;
    // The client-abort seal closes the turn in drive() (closeCancelled), never here.
    if (isAbortSeal(event)) return;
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
    // Spec §8.0 item 35: an in-band invocation error never closes the turn
    // (recordErrorAndUsage emitted its `error` event), and once the invocation
    // met one, no final response closes it either: the invocation's end does
    // (hostComplete, hostError, flush). A final response while an ask is
    // pending still signals the pause (item 26).
    if (inBandErrorOf(event, failures.carry) !== undefined) return;
    if (firstInBandError.has(turnId)) {
      if ((pendingAsks.get(turnId)?.length ?? 0) > 0) {
        deferredClose.set(turnId, event);
        if (finalOfPausingAgent(turnId, event)) finalWhileAsking.add(turnId);
      }
      return;
    }
    // ── The nodeInfo gate (R&D item 6, step 1) ──
    // ADK's final-response rule is PER AGENT. On a Workflow invoke a node's
    // final text (nodeInfo present) is mid-invocation: closing the invocation
    // turn on it put the workflow's later events after the terminal and parked
    // reduce() (INV-MSG, SPEC.md:745/:757). So an event carrying nodeInfo never
    // closes the turn as success. It is a per-EVENT test, never a latch
    // (NodeTool puts nodeInfo into plain runs too). A completed workflow closes
    // success only on the host-completion event (the `hostCompletion` opt-in,
    // §8.0 host obligation 4); without it, it flushes turn.abort.
    if (event.nodeInfo !== undefined) return;
    // Host obligation 4 (opt-in): a success close waits for the
    // host-completion event, because the run may not be over (a
    // SequentialAgent's next agent, after-agent callback content). A close
    // while an ask is pending waits on every host (item 26: the invocation's
    // end, the host-completion event or flush()), because the model may run
    // again after a pause. The final response is stashed and closed unchanged,
    // so a stream ending here is byte-identical.
    if (hostCompletion || (pendingAsks.get(turnId)?.length ?? 0) > 0) {
      deferredClose.set(turnId, event);
      if (finalOfPausingAgent(turnId, event)) finalWhileAsking.add(turnId);
      return;
    }
    // ── The branch gate ──
    // A final response that carries a `branch` (a ParallelAgent's sub-agent)
    // ends that branch, not the invocation: ADK runs the other branches after
    // it, so closing the turn on it put their events after the terminal and
    // parked reduce() (INV-TURN). Without the host-completion event such a
    // turn closes at flush(), as a completed Workflow does.
    if (typeof event.branch === "string") return;
    // No ask is pending here, so this close is a success.
    successClosed.add(turnId);
    closeOnFinalResponse(event, turnId, messageId);
  }

  /** The app names a call that its client runs (spec §8.0 item 49: by the id of the single call). It then counts as ADK's own
   *  long-running calls do. */
  function leaveToClient(toolCallId: JsonValue | undefined): void {
    if (typeof toolCallId !== "string" || toolCallId === "") return notAsked("malformed", ADK_HOST_OPEN_CALL);
    const turnId = [...openTurns].find((one) => !closedTurns.has(one) && callsOf.get(one)?.has(toolCallId) === true);
    // Its client would run it from a card that lacks a part, and nobody would know.
    if (turnId === undefined || callsOf.get(turnId)?.get(toolCallId) !== true || !assembledToolCalls.has(toolCallId) || answeredToolCalls.has(toolCallId)) return notAsked("unplaced", ADK_HOST_OPEN_CALL);
    pendingLongRunning.set(turnId, (pendingLongRunning.get(turnId) ?? new Set<string>()).add(toolCallId));
  }

  /** A question for an approval as it may stand beside the card of its call. Where the card lacks a part, the question says so, and
   *  core lets it offer no choice for later calls. */
  function withWordOnCard(ask: AgPausedAsk): AgPausedAsk {
    const { kind, toolCallId } = ask;
    if (kind !== "approval" || toolCallId === undefined) return ask;
    // The card can be in the event that is being read: a question alone in its turn is closed by that event.
    const lacks = reserved.unshown.has(toolCallId) || [...callsOf.values()].some((calls) => calls.get(toolCallId) === false);
    return lacks ? { ...ask, message: withNotice(ask.message) } : ask;
  }

  /** What a turn waits for: its open questions, and, when the run has returned, the calls that ADK left to its caller (spec
   *  §8.0 item 49). A call that a question is about is not named again. `undefined`: nothing. */
  function pausedOutcome(turnId: string): Extract<AgOutcome, { type: "paused" }> | undefined {
    const asks = (pendingAsks.get(turnId) ?? []).map(withWordOnCard); // the card can have come after the question
    const named = new Set(asks.flatMap((ask) => [ask.toolCallId, requestIdOf(ask)]));
    const left = hostCompleted.has(turnId) ? (pendingLongRunning.get(turnId) ?? new Set<string>()) : new Set<string>();
    // In the order in which the calls began.
    const openCalls = [...assembledToolCalls].filter((toolCallId) => left.has(toolCallId) && !answeredToolCalls.has(toolCallId) && !named.has(toolCallId)).map((toolCallId) => ({ toolCallId }));
    if (asks.length === 0 && openCalls.length === 0) return undefined;
    return { type: "paused", asks, ...(openCalls.length > 0 ? { openCalls } : {}) };
  }

  /** The paused close at the invocation's end. A final response stashed while
   *  the asks were pending closes as it would have on arrival (paused, with its
   *  safety and lossy-finish carries); otherwise a plain paused close. */
  function closePaused(turnId: string, messageId: string, asks: AgPausedAsk[]): void {
    // Spec §8.0 item 49 names a call that is left to the caller also when its card lacks a part, and a sign can't say which one it is.
    for (const { toolCallId } of pausedOutcome(turnId)?.openCalls ?? [])
      if (callsOf.get(turnId)?.get(toolCallId) === false) a.emitExt("google", "unparsed", unreadNotice({ unit: "member", reason: "malformed", name: "args" }, { carryOriginal: false, carryErrorText: false }));
    successClosed.add(turnId); // the run that goes on after the answer has the same invocation: it gets a turn of its own
    const stashed = deferredClose.get(turnId);
    if (stashed !== undefined) {
      closeOnFinalResponse(stashed, turnId, messageId);
      return;
    }
    // ADK takes the event of a long-running call for the agent's final response. A reason that says more than an ordinary
    // end stays then too (item 26).
    const ofCall = finalCall.get(turnId);
    if (ofCall !== undefined) {
      closeOnFinalResponse(ofCall, turnId, messageId);
      return;
    }
    markClosed(turnId, true);
    const usage = usageOf(turnId);
    closeMessages(turnId);
    a.closeTurnDone(turnId, {
      outcome: pausedOutcome(turnId) ?? { type: "paused", asks },
      finishReason: "paused",
      ...(usage !== undefined ? { usage } : {}),
    });
  }

  /** Everything that is kept under a turn's id, or under a source of it (aggregateWindowKey). */
  const perTurn: ReadonlyArray<{ keys(): Iterable<string>; delete(key: string): boolean }> = [
    streamedText, liveReportsOnly, pendingUsageDetails, heldByLiveRecord, heldByStateRecord, adkAggregation, streamedTranscription, carriedModelVersion,
    usageDetailsByTurn, openTurns, closedTurns, usageByTurn, usageReportsByTurn, firstInBandError, openCallReport, streamEnded, heldText, previousBySource,
    lastReport, inBandErrorsBySource, pendingAsks, heldResponses, deferredClose, finalWhileAsking, askingAuthors, hostAsked, askTurns, interruptPending, interruptClosed, successClosed, hostCompleted, stoppedTurns,
    unknownSignalled, awaitingReply, pauseEnded, pendingLongRunning, hasSpoken, isSilent, remoteWaits, callsOf, finalCall, streamsCall, streamBlocks, streamedThoughts, placedCitations, thoughtBlocks, messageByTurn, personsMessage, personsMessages, unopened,
    streamingAuthor, groundingByTurn, toolCallMint.openWindowCounts, reserved.originalsByTurn,
    sentInPieces,
  ];

  /** A Live session is one run with a turn for each answer, for as long as it lasts. So when a turn opens, what
   *  the facet keeps of the turns that closed long before goes: the frameworks repeat an event soon after a close,
   *  not many turns later. An event for a forgotten turn opens a new one, with an id of its own. */
  function forgetOldTurns(): void {
    for (const turnId of closedTurns) {
      if (closedTurns.size <= TURNS_KEPT) return;
      const base = turnId.replace(/_g\d+$/, "");
      const key = generationOf.has(base) ? base : turnId;
      const generation = generationOf.get(key) ?? 0;
      if (turnId === (generation === 0 ? key : `${key}_g${generation}`)) keepLatest(generationOf.set(key, generation + 1), IDS_KEPT);
      const source = `${JSON.stringify([turnId]).slice(0, -1)},`; // how aggregateWindowKey begins
      for (const kept of perTurn) for (const name of [...kept.keys()]) if (name === turnId || name.startsWith(source)) kept.delete(name);
    }
  }

  /** Let the held responses of a turn go out, each as its call's one result. Those of calls that an open ask is
   *  about stay held, except where the turn closes and does not pause: `all`. */
  function releaseHeld(turnId: string, all: boolean, source?: string): void {
    const held = heldResponses.get(turnId);
    if (held === undefined) return;
    const asked = new Set((all ? [] : (pendingAsks.get(turnId) ?? [])).flatMap((ask) => [ask.toolCallId]));
    for (const [callId, response] of [...held]) {
      if (asked.has(callId) || (source !== undefined && response.source !== source)) continue;
      held.delete(callId);
      response.emit();
    }
  }

  /** Every terminal of a turn passes here first, so no call that waits is left without a result under it: only a
   *  paused close that lists the call's ask leaves it open. flush() gives out no result (spec INV-FLUSH). */
  function markClosed(turnId: string, paused = false): void {
    if (!flushing) releaseHeld(turnId, !paused);
    heldResponses.delete(turnId);
    closedTurns.add(turnId);
    unknownSignalled.delete(turnId);
    interruptPending.delete(turnId); // a turn gets one terminal
  }

  /** What is left of an event for a turn that ended because its run was stopped or failed: its state and its other records.
   *  Of the rest the app hears once that it came. ADK's seal of an aborted run says what the turn's end says. */
  function afterStop(event: AdkEvent, turnId: string): AdkEvent {
    const before = stoppedTurns.get(turnId);
    if (before === undefined) return event;
    const { content, inputTranscription, outputTranscription, output, interrupted, turnComplete, finishReason, actions, ...rest } = event;
    const { requestedAuthConfigs, requestedToolConfirmations, ...others } = actions ?? {};
    const lost = needsTurn({ content, inputTranscription, outputTranscription, output, actions: { requestedAuthConfigs, requestedToolConfirmations } } as AdkEvent);
    if (lost && !before.told && !isAbortSeal(event)) {
      before.told = true;
      a.emitExt("google", "unparsed", unreadNotice({ unit: "event", reason: "unplaced" }, { carryOriginal: false, carryErrorText: false }));
    }
    return { ...rest, ...(isAbortSeal(event) ? { errorCode: undefined, errorMessage: undefined } : {}), ...(actions !== undefined ? { actions: others } : {}) };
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

  /** The structured answer ADK names itself, `actions.setModelResponse`: the value a model gave for the
   *  agent's output schema (@google/adk 2.6.0, an agent with a schema and tools). An answer that comes
   *  after it, as a next agent's does, is the turn's instead. Agents side by side, on branches of their
   *  own, give the turn no one answer: which of them ends last says nothing. */
  function noteStructuredAnswer(turnId: string, event: AdkEvent): void {
    if (event.partial === true) return;
    const named = event.actions?.setModelResponse;
    const value = named === undefined || named === null ? undefined : carryNodeValue(named)?.value;
    if (value === undefined && !(event.content?.parts ?? []).some((part) => part.thought !== true && typeof part.text === "string" && part.text !== "")) return;
    const branch = typeof event.branch === "string" && event.branch !== "" ? event.branch.split(".") : [];
    const before = lastAnswer?.turnId === turnId ? lastAnswer : undefined;
    const shared = before === undefined ? branch : commonStart(before.branch, branch);
    // On a branch beside the last answer's: from here to the end of both, none counts.
    if (before !== undefined && shared.length < branch.length && (before.beside || shared.length < before.branch.length)) lastAnswer = { turnId, branch: shared, value: undefined, beside: true };
    else lastAnswer = { turnId, branch, value, beside: false };
  }
  /** A success, with the structured answer as its result when ADK or the app named one. */
  function successOf(turnId: string): { type: "success"; result?: JsonValue } {
    if (lastAnswer?.turnId !== turnId) return { type: "success" };
    const { value } = lastAnswer;
    lastAnswer = undefined;
    return value !== undefined ? { type: "success", result: value } : { type: "success" };
  }

  /** The close on a final response: lossy-finish metadata, message.end, then
   *  turn.done (paused when asks are pending, else success). An in-band
   *  invocation error never reaches it (spec §8.0 item 35). */
  function closeOnFinalResponse(event: AdkEvent, turnId: string, messageId: string): void {
    markClosed(turnId, pausedOutcome(turnId) !== undefined);
    const nativeFinish = event.finishReason ?? event.errorCode;
    const finish = resolveFinishReason(nativeFinish);
    // A finish reason rides whole, less known forms of keys. An error code in its
    // place is left out when it is a free text.
    const nativeText = wireText(nativeFinish);
    const rawFinish = nativeText === undefined ? undefined : event.finishReason === undefined ? publicErrorCode(nativeText) : publicErrorText(nativeText);
    // Lossy finish mappings (resolveFinishReason's lossy arms) land the wire
    // string as `message.metadata` before the message seals — the SAME
    // channel + key the vercel-ai facet uses for this datum
    // (`rawFinishReason`, finish-step metadata), so consumers probe one
    // channel across facets. Keyed by the TRUE wire field: an errorCode-only
    // soft close (Gemini block reason, no errorMessage) rides
    // `rawErrorCode`, never fabricated as a finishReason. Lossy-only (unlike
    // vercel-ai's unconditional carry) so no recorded cassette — all STOP
    // closes — gains noise. Runs exactly once per turn (real-close path,
    // closedTurns-guarded), never on partials.
    if (rawFinish !== undefined && finish.lossy) {
      if (unopened.has(turnId)) openAgentMessage(turnId, event);
      a.emit({
        type: "message.metadata",
        messageId,
        metadata: {
          [event.finishReason !== undefined ? "rawFinishReason" : "rawErrorCode"]: rawFinish,
        },
      });
    }
    closeMessages(turnId);
    // The turn's accrued usage rides its terminal.
    const usage = usageOf(turnId, event.usageMetadata);
    // SPEC §4's safety_blocked conformance note: a safety_blocked close
    // carries safety[].category so the collapsed reason stays recoverable. A
    // blocked rating names it; when no rating does (ADK 2.1.0 delivers none on
    // a real block), the native value finishReason was mapped from is the
    // category, as a block.
    const rated = mapBlockedSafety(event.safetyRatings);
    const safety =
      rated === undefined && finish.value === "safety_blocked" && rawFinish !== undefined
        ? [{ category: rawFinish, blocked: true }]
        : rated;
    // A turn with pending HITL asks (requestedAuthConfigs /
    // requestedToolConfirmations / adk_request_input, tracked by
    // `trackPendingAsk` above) closes PAUSED, not success: the asks are real,
    // unresolved requests the turn is parked on, never a fabricated success
    // (SPEC §8 items 12 + 18). A paused close carries finishReason "paused"
    // (the HITL value), the same as the pause-end close above.
    // A reason that says more, such as a cut or a refusal, stays also then (§8.0 item 26).
    const outcome = pausedOutcome(turnId);
    const paused = outcome !== undefined && (nativeFinish === undefined || finish.value === "stop" || finish.value === "tool_call");
    a.closeTurnDone(turnId, {
      outcome: outcome ?? successOf(turnId),
      // The reason of an earlier answer says nothing of a call after it that gave nothing to read. ADK drops the reason of a
      // blocked prompt in SSE.
      finishReason: paused ? "paused" : isSilent.has(turnId) && finish.value === "stop" && lastAnswer?.turnId !== turnId ? "unknown" : finish.value,
      // draft.4 (SPEC.md:941, §10 item 23): a lossy mapping carries the
      // native value verbatim in turn.done.finishReasonRaw. That is the value
      // finishReason was mapped from: the wire finishReason, or for an
      // errorCode-only soft close the errorCode. A paused close's "paused" is
      // not a fallback, so it takes no companion. message.metadata's
      // rawFinishReason/rawErrorCode carry stays for one cohort.
      ...(!paused && rawFinish !== undefined && finish.lossy ? { finishReasonRaw: rawFinish } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(safety !== undefined ? { safety } : {}),
      ...(outcome === undefined ? taskStateOf(turnId) : {}),
    });
  }

  /** Count one usage report toward the turn's usage; returns its slot. */
  function countUsage(turnId: string, usage: NonNullable<AdkEvent["usageMetadata"]>): number {
    const reports = usageReportsByTurn.get(turnId) ?? [];
    reports.push(usage);
    usageReportsByTurn.set(turnId, reports);
    const accumulated = accumulateUsage(usageByTurn.get(turnId), usage);
    if (accumulated !== undefined) usageByTurn.set(turnId, accumulated);
    return reports.length - 1;
  }

  /** Replace the report in one slot and re-sum the turn's usage. */
  function replaceUsage(turnId: string, slot: number, usage: NonNullable<AdkEvent["usageMetadata"]>): void {
    const reports = usageReportsByTurn.get(turnId);
    if (reports === undefined || slot >= reports.length) return;
    reports[slot] = usage;
    let sum: NonNullable<AdkEvent["usageMetadata"]> | undefined;
    for (const report of reports) sum = accumulateUsage(sum, report);
    if (sum !== undefined) usageByTurn.set(turnId, sum);
  }

  /** Spec §8.0 item 35 when the event arrives, and the event's usage count.
   *  Every non-partial event of an open turn counts its usage report once,
   *  functionCall rounds included (see the usageByTurn doc above). An in-band
   *  invocation error that repeats an earlier one yields no `error` event: the
   *  SSE aggregate that repeats the previous in-band error of its source as the
   *  model call's stream closes (its report replaces the one it repeats, so
   *  the call counts once, from the later report), and the relay's closing
   *  event (it adds no usage). Any other in-band error emits `error` from this
   *  push and, when it is the invocation's first, latches it. */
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
   *  A call that ends with no content reports twice too (emptyEnd).
   *  Anything else counts on its own. An event ADK's A2A relay forwards has no
   *  finishReason and is never split, so it replaces none and is replaced by none. */
  function countReport(event: AdkEvent, usage: NonNullable<AdkEvent["usageMetadata"]>, turnId: string, sourceKey: string): number {
    const slotBefore = openCallReport.get(sourceKey);
    const parts = event.content?.parts ?? [];
    const kind = parts.length === 0 ? "none" : parts.every((part) => typeof part.text === "string") ? "text" : "other";
    // A relayed event's usageMetadata can be of any type.
    const initial: unknown = typeof usage === "object" ? Reflect.get(usage, "initialPromptTokenCount") : undefined;
    const report: Omit<CallReport, "slot"> = {
      turnId,
      kind,
      prompt: typeof initial === "number" ? initial : usage.promptTokenCount,
      output: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
      unfinished: event.partial === false && kind !== "none" && event.finishReason === undefined && !streamEnded.has(sourceKey),
      split: event.partial === false && !isRelayedEvent(event),
      emptyEnd: event.partial === undefined && kind === "none" && event.finishReason !== undefined && !isRelayedEvent(event) ? endKey(event) : undefined,
      holdsText: kind !== "text" && heldText.has(sourceKey),
      chunksSince: false,
    };
    streamEnded.delete(sourceKey);
    if (kind === "text") heldText.delete(sourceKey);
    const closes = slotBefore?.emptyEnd !== undefined && slotBefore.turnId === turnId && !slotBefore.chunksSince && report.split && slotBefore.emptyEnd === endKey(event);
    const sameCall = slotBefore !== undefined && (closes || continuesCall(slotBefore, report));
    if (sameCall) replaceUsage(turnId, slotBefore.slot, usage);
    const slot = sameCall ? slotBefore.slot : countUsage(turnId, usage);
    openCallReport.set(sourceKey, { ...report, slot });
    return slot;
  }

  /** A streamed chunk of a source: one with a finishReason ends its call's stream. */
  function noteChunk(event: AdkEvent, sourceKey: string): void {
    if (event.finishReason !== undefined) streamEnded.add(sourceKey);
    if ((event.content?.parts ?? []).some((part) => typeof part.text === "string" && part.text !== "")) heldText.add(sourceKey);
    const open = openCallReport.get(sourceKey);
    if (open !== undefined) open.chunksSince = true;
  }

  function recordErrorAndUsage(event: AdkEvent, turnId: string, isPartial: boolean, sourceKey: string): void {
    const previous = previousBySource.get(sourceKey);
    const error = inBandErrorOf(event, failures.carry);
    const counting = !isPartial && !closedTurns.has(turnId);
    if (isPartial) noteChunk(event, sourceKey);
    let usageSlot: number | undefined;
    if (error === undefined) {
      if (counting && event.usageMetadata !== undefined) usageSlot = countReport(event, event.usageMetadata, turnId, sourceKey);
    } else {
      const record = inBandErrorRecord(event, error);
      const earlier = inBandErrorsBySource.get(sourceKey) ?? [];
      const repeatsPrevious =
        event.partial === false &&
        previous !== undefined &&
        !previous.partialFalse &&
        previous.error !== undefined &&
        previous.error.code === error.code &&
        previous.error.native === error.native;
      if (repeatsPrevious) {
        const later = event.usageMetadata ?? previous.usage;
        if (counting && later !== undefined) {
          if (previous.usageSlot !== undefined) {
            replaceUsage(turnId, previous.usageSlot, later);
            usageSlot = previous.usageSlot;
          } else {
            usageSlot = countUsage(turnId, later);
          }
        }
      } else if (!isRelayRepeat(event, record, earlier)) {
        a.emit({ type: "error", turnId, ...(error.code !== undefined ? { code: error.code } : {}), message: error.message, ...(error.retriable === true ? { retriable: true } : {}) });
        if (!firstInBandError.has(turnId)) firstInBandError.set(turnId, error);
        if (counting && event.usageMetadata !== undefined) usageSlot = countReport(event, event.usageMetadata, turnId, sourceKey);
      }
      inBandErrorsBySource.set(sourceKey, [...earlier, record]);
    }
    previousBySource.set(sourceKey, { partialFalse: event.partial === false, error, usage: event.usageMetadata, usageSlot });
  }

  /** Item 26's pause signal: an ask is pending and the stream showed the
   *  pause's end (its pause-end event, or a final response while the ask was
   *  pending). An in-band invocation error is never one. */
  function pauseSignalled(turnId: string): boolean {
    return (pendingAsks.get(turnId)?.length ?? 0) > 0 && (pauseEnded.has(turnId) || finalWhileAsking.has(turnId));
  }

  /** The same where a question of ADK's own is open. A run that failed while only the app's questions were open ends as failed,
   *  in one turn: the app knows of its question (spec §8.0 host obligation 12). */
  const pausedByAdk = (turnId: string): boolean => pauseSignalled(turnId) && (pendingAsks.get(turnId) ?? []).some(({ askId }) => !askedByHost.has(askId));

  /** Spec §8.0 item 35 at the invocation's end: the one turn.error of a turn
   *  whose invocation met an invocation error, with the given code and message
   *  and the turn's accumulated usage. */
  function closeInvocationError(turnId: string, error: PublicFailure, usage: AgUsage | undefined): void {
    markClosed(turnId);
    stoppedTurns.set(turnId, { told: false });
    closeMessages(turnId);
    a.closeTurnError(turnId, { message: error.message, ...(error.code !== undefined ? { code: error.code } : {}), ...(error.retriable === true ? { retriable: true } : {}), ...(usage !== undefined ? { usage } : {}) });
  }

  /** Spec §8.0 item 26 with an invocation error: after the paused close, the
   *  error closes on a new top-level turn of the invocation, which carries one
   *  assistant message with no content; its turn.error carries only usage a
   *  host-terminal event reports. */
  function closeErrorTurn(pausedTurnId: string, error: PublicFailure, usage: AgUsage | undefined): void {
    const turnId = `${pausedTurnId}_error`;
    const messageId = ensureOpen(turnId);
    markClosed(turnId);
    closeMessages(turnId);
    a.closeTurnError(turnId, { message: error.message, ...(error.code !== undefined ? { code: error.code } : {}), ...(error.retriable === true ? { retriable: true } : {}), ...(usage !== undefined ? { usage } : {}) });
  }

  /** What a turn's close says beside its reason. */
  function trackClose(event: AdkEvent, turnId: string): void {
    const agent = event.author ?? "";
    const parts = event.content?.parts ?? [];
    const spoken = hasSpoken.get(turnId) ?? new Set<string>();
    hasSpoken.set(turnId, spoken);
    if (parts.length > 0 || event.outputTranscription !== undefined || event.inputTranscription !== undefined) {
      isSilent.delete(turnId);
      if (parts.some((part) => part.functionResponse !== undefined)) spoken.delete(agent); // the model is called again
      else spoken.add(agent);
    } else if (event.usageMetadata !== undefined && event.finishReason === undefined && event.errorCode === undefined && event.partial !== true && !spoken.has(agent)) isSilent.add(turnId);
    for (const { functionCall } of parts) {
      const id = stringMember(functionCall, "id");
      if (id === undefined || id === "") continue;
      const calls = callsOf.get(turnId) ?? new Map<string, boolean>();
      callsOf.set(turnId, calls.set(id, calls.get(id) !== false && !reserved.unshown.has(id)));
    }
    const state = remoteTaskState(event);
    if (state === undefined) return;
    const waits = remoteWaits.get(turnId) ?? new Map<string, string>();
    waits.delete(agent); // the newest is the last one
    if (state === "input-required" || state === "auth-required") waits.set(agent, state);
    remoteWaits.set(turnId, waits);
  }

  /** The state of a remote task that waits, for a turn that has no question for it: a client learns of it only here. */
  function taskStateOf(turnId: string): { taskState?: string } {
    const state = [...(remoteWaits.get(turnId)?.values() ?? [])].at(-1);
    return state !== undefined ? { taskState: state } : {};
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
    if (longRunningIds.length > 0 && event.partial !== true) {
      if (!["stop", "tool_call"].includes(mapFinishReason(event.finishReason))) finalCall.set(turnId, event);
      else finalCall.delete(turnId);
    }
  }

  /** The host-completion event (SPEC §8.0 host obligation 4): the run returned
   *  normally. Each still-open turn closes from push(): paused when an ask is
   *  pending or a long-running call has no result, which is the caller's then;
   *  otherwise success (the stashed final response's close, or a plain success
   *  close with the accumulated usage when the run ended on a non-final event,
   *  e.g. a completed Workflow). */
  function hostComplete(result: JsonValue | undefined): void {
    openForResults();
    const last = [...openTurns].filter((turnId) => !closedTurns.has(turnId)).at(-1);
    if (result !== undefined && last !== undefined) lastAnswer = { turnId: last, branch: [], value: result, beside: false };
    for (const turnId of [...openTurns]) {
      if (closedTurns.has(turnId)) continue;
      if (interruptPending.has(turnId)) {
        closeInterrupted(turnId);
        continue;
      }
      if (askTurns.has(turnId)) {
        closeAskTurn(turnId);
        continue;
      }
      hostCompleted.add(turnId);
      const messageId = messageOf(turnId);
      const asks = pendingAsks.get(turnId);
      // Spec §8.0 items 26 and 35: an invocation that met an in-band error
      // never closes as success. A signalled pause closes paused, and the
      // error follows on its own turn; otherwise the turn closes turn.error.
      const error = firstInBandError.get(turnId);
      if (error !== undefined) {
        if (asks !== undefined && pausedByAdk(turnId)) {
          closePaused(turnId, messageId, asks);
          closeErrorTurn(turnId, error, undefined);
        } else {
          closeInvocationError(turnId, error, usageOf(turnId));
        }
        continue;
      }
      if (pausedOutcome(turnId) !== undefined) {
        closePaused(turnId, messageId, asks ?? []);
        continue;
      }
      successClosed.add(turnId);
      const stashed = deferredClose.get(turnId);
      if (stashed !== undefined) {
        closeOnFinalResponse(stashed, turnId, messageId);
        continue;
      }
      markClosed(turnId);
      const usage = usageOf(turnId);
      closeMessages(turnId);
      a.closeTurnDone(turnId, {
        outcome: successOf(turnId),
        finishReason: isSilent.has(turnId) && result === undefined ? "unknown" : "stop",
        ...(usage !== undefined ? { usage } : {}),
        ...taskStateOf(turnId),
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
  function hostError(err: AdkHostError): void {
    // The message is the app's own text, unless it repeats one that was replaced.
    const code = publicErrorCode(err.code);
    const failure: PublicFailure = { message: failures.known.get(err.message) ?? publicErrorText(err.message), ...(code !== undefined ? { code } : {}) };
    // A turn for questions alone ends as it would without the error, which gets a turn of its own.
    const beside = openAskTurn();
    if (beside !== undefined && askTurns.get(beside) === false) closeAskTurn(beside);
    let closed = 0;
    for (const turnId of [...openTurns].reverse()) {
      if (closedTurns.has(turnId)) continue;
      // A signalled pause on a turn with no interruption closes paused first,
      // then the error closes on a new top-level turn (spec §8.0 host
      // obligation 1 and item 26).
      const asks = pendingAsks.get(turnId);
      if (asks !== undefined && pausedByAdk(turnId) && !interruptPending.has(turnId)) {
        closePaused(turnId, messageOf(turnId), asks);
        closeErrorTurn(turnId, failure, err.usage);
        closed++;
        continue;
      }
      markClosed(turnId);
      stoppedTurns.set(turnId, { told: false });
      // The turn closes with the host's code and message and its accumulated
      // usage plus any usage the host reports, which covers only work the
      // stream did not report (spec §8.0 host obligation 1 and item 35).
      const usage = withoutUnknown(turnId, sumUsage(usageOf(turnId), err.usage));
      closeMessages(turnId);
      a.closeTurnError(turnId, { ...failure, ...(usage !== undefined ? { usage } : {}) });
      closed++;
    }
    if (closed > 0) return;
    const turnId = `turn_${invokeStem}_host_error_${hostErrorTurns++}`;
    const messageId = ensureOpen(turnId);
    markClosed(turnId);
    closeMessages(turnId);
    a.closeTurnError(turnId, {
      ...failure,
      ...(err.usage !== undefined ? { usage: err.usage } : {}),
    });
  }

  /** A question that ADK's stream does not carry, as from a callback that the run waits in or from an MCP server: it is asked
   *  in the open turn, whose close names it if nobody has answered by then. With no turn open it gets one (spec §8.0 host
   *  obligation 12). Where the run waits in the question (`duringRun`) and none has closed yet, that is the run's own turn, and
   *  the first event of the run goes on in it. Any other, as after a restart, is a turn for questions alone: it closes at the
   *  next event of a run, so that a stored conversation keeps the question. One whose id had a question before, or whose
   *  call has its result, is not asked: a late answer to the first would answer the second. Nor is one after a run that
   *  failed or was stopped, with no turn open: no run waits for its answer. */
  let hostAskTurns = 0;
  /** The ids of the questions that went out, the newest of them: a long Live session can have many. */
  const usedAskIds = new Set<string>();
  const MOST_ASK_IDS = 1000;
  const keepNewest = (ids: Set<string>, id: string): void => {
    ids.add(id);
    if (ids.size > MOST_ASK_IDS) for (const oldest of ids) return void ids.delete(oldest);
  };
  /** The last run failed, was stopped or was cut off, and nothing has begun since. Speaking over a Live agent ends no run. */
  let runFailed = false;
  /** Whether a turn of a run has closed: a question that comes later is of no run that this instance knows. */
  let runClosed = false;
  /** The turn that a question opened, by the name that the run's own would have. */
  const takenBy = new Map<string, string>();
  const openAskTurn = (): string | undefined => [...askTurns.keys()].find((turnId) => !closedTurns.has(turnId));
  /** The end of a turn that no event of a run is in. */
  function closeAskTurn(turnId: string): void {
    const asks = pendingAsks.get(turnId);
    if (asks !== undefined) return closePaused(turnId, messageOf(turnId), asks);
    markClosed(turnId);
    closeMessages(turnId);
    a.closeTurnDone(turnId, { outcome: { type: "success" }, finishReason: "unknown" });
  }
  /** An event of a run has come. It goes on in the turn of the question that the run waits in; any other question's turn ends. */
  function beginRun(event: AdkEvent): void {
    const turnId = openAskTurn();
    if (turnId === undefined) return;
    if (askTurns.get(turnId) !== true) return closeAskTurn(turnId);
    askTurns.delete(turnId);
    takenBy.set(ownBase(event), turnId);
  }
  /** What went out, for the questions that come later. */
  function sent(events: AgEvent[]): AgEvent[] {
    for (const e of events) {
      if ((e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") && !(typeof e.turnId === "string" && askTurns.has(e.turnId))) runClosed = true;
      if (e.type === "turn.start" || e.type === "turn.done") runFailed = false;
      if (e.type === "turn.error" || (e.type === "turn.abort" && e.reason !== "interrupted")) runFailed = true;
      if (e.type !== "hitl.ask" || typeof e.askId !== "string") continue;
      keepNewest(usedAskIds, e.askId);
    }
    return events.map((e) => withoutCarriedCopies(e, failures.known));
  }
  /** The app hears that nobody is asked. The one place for the form of that notice. */
  const notAsked = (reason: "unplaced" | "malformed" = "unplaced", name = HOST_ASK): void => a.emitExt("google", "unparsed", unreadNotice({ unit: "event", reason, name }, { carryOriginal: false, carryErrorText: false }));
  function hostAsk(ask: AgPausedAsk): void {
    const isOver = ask.toolCallId !== undefined && answeredToolCalls.has(ask.toolCallId);
    if (isOver || usedAskIds.has(ask.askId)) return notAsked();
    const open = [...openTurns].filter((turnId) => !closedTurns.has(turnId)).at(-1);
    if (open === undefined && runFailed) return notAsked();
    const isOfRun = ask.duringRun === true && !runClosed;
    const isBeside = open !== undefined && isOfRun && askTurns.get(open) === false; // the open turn is for questions alone
    if (isBeside) closeAskTurn(open);
    ask = withWordOnCard(ask);
    const turnId = open !== undefined && !isBeside ? open : `turn_${invokeStem}_host_ask_${hostAskTurns++}`;
    if (turnId !== open) askTurns.set(turnId, isOfRun);
    ensureOpen(turnId);
    a.emit({ type: "hitl.ask", ...ask, turnId });
    trackPendingAsk(pendingAsks, turnId, ask);
    hostAsked.add(turnId);
    keepNewest(askedByHost, ask.askId);
    if (deferredClose.has(turnId)) finalWhileAsking.add(turnId); // the run gave its last answer before the question came
    if (flushing && askTurns.has(turnId)) closeAskTurn(turnId); // nothing comes after flush() that could close it
  }

  /** Results that the app gave ADK for calls an earlier run left to it. ADK does not repeat them, so they go out as the first
   *  messages of the run's first turn (spec §5.0 INV-XINV). */
  const resultsToTell: AgInputToolResult[] = [];
  function tellResult(turnId: string, result: AgInputToolResult): void {
    const { toolCallId, outcome, isError, willContinue: _more, scheduling: _when, pendingInput: _input, ...members } = result;
    if (answeredToolCalls.has(toolCallId)) return; // a call has one result in a run
    answeredToolCalls.add(toolCallId);
    const failed = outcome !== undefined ? outcome === "error" : isError === true;
    a.toolDone({ toolCallId, ...members, outcome: outcome ?? (failed ? "error" : "ok"), ...(failed ? { isError: true } : {}), turnId, messageId: `${turnId}:${toolCallId}:result` });
  }

  function tellResults(turnId: string): void {
    for (const result of resultsToTell.splice(0)) tellResult(turnId, result);
  }
  /** The run ends, and no event of it opened a turn: the results get one, which then ends as the run does. */
  let hostResultTurns = 0;
  function openForResults(): void {
    if (!resultsToTell.some((result) => !answeredToolCalls.has(result.toolCallId)) || [...openTurns].some((turnId) => !closedTurns.has(turnId))) return;
    const turnId = `turn_${invokeStem}_host_result_${hostResultTurns++}`;
    openTurns.add(turnId);
    unopened.add(turnId); // it has no message of the agent
    forgetOldTurns();
    a.openTurn(turnId, threadId);
    tellResults(turnId);
  }

  /** The host's word that a question is answered while the run goes on. */
  function hostAnswered(askId: string): void {
    for (const [turnId, asks] of [...pendingAsks]) {
      if (closedTurns.has(turnId)) continue;
      const left = asks.filter((ask) => ask.askId !== askId);
      if (left.length > 0) pendingAsks.set(turnId, left);
      else {
        pendingAsks.delete(turnId);
        // A final answer that came while the person was asked would have closed the turn without the question.
        const stashed = deferredClose.get(turnId);
        if (stashed === undefined || asks.length === 0) continue;
        deferredClose.delete(turnId);
        finalWhileAsking.delete(turnId);
        maybeCloseTurn(stashed, turnId, messageOf(turnId), false);
      }
    }
  }

  /** The part indexes whose text repeats a changed output rendering (see
   *  drive()): skipped here and in the aggregate. */
  function skippedParts(event: AdkEvent, parts: readonly AdkPart[]): Set<number> {
    const renderedOutput = changedOutputRendering(event.output);
    const skipped = new Set<number>();
    if (renderedOutput !== undefined)
      parts.forEach((p, idx) => {
        if (p.thought !== true && typeof p.text === "string" && p.text === renderedOutput) skipped.add(idx);
      });
    return skipped;
  }

  /** An event's reading against the aggregate windows of a turn (the rules
   *  are stated in drive()). */
  /** Settles the hold a state record put on the event's own window (see
   *  `heldByStateRecord`): a later state record keeps it; any other event
   *  lifts it, and one without a partial flag closes the window first. */
  function settleStateRecordHold(turnId: string, event: AdkEvent, stateRecord: boolean): void {
    const key = aggregateWindowKey(turnId, event);
    if (stateRecord || !heldByStateRecord.delete(key)) return;
    if (event.partial === undefined) streamedText.delete(key);
  }

  /** The text parts of an event ADK's aggregation reads: non-thought text. */
  function aggregatedTextOf(parts: readonly AdkPart[], skipped: ReadonlySet<number>): string {
    return parts
      .filter((p, idx) => !skipped.has(idx) && p.thought !== true && typeof p.text === "string")
      .map((p) => p.text ?? "")
      .join("");
  }

  /** The adkAggregation key of an event's source, task and artifact. */
  function aggregationKey(event: AdkEvent, task: string | null, artifact: string): string {
    const author: unknown = windowAuthorOf(event);
    const branch: unknown = event.branch;
    const path: unknown = event.nodeInfo?.path;
    return JSON.stringify([
      typeof author === "string" ? author : null,
      typeof branch === "string" ? branch : null,
      typeof path === "string" ? path : null,
      task,
      artifact,
    ]);
  }

  /** The window key, on a turn, of an adkAggregation entry's artifact. */
  function aggregationWindowKey(turnId: string, key: string): string {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed)) return key;
    const artifact: unknown = parsed[4];
    const task: unknown = parsed[3];
    return JSON.stringify([turnId, parsed[0], parsed[1], parsed[2], relayStreamKey(typeof task === "string" ? task : null, `artifact:${typeof artifact === "string" ? artifact : ""}`)]);
  }

  /** The adkAggregation entry ADK's aggregate repeats: one of its author,
   *  node path, task and artifact, in any branch (ADK builds the aggregate
   *  without one), whose text equals the aggregate's, which holds text
   *  parts alone. */
  function mirroredAggregate(event: AdkEvent, parts: readonly AdkPart[], skipped: ReadonlySet<number>): string | undefined {
    const relay = relayOf(event);
    const record = relayRecordOf(event);
    const artifact = record !== undefined && isJsonObject(record["artifact"]) ? record["artifact"]["artifactId"] : undefined;
    if (relay === null || typeof artifact !== "string" || !isAdkRelayAggregate(event)) return undefined;
    if (!parts.every((p, idx) => skipped.has(idx) || (p.thought !== true && typeof p.text === "string" && p.text.length > 0))) return undefined;
    const text = aggregatedTextOf(parts, skipped);
    if (text.length === 0) return undefined;
    const own: unknown = JSON.parse(aggregationKey(event, relay.task, artifact));
    if (!Array.isArray(own)) return undefined;
    for (const [key, entry] of adkAggregation) {
      const parsed: unknown = JSON.parse(key);
      if (Array.isArray(parsed) && parsed[0] === own[0] && parsed[2] === own[2] && parsed[3] === own[3] && parsed[4] === own[4] && entry.text === text) return key;
    }
    return undefined;
  }

  /** Follows ADK's aggregation (adkAggregation) through one relayed event. */
  function trackAdkAggregation(event: AdkEvent, parts: readonly AdkPart[], skipped: ReadonlySet<number>): void {
    const relay = relayOf(event);
    const record = relayRecordOf(event);
    if (relay === null || record === undefined || isAdkRelayAggregate(event) || isMarkedAdkPartial(record)) return;
    const kind = record["kind"];
    if (kind === "task" || (kind === "status-update" && record["final"] === true)) {
      const own: unknown = JSON.parse(aggregationKey(event, null, ""));
      if (!Array.isArray(own)) return;
      for (const key of [...adkAggregation.keys()]) {
        const parsed: unknown = JSON.parse(key);
        if (Array.isArray(parsed) && parsed[0] === own[0] && parsed[1] === own[1] && parsed[2] === own[2]) adkAggregation.delete(key);
      }
      return;
    }
    const artifact = isJsonObject(record["artifact"]) ? record["artifact"]["artifactId"] : undefined;
    if (kind !== "artifact-update" || typeof artifact !== "string") return;
    const key = aggregationKey(event, relay.task, artifact);
    const last = record["lastChunk"] === true;
    if (record["append"] !== true) {
      adkAggregation.delete(key);
      if (last) return;
    }
    const previous = adkAggregation.get(key);
    const base = previous !== undefined && !previous.closed ? previous.text : "";
    adkAggregation.set(key, { text: base + aggregatedTextOf(parts, skipped), closed: last });
  }

  function readWindow(turnId: string, event: AdkEvent, parts: readonly AdkPart[], skipped: ReadonlySet<number>, isPartial: boolean) {
  const isTextPart = (p: AdkPart, idx: number): boolean =>
    !skipped.has(idx) &&
    p.thought !== true &&
    p.functionCall === undefined &&
    typeof p.text === "string" &&
    p.text.length > 0;
  const carriesText = parts.some(isTextPart);
  const relay = relayOf(event);
  const relayStream = relay === null ? null : relayStreamKey(relay.task, relay.stream);
  const ownKey = aggregateWindowKey(turnId, event, relayStream);
  const snapshot = !isPartial && relay !== null && relay.stream === "snapshot" ? relay : null;
  const restated = snapshot !== null ? snapshotWindows(streamedText, turnId, event, snapshot.task) : null;
  // ADK's aggregate that repeats its artifact's chunks exactly as ADK
  // aggregated them (adkAggregation) reads that artifact's window, if open,
  // and renders nothing.
  const mirrorKey = isPartial ? undefined : mirroredAggregate(event, parts, skipped);
  const mirrorWindow = mirrorKey !== undefined ? aggregationWindowKey(turnId, mirrorKey) : undefined;
  const candidates = isPartial
    ? []
    : mirrorWindow !== undefined
      ? (streamedText.has(mirrorWindow) ? [mirrorWindow] : [])
    : restated !== null
      ? [...restated.artifacts, ...restated.status]
      : windowCandidates(streamedText, turnId, event, ownKey, relay, relayStream);
  const [onlyCandidate] = candidates;
  const readKey = mirrorWindow ?? (!isPartial && candidates.length === 1 && onlyCandidate !== undefined ? onlyCandidate : ownKey);
  const alreadyStreamed = isPartial
    ? (streamedText.get(ownKey) ?? "")
    : mirrorKey !== undefined
      ? (adkAggregation.get(mirrorKey)?.text ?? "")
    : restated !== null
      ? snapshotReading(
          restated.artifacts.map((key) => streamedText.get(key) ?? "").join(""),
          restated.status.map((key) => streamedText.get(key) ?? "").join(""),
          parts
            .filter(isTextPart)
            .map((p) => p.text ?? "")
            .join(""),
        )
      : candidates.length === 1
        ? (streamedText.get(readKey) ?? "")
        : "";
  const matchesWindow = !isPartial && alreadyStreamed.length > 0 && carriesText;
  const eventText = matchesWindow
    ? parts
        .filter(isTextPart)
        .map((p) => p.text ?? "")
        .join("")
    : "";
  const suffixRepeat = matchesWindow && alreadyStreamed.endsWith(eventText);
  const isAggregate =
    matchesWindow &&
    (eventText.startsWith(alreadyStreamed) || alreadyStreamed.startsWith(eventText) || suffixRepeat);
  const aggregateText = isAggregate ? eventText : "";
  const suppressAggregateText =
    isAggregate && aggregateText.length > 0 && (alreadyStreamed.startsWith(aggregateText) || suffixRepeat);
    return { isTextPart, carriesText, ownKey, relay, relayStream, snapshot, candidates, readKey, alreadyStreamed, isAggregate, aggregateText, suppressAggregateText, mirrorKey };
  }

  /** Whether an event after a success close only repeats the closed turn's
   *  streamed text: ADK's aggregate after a message-less block chunk closed
   *  the turn. It stays on that turn, where the window suppresses it, rather
   *  than opening a new one. */
  function repeatsClosedTurn(turnId: string, event: AdkEvent): boolean {
    if (event.partial === true) return false;
    // ADK's aggregate stays only when it maps nothing there but its state.
    if (isAdkRelayAggregate(event) && !isBareAdkRelayAggregate(event)) return false;
    const { parts } = splitPayloadParts(event.content?.parts ?? []);
    if (parts.length === 0) return false;
    const skipped = skippedParts(event, parts);
    const reading = readWindow(turnId, event, parts, skipped, false);
    // The repeat can hold the thinking its source streamed too. New thinking, or
    // a signature the turn has not given, is no repeat.
    const thoughts = parts.filter((p, idx) => !skipped.has(idx) && p.thought === true);
    const streamed = streamedThoughts.get(reading.readKey) ?? "";
    const thinking = thoughts.map((p) => p.text ?? "").join("");
    const given = thoughtBlocks.get(reading.readKey) ?? [];
    const repeatsThinking =
      (streamed.startsWith(thinking) || streamed.endsWith(thinking)) &&
      thoughts.every((p) => typeof p.text === "string" && (p.thoughtSignature === undefined || given.some((block) => block.signature === p.thoughtSignature)));
    return (
      reading.suppressAggregateText &&
      repeatsThinking &&
      parts.every((p, idx) => skipped.has(idx) || p.thought === true || reading.isTextPart(p, idx) || p.text === "")
    );
  }

  /** Whether an event after a success close only repeats the token count of the
   *  event before it: when a streamed reply ends with an image or code, ADK
   *  yields that part as a finished event and then its aggregate, which holds no
   *  content and the same finish reason and count (partial: false). A reply with no content at all, cut at
   *  a limit or blocked, comes twice in the same way. It is the same call. */
  function repeatsClosedReport(turnId: string, event: AdkEvent): boolean {
    const { usageMetadata, finishReason, errorCode, ...others } = event;
    // ADK gives a reply that ends at a limit or a block its finish reason as an error code too.
    const rest = errorCode === undefined || errorCode === finishReason ? others : { ...others, errorCode };
    return event.partial === false && finishReason !== undefined && usageMetadata !== undefined && lastReport.get(turnId) === reportKey(event) && !needsTurn(rest);
  }

  /** An event's agent, its finish reason and its token count. */
  function reportKey(event: AdkEvent): string {
    return canonicalJson(JsonValue.parse([event.author ?? null, event.branch ?? null, event.finishReason ?? null, event.usageMetadata ?? null]));
  }

  /** A turn's usage, read as Live's when its reports are. */
  function usageOf(turnId: string, fallback?: AdkEvent["usageMetadata"]): AgUsage | undefined {
    return withoutUnknown(turnId, mapUsage(usageByTurn.get(turnId) ?? fallback, isLiveUsage(turnId)));
  }
  const isLiveUsage = (turnId: string): boolean => liveSession && liveReportsOnly.get(turnId) === true;
  /** The usage without the counts that not each of the turn's replies reported. On Live the total is made of the other two. */
  function withoutUnknown(turnId: string, usage: AgUsage | undefined): AgUsage | undefined {
    const unknown = countsNotKnown(usageReportsByTurn.get(turnId) ?? []);
    if (usage === undefined || unknown.size === 0) return usage;
    const sum = usageByTurn.get(turnId);
    const isMade = isLiveUsage(turnId) || (sum?.candidatesTokenCount === undefined && sum?.responseTokenCount !== undefined);
    const noTotal = unknown.has("totalTokens") || isMade;
    const left = Object.fromEntries(Object.entries(usage).filter(([k]) => !(k === "totalTokens" || k === "totalTokensRaw" ? noTotal : unknown.has(k))));
    return Object.keys(left).some((k) => k !== "cumulative") ? AgUsage.parse(left) : undefined;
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
      if (held.since.length > 0) streamedText.set(key, held.since);
      else streamedText.delete(key);
    }
  }

  /** An event after a finished turn without its results, when it holds nothing else that needs a turn and
   *  each is a second one for its call: they ride as other late values do, since a turn of their own
   *  would end as aborted after a run that ended well. */
  function withoutLateRepeats(event: AdkEvent, limit: EventReader): AdkEvent {
    const parts = event.content?.parts ?? [];
    const repeats = parts.flatMap(({ functionResponse: fr }) => (isJsonObject(fr) && typeof fr.id === "string" && answeredToolCalls.has(fr.id) ? [fr] : []));
    if (parts.length === 0 || repeats.length < parts.length) return event;
    const rest: AdkEvent = { ...event, content: undefined };
    const { base, generation } = generationFor(event);
    if (needsTurn(rest) || !successClosed.has(generation === 0 ? base : `${base}_g${generation}`)) return event;
    for (const fr of repeats) a.emitExt("google", "after-turn", { native: { functionResponse: repeatedResponse(fr, limit) } });
    return rest;
  }

  function drive(event: AdkEvent, relayEchoOmitted: number, leftOut: boolean): void {
    const limit = readerOf(readLimit());
    beginRun(event);
    event = withoutLateRepeats(event, limit);
    if (isAbortSeal(event)) {
      const { base, generation } = generationFor(event);
      if (hostCompleted.has(generation === 0 ? base : `${base}_g${generation}`)) event = { ...event, content: undefined, errorCode: undefined, errorMessage: undefined };
    }
    const turnId = liveTurnFor(event, relayEchoOmitted > 0);
    // ADK re-yields a bare `{interrupted}` after a message that carried both
    // turnComplete and interrupted (utils/live_connection_utils.js, @google/adk
    // 2.1.0). For a generation the barge-in already closed, it adds nothing:
    // no new turn and no second terminal, so the facet emits nothing for it.
    // An event push() removed parts from is not that re-yield even when
    // nothing is left of it: its marker needs a turn, so it opens the next
    // generation as an event with content would.
    if (turnId === undefined) {
      noteUnknown(event, undefined, leftOut);
      return;
    }
    if (isLiveEvidence(event)) liveSession = true;
    if (!messageByTurn.has(turnId) && isOfConnection(event)) return; // it opens no turn, and no message of the agent
    event = afterStop(event, turnId);
    const received = event;
    // Its empty text would be a block of the finished turn.
    if (successClosed.has(turnId) && !needsTurn(event)) event = { ...event, content: undefined };
    // Of a person's speech ADK names the model and the branch that listened. The agent's own events name them too, and a block
    // with them would stand in a message of the agent that says nothing.
    if (isPersonsSpeech(event)) event = { ...event, modelVersion: undefined, branch: undefined };
    event = withPublicModelName(event);
    driven = event;
    movedTo.clear();
    const messageId = ensureOpen(turnId, event);
    noteStructuredAnswer(turnId, event);
    // A relayed repeat of the forwarded request whose parts push() removed:
    // one content-free marker, after the opening of the turn the event maps
    // into.
    if (relayEchoOmitted > 0) a.emitExt("google", "relay-echo-omitted", { parts: relayEchoOmitted });
    // A part holding text beside a payload member, or two payload members, is
    // split before any reader below classifies it (see splitPayloadParts), so
    // its text joins the aggregate as text does and each payload member maps
    // through its own arm.
    const { parts, origin: nativeIndexOf } = splitPayloadParts(event.content?.parts ?? []);
    const progress = relayedProgress(event);
    const isPartial = event.partial === true;
    // A state record and nothing else (no content, no partial flag): it holds the window it follows.
    const stateRecord = stateRecordOnly(event);
    // ADK renders an object `output` as the same event's text part, byte-equal
    // to JSON.stringify(output) (workflow/base_node.js toContent → valueToText).
    // When the node-data reduction changed that output, the rendering would
    // repeat what the reduction removed, so that one part is skipped here and
    // in the aggregate below. Nothing else matches: not a string output, not
    // a substring, not model text.
    const skipped = skippedParts(event, parts);

    // STREAMED-text citations carrier (audit M22): groundingMetadata is
    // EVENT-level, not per-part. A Gemini grounding response carries the full
    // grounded answer in a single (non-thought, non-function-call) text part, so
    // the FIRST such part in this event's `parts[]` is the citation carrier for
    // ALL of this event's groundingSupports segments — attached at that one
    // part's text.end below (never a per-segment supplement block).
    const turnSources = groundingByTurn.get(turnId) ?? { idByChunk: new Map(), used: new Set(), next: 0, calls: new Map() };
    groundingByTurn.set(turnId, turnSources);
    const groundedCall = groundedCallOf(turnSources, aggregateWindowKey(turnId, event), event);
    const addedSources = readGroundingChunks(turnSources, groundedCall, event.groundingMetadata?.groundingChunks);
    const citations = mapGroundingCitations(event.groundingMetadata, turnSources, groundedCall);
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
    const streamedKinds = new Set<string>();
    const wholeMessage = isRelayedWhole(event);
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

    // §8.3 — the aggregate suppression (§8.0 item 3). ADK re-yields a model
    // call's streamed text as one `partial: false` event: when the call closes,
    // in SSE before a non-text part in the same stream, and on the Live path
    // before a tool call, on a switch between thought and text, and on a
    // barge-in. The window holding the
    // text streamed so far is keyed per turn AND per source (author, branch,
    // node path, and for an event ADK's A2A relay forwards, the relayed stream:
    // one artifact, or the status messages; an absent value is its own key), so
    // interleaved streams never share one. Every non-partial event of the
    // source closes it, except the ones ADK yields between a call's chunks and
    // its re-yield, none of which carries text: a block chunk (no content, a
    // finishReason), a Live usage report or grounding record (no content and
    // nothing else a closing record carries: no errorCode, errorMessage,
    // finishReason, turnComplete or state or artifact delta, and for the usage
    // report no interruption), an event about the connection alone, a
    // transcription event, a `partial: false` event whose
    // parts are all non-text (a function call or media before the Interactions
    // route's re-yield), and a function response (progressive SSE runs a tool
    // mid-stream). A state record (stateRecordOnly) holds it for the source's
    // next event instead (heldByStateRecord). A text event that closes the window is its re-yield when
    // one text starts with the other (equal; longer by text no chunk streamed,
    // whose tail renders; or shorter, a callback's replacement whose bytes
    // already streamed) or when the streamed text ends with its text (a later
    // call's re-yield after a call whose close never arrived, or ADK's
    // structured-output rewrite); any other text renders in full. An event
    // without a branch that finds no window under its own key (ADK's A2A relay
    // rebuilds its re-yield without one, and a failed call's in-band error
    // carries none) reads the open windows of the same turn, author and node
    // path: a re-yield matches only when exactly one is open, and a text-less
    // event that ends the match ends them all (a text with two or more
    // candidates closes none). A relayed stream is scoped by its A2A task. A
    // relayed artifact with no window of its own reads its task's status
    // window; a relayed Task or Message restates its task, so it is read, in
    // the order ADK renders a Task, against that task's artifact windows and
    // then its status window (snapshotReading), and closes them; and
    // the relaying agent's own failure event ends every relayed window of its
    // author and node path. An empty text part is not text.
    settleStateRecordHold(turnId, event, stateRecord);
    settleLiveHold(turnId, event, parts, skipped);
    const {
      isTextPart,
      carriesText,
      ownKey,
      relay,
      relayStream,
      snapshot,
      candidates,
      readKey,
      alreadyStreamed,
      isAggregate,
      aggregateText,
      suppressAggregateText,
      mirrorKey,
    } = readWindow(turnId, event, parts, skipped, isPartial);
    let residualTail =
      isAggregate && !suppressAggregateText ? aggregateText.slice(alreadyStreamed.length) : "";
    // A window the settling above closed ends its block. So does a non-partial
    // event with content: first what an aggregate adds to its text, and the
    // aggregate's citations when the block holds the text they index.
    endClosedStreams();
    let citationsPlaced = citations === undefined;
    if (!isPartial && parts.length > 0) {
      const block = streamBlocks.get(readKey);
      if (block?.kind === "text" && isAggregate && residualTail.length > 0 && block.text === alreadyStreamed) {
        block.finished = false;
        streamChunk(readKey, block.messageId, "text", residualTail, undefined, undefined);
        residualTail = "";
      }
      // A signature that only the repeat of the streaming text holds.
      const signature = parts.find((part) => part.thought !== true && typeof part.text === "string" && part.thoughtSignature)?.thoughtSignature;
      if (block?.kind === "text" && isAggregate && block.signature === undefined && typeof signature === "string" && aggregateText === block.text) block.signature = signature;
      const cited = citedPartIndex >= 0 ? parts[citedPartIndex]?.text : undefined;
      const fits = block?.kind === "text" && isAggregate && cited === block.text;
      endStreamBlock(readKey, fits ? citations : undefined);
      if (fits) citationsPlaced = true;
      endStreamBlock(ownKey);
    }
    let accumulated = alreadyStreamed;

    // The agent goes on: its model writes, or ADK reports an error or an interruption of it. So a held response of this
    // agent that no ask is about is what the model has, and it goes out first. For another agent it says nothing: the
    // question about the call may still come.
    const goesOn = hasModelOutput(event) || event.interrupted === true || inBandErrorOf(event, failures.carry) !== undefined;
    if (goesOn && !parts.some((p) => isReservedCall(p))) releaseHeld(turnId, false, aggregateWindowKey(turnId, event));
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
          if (index === citedPartIndex) citationsPlaced = true;
          residualTail = "";
        }
        accumulated += part.text ?? "";
        return;
      }
      const isText = typeof part.text === "string";
      // A summary of older conversation is no answer: its text is a compaction block (spec §2). What else its
      // part holds goes on as it would without the text, and a citation of it as one no block holds.
      if (isSummaryText(event, part)) {
        a.contentBlock(messageId, { type: "compaction", text: part.text });
        const { text: _text, ...others } = part;
        if (Object.keys(others).length === 0) return;
        part = others;
      } else if (index === citedPartIndex) citationsPlaced = true;
      if (isPartial && !isText) endStreamBlock(ownKey);
      // ADK's repeat of thinking it streamed renders nothing, a longer one only
      // its tail. A signature only the repeat has still rides.
      let rendered = part;
      if (!isPartial && isText && part.thought === true) {
        const added = newThinking(readKey, part.text ?? "");
        if (added === "" && part.text !== "") {
          // With its message ended, the signature comes as a thought without text.
          if (signThought(readKey, part.text ?? "", part.thoughtSignature)) return;
        }
        if (added !== part.text) rendered = { ...part, text: added };
      }
      if (replyKey !== undefined && sentInPieces.isRepeat(replyKey, part, isPartial)) return;
      const contributed = driveAdkPart(
        a,
        rendered,
        index,
        nativeIndexOf[index] ?? index,
        event,
        messageId,
        turnId,
        isPartial,
        limit,
        assembledToolCalls,
        streamsCall,
        answeredToolCalls,
        heldResponses,
        reserved.cards,
        toolCallMint,
        nullIdResponseIds,
        blockIds,
        progress,
        index === citedPartIndex ? citations : undefined,
        isPartial
          ? (kind, text, signature, state, cites) => {
              streamChunk(ownKey, messageId, kind, text, signature, state, cites, wholeMessage || streamedKinds.has(kind));
              if (text !== "") streamedKinds.add(kind);
            }
          : undefined
      );
      if (isPartial) accumulated += contributed;
    });
    // Citations of a repeat that rendered no text and whose text is not the
    // streamed block's: ADK's own list, so they are not lost. A chunk's come
    // again with the repeat, and those a block already holds are placed.
    const placed = placedCitations.get(turnId) ?? new Set<string>();
    placedCitations.set(turnId, placed);
    for (const citation of citations ?? []) {
      if (citationsPlaced) placed.add(JSON.stringify(citation));
    }
    if (!isPartial && !citationsPlaced && citations?.some((citation) => !placed.has(JSON.stringify(citation)))) {
      carryRaw(a, messageId, successClosed.has(turnId) || stoppedTurns.has(turnId), { groundingSupports: event.groundingMetadata?.groundingSupports }, limit);
    }
    if (isPartial && event.finishReason !== undefined) {
      const block = streamBlocks.get(ownKey);
      if (block !== undefined) block.finished = true;
    }

    const stateDelta: unknown = event.actions?.stateDelta;
    const artifactDelta: unknown = event.actions?.artifactDelta;
    // Two records ADK's Live aggregator yields on their own between a call's
    // chunks and its repeat: its usage report, and the grounding metadata of
    // a message with no parts (a barge-in's among them). One that also carries
    // anything that ends a call is neither, and closes the window.
    const endsNoCall =
      event.errorCode === undefined &&
      event.errorMessage === undefined &&
      event.turnComplete !== true &&
      !Object.hasOwn(event, "liveSessionResumptionUpdate") &&
      !Object.hasOwn(event, "goAway") &&
      !(isJsonObject(stateDelta) && Object.keys(stateDelta).length > 0) &&
      !(isJsonObject(artifactDelta) && Object.keys(artifactDelta).length > 0);
    const bareReport = isBareUsageReport(event);
    // ADK keeps the text of the call at an event about the connection, and repeats all of it later. Only after a new
    // connection it repeats the text since then.
    const connection = isOfConnection(event);
    const usageReportOnly = (endsNoCall && event.interrupted !== true && event.usageMetadata?.responseTokenCount !== undefined) || bareReport;
    const groundingOnly = endsNoCall && event.groundingMetadata !== undefined;
    const keepsWindowOpen =
      !carriesText &&
      (connection ||
        (event.partial === undefined && parts.length === 0 && (event.finishReason !== undefined || usageReportOnly || groundingOnly)) ||
        event.inputTranscription !== undefined ||
        event.outputTranscription !== undefined ||
        (event.partial === false && parts.length > 0) ||
        (parts.length > 0 && parts.every((p) => p.functionResponse !== undefined)));
    if (isPartial) {
      streamedText.set(ownKey, accumulated);
      const held = heldByLiveRecord.get(ownKey);
      if (held !== undefined) held.since += accumulated.slice(alreadyStreamed.length);
    }
    else if (carriesText) for (const key of snapshot !== null ? candidates : [readKey]) streamedText.delete(key);
    else if (stateRecord) {
      for (const key of candidates) if (streamedText.has(key)) heldByStateRecord.add(key);
    } else if (!keepsWindowOpen) for (const key of [...candidates, ...relayWindowsEndedBy(streamedText, turnId, event, relay)]) streamedText.delete(key);
    if ((bareReport || connection) && !isPartial) for (const key of candidates) if (streamedText.has(key)) heldByLiveRecord.set(key, { turnId, since: "", shapeOnly: true });
    for (const key of [...heldByLiveRecord.keys()]) if (!streamedText.has(key)) heldByLiveRecord.delete(key);
    endClosedStreams();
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

    trackClose(event, turnId);
    if (!isPartial) trackLongRunning(event, turnId);
    const asksBefore = pendingAsks.get(turnId)?.length ?? 0;
    // The event's text, when the client has it word for word.
    const ownText = parts.filter((part, index) => !skipped.has(index) && part.thought !== true && typeof part.text === "string").map((part) => part.text).join("");
    const sentText = isAggregate && alreadyStreamed !== ownText && !ownText.startsWith(alreadyStreamed) ? undefined : ownText;
    driveAdkTopLevel(a, event, messageId, turnId, pendingAsks, reserved, streamedTranscription, carriedModelVersion, () => (personsMessage.has(turnId) || unopened.has(turnId) ? modelNameOf(event) : messageByTurn.get(turnId)?.model), lastPlaces, closedTurns.has(turnId), successClosed.has(turnId) || stoppedTurns.has(turnId), addedSources, failures.carry, carryDocumentAddress, personSays, sentText, limit, (box) => replyKey !== undefined && sentInPieces.isShown(replyKey, box, isPartial)); // standalone and content arms
    if (replyKey !== undefined && !isPartial && (event.finishReason !== undefined || parts.some((p) => typeof p.text === "string" || p.functionResponse !== undefined))) sentInPieces.delete(replyKey);
    if ((pendingAsks.get(turnId)?.length ?? 0) > asksBefore) {
      const authors = askingAuthors.get(turnId) ?? new Set<string | undefined>();
      authors.add(event.author);
      askingAuthors.set(turnId, authors);
    }
    // Spec §8.0 item 26: an ask is pending only while its adk_request_* call
    // has no functionResponse in a non-partial event of the invocation. One
    // that answers it (the client-abort seal answers every unanswered call)
    // ends the ask, and a turn holding no pending ask does not close paused.
    if (!isPartial) pruneAnsweredAsks(turnId, parts);
    // A turn gets ONE terminal: an interrupt on a turn that already closed
    // (a second barge-in, or one after a success close) adds none.
    if (event.interrupted === true && !closedTurns.has(turnId)) interruptPending.add(turnId);
    carryLiveUsageDetails(event, turnId, messageId, isPartial, limit);
    if (parts.some((p) => p.functionResponse !== undefined)) awaitingReply.add(turnId);
    else if (hasModelOutput(event)) awaitingReply.delete(turnId);
    // A non-relayed event's own window key is its source key.
    recordErrorAndUsage(event, turnId, isPartial, relayStream === null ? ownKey : aggregateWindowKey(turnId, event, null));
    maybeCloseTurn(event, turnId, messageId, isPartial);
    if (!isPartial && event.finishReason !== undefined && event.usageMetadata !== undefined) lastReport.set(turnId, reportKey(event));
    else lastReport.delete(turnId);
    // Spec §8.0 item 35: the client-abort seal is the invocation's native
    // terminal. Its functionResponse parts closed their calls above (item 25);
    // it closes the turn now, from this push().
    if (!isPartial && isAbortSeal(event) && !closedTurns.has(turnId)) closeCancelled(turnId);
    // The interrupted generation closes on its own turnComplete (its trailing
    // usageMetadata arrives before it), or at flush() / host completion.
    if (!isPartial && event.turnComplete === true && interruptPending.has(turnId)) closeInterrupted(turnId);
  }

  /** Gemini Live prices per modality (text vs audio), so its usage reports'
   *  `promptTokensDetails` / `responseTokensDetails` ride the message's
   *  metadata (a `message.metadata` event, key `usageDetails`), one entry per report, less what nobody knows in it, and never
   *  summed. Each report re-emits the whole list (message metadata folds by
   *  key, so the last emission holds every report). The list is the TURN's,
   *  like the turn-summed `usage`, and rides the turn's current message; a turn
   *  with more than one message carries it on the later one. Live path only:
   *  generateContent streams are unchanged. From `@google/adk` 2.7.0 the value of
   *  `responseTokensDetails` comes from `candidatesTokensDetails`. */
  function carryLiveUsageDetails(event: AdkEvent, turnId: string, messageId: string, isPartial: boolean, limit: EventReader): void {
    const um = event.usageMetadata;
    if (!isPartial && um !== undefined) {
      const bare = isBareUsageReport(event);
      const named = um.responseTokenCount !== undefined && um.candidatesTokenCount === undefined;
      // A report with neither output counter says nothing about whose it is.
      if (um.candidatesTokenCount !== undefined || um.responseTokenCount !== undefined) liveReportsOnly.set(turnId, bare && liveReportsOnly.get(turnId) !== false);
      const response = bare ? um.candidatesTokensDetails : um.responseTokensDetails;
      const given: { [k: string]: JsonValue } = {
        ...(um.promptTokensDetails !== undefined ? { promptTokensDetails: um.promptTokensDetails } : {}),
        ...(response !== undefined ? { responseTokensDetails: response } : {}),
      };
      const entry = bare || named ? limit.records(given) : {};
      if (isJsonObject(entry) && Object.keys(entry).length > 0) pendingUsageDetails.set(turnId, [...(pendingUsageDetails.get(turnId) ?? []), entry]);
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
    if (!messageByTurn.has(turnId)) {
      if (closedTurns.has(turnId)) return void a.emitExt("google", "after-turn", { native: { usageDetails: list } });
      openAgentMessage(turnId, event); // only a person has spoken in the turn
    }
    a.emit({ type: "message.metadata", messageId, metadata: { usageDetails: list } });
  }

  function ownBase(event: AdkEvent): string {
    const key = turnKey(event);
    return key !== undefined ? `turn_${invokeStem}_${key}` : `turn_${invokeStem}`;
  }
  function generationFor(event: AdkEvent): { readonly base: string; readonly generation: number } {
    const own = ownBase(event);
    const base = takenBy.get(own) ?? own;
    return { base, generation: generationOf.get(base) ?? 0 };
  }

  /** The turn an event belongs to: `turn_<stem>_<key>` (or `turn_<stem>` with no
   *  key), with `_g<n>` for the n-th generation after a barge-in closed the
   *  previous one. `undefined` for ADK's bare `{interrupted}` re-yield: the one
   *  that directly follows a message carrying both turnComplete and
   *  interrupted (utils/live_connection_utils.js yields that message's final
   *  response, then the bare flag). Any other bare `{interrupted}` after a
   *  barge-in closed the generation interrupts the next one. */
  function liveTurnFor(event: AdkEvent, omittedParts = false): string | undefined {
    const { base, generation: g } = generationFor(event);
    const reyield = previousBothFlags.get(base) === true;
    previousBothFlags.set(base, event.turnComplete === true && event.interrupted === true);
    const current = g === 0 ? base : `${base}_g${g}`;
    // Any event after a success close opens the next generation, so no
    // message or block event names the closed turn (SPEC :959): content, a
    // usage report, a carry, an interruption. An `{interrupted}` after a
    // success close interrupts the next generation, which then closes
    // turn.abort interrupted; ADK's bare re-yield after a message carrying
    // both flags follows an interrupt close, handled below. Two stay: an event
    // that needs no turn (needsTurn), whose metadata rides an ext event
    // (carryRaw), and an aggregate that only repeats the closed turn's streamed
    // text (the window suppresses it).
    const afterSuccess =
      successClosed.has(current) &&
      (omittedParts || needsTurn(event)) &&
      !repeatsClosedTurn(current, event) &&
      !repeatsClosedReport(current, event);
    if (!interruptClosed.has(current) && !afterSuccess) return current;
    if (!afterSuccess && reyield && event.interrupted === true && !hasLiveContent(event) && !omittedParts) return undefined;
    generationOf.set(base, g + 1);
    return `${base}_g${g + 1}`;
  }

  /** interrupted → turn.abort, after the event's own content and carries and
   *  after its message.end (INV-MSG: nothing of the turn follows its terminal).
   *  The turn is marked closed in the facet's own bookkeeping too (audit M21),
   *  so neither maybeCloseTurn nor flush() fabricates a later success. The
   *  message.end carries the turn's accumulated usage, as flush()'s does. */
  /** Drop each pending ask of the turn whose adk_request_* call one of these
   *  parts answers (spec §8.0 item 26). */
  function pruneAnsweredAsks(turnId: string, parts: readonly AdkPart[]): void {
    const asks = pendingAsks.get(turnId);
    if (asks === undefined) return;
    const answered = new Set<string>();
    for (const p of parts) {
      const id: unknown = p.functionResponse?.id;
      if (typeof id === "string") answered.add(id);
    }
    if (answered.size === 0) return;
    const left = asks.filter((ask) => !answered.has(requestIdOf(ask) ?? ""));
    if (left.length === asks.length) return;
    if (left.length > 0) pendingAsks.set(turnId, left);
    else pendingAsks.delete(turnId);
  }

  /** Spec §8.0 item 35: the client-abort seal closes the invocation's turn with
   *  one turn.abort, reason "cancelled", and no `error` or `turn.error`. As for
   *  an interruption (item 17), the message.end before it carries the turn's
   *  accumulated usage, and the turn is marked closed, so neither the
   *  host-completion event nor flush() adds a terminal. */
  function closeCancelled(turnId: string): void {
    markClosed(turnId);
    stoppedTurns.set(turnId, { told: false });
    closeMessages(turnId, usageOf(turnId));
    a.emit({ type: "turn.abort", turnId, reason: "cancelled" });
  }

  function closeInterrupted(turnId: string): void {
    interruptPending.delete(turnId);
    interruptClosed.add(turnId);
    markClosed(turnId);
    closeMessages(turnId, usageOf(turnId));
    a.emit({ type: "turn.abort", turnId, reason: "interrupted" });
  }

  const normalizer = {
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
      // Core's alone: what became of the inputs. It needs a place where no turn is open, so a turn for questions alone ends.
      const closeQuestion = (): void => {
        const turnId = openAskTurn();
        if (turnId !== undefined && askTurns.get(turnId) === false) closeAskTurn(turnId);
      };
      if (a.inputReport(read, { vendor: "google", threadId, closeQuestion })) return a.drain();
      const hostErr = hostErrorOf(read);
      if (hostErr !== undefined) {
        // Like the completion sentinel below, a host<->facet contract input
        // (SPEC §8.0 host obligation 1), not a framework native.
        hostError(hostErr);
        runFailed = true;
        return a.drain();
      }
      if (isJsonObject(read) && read["type"] === ADK_HOST_OPEN_CALL) {
        leaveToClient(read["toolCallId"]);
        return a.drain();
      }
      // A report of the host is a host<->facet contract input (SPEC §8.0 host
      // obligation 4), like obligation 1's `__host_error__`: NOT a framework
      // native. So §8.0's graceful-degradation rule ("MUST NOT silently drop a
      // native event") does not bind it. The completion is ignored with the
      // option OFF. The reports on refusals and starts say what ADK's own stream
      // says, or what the wire has no place for yet: they do nothing here.
      const report = readHostReport(read);
      if (report !== undefined) {
        if (report !== "malformed" && report.type === HOST_CANCELLED) {
          runFailed = true; // also where no turn is open
          openForResults();
        }
        if (report === "malformed" && isJsonObject(read) && (read["type"] === HOST_ASK || read["type"] === HOST_ASK_END)) notAsked("malformed", String(read["type"]));
        else if (report === "malformed") a.emit({ type: "error", code: "malformed_host_report", message: MALFORMED_REPORT });
        else if (report.type === HOST_CANCELLED) for (const turnId of [...openTurns].reverse()) if (!closedTurns.has(turnId)) closeCancelled(turnId);
        if (report !== "malformed" && report.type === HOST_ASK) hostAsk(report.ask);
        if (report !== "malformed" && report.type === HOST_ASK_END) hostAnswered(report.askId);
        if (report !== "malformed" && report.type === HOST_TOOL_RESULT) {
          for (const { ignoredType } of report.omitted ?? []) a.emitExt("google", "unparsed", unreadNotice({ unit: "part", reason: "unknown", name: ignoredType }, { carryOriginal: false, carryErrorText: false }));
          const open = [...openTurns].filter((turnId) => !closedTurns.has(turnId)).at(-1);
          if (open === undefined) resultsToTell.push(report.result);
          else tellResult(open, report.result);
        }
        if (report !== "malformed" && report.type === ADK_HOST_COMPLETE_TYPE && hostCompletion) hostComplete(report.result);
        return a.drain();
      }
      // The words of a failed tool, and copies of a text that was replaced, are
      // replaced before any reader sees them (see nativeWithPublicFailures).
      // An ADK event is read without its empty members and those of a type the
      // facet does not read (readableEvent).
      const { event: readable, leftOut } = isAdkEvent(read) ? readableEvent(read) : { event: read, leftOut: false };
      const json = nativeWithPublicFailures(readable, failures);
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
        // A notice, which holds nothing of it but the name of its kind. With
        // `carryOriginal` the native goes along, less the metadata entries the facet never carries,
        // with each ADK AuthCredential and each response named
        // adk_request_credential in it reduced in place (spec §8.0 item 28
        // (c), which reaches the unparsed payload): a native ADK did not
        // shape, such as one serialized from Python, can hold a state entry with
        // an exchanged token.
        const reduce = (v: JsonValue): JsonValue => reduceCarriedOrThrow(nativeWithCarriedMetadata(nativeWithErrorStatement(v, failures.carry)));
        const name = isJsonObject(event) ? event["type"] : undefined;
        a.emitExt("google", "unparsed", unreadNotice({ unit: "event", reason: "unknown", name, original: event }, { ...readerOf(readLimit()).unread, reduce }));
        return a.drain();
      }
      const agents = withoutPersonsWords(event);
      if (agents === undefined) return a.drain();
      // An Interactions response's repeated close (see lastInteractionsEvent).
      const close = interactionsClose(agents);
      if (close !== undefined && lastInteractionsEvent.get(close.interactionId) === close.mapped) return a.drain();
      if (close !== undefined) lastInteractionsEvent.set(close.interactionId, close.mapped);
      else if (typeof agents.interactionId === "string") lastInteractionsEvent.delete(agents.interactionId);
      drive(agents, omitted, leftOut || asksWithoutId(agents));
      return a.drain();
    },
    flush(): AgEvent[] {
      flushing = true;
      openForResults();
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
      for (const turnId of [...openTurns]) {
        if (closedTurns.has(turnId)) continue;
        if (interruptPending.has(turnId)) {
          closeInterrupted(turnId);
          continue;
        }
        // A pause the stream saw end (its pause-end event, or a final response
        // while an ask was pending) is a resolved pause, not a truncation: it
        // closes paused here (SPEC §8.0 item 26), and an in-band error of its
        // invocation then closes on its own turn. Asks with neither stay a
        // truncation, as above, unless the invocation met an in-band error:
        // that turn, like any other of such an invocation, closes turn.error
        // (spec §8.0 item 35, INV-FLUSH (2)).
        const asks = pendingAsks.get(turnId);
        const error = firstInBandError.get(turnId);
        if (asks !== undefined && (error !== undefined ? pausedByAdk(turnId) : pauseSignalled(turnId) || askTurns.has(turnId))) {
          closePaused(turnId, messageOf(turnId), asks);
          if (error !== undefined) closeErrorTurn(turnId, error, undefined);
          continue;
        }
        if (error !== undefined) {
          closeInvocationError(turnId, error, usageOf(turnId));
          continue;
        }
        markClosed(turnId);
        closeMessages(turnId, usageOf(turnId));
      }
      return a.flush();
    },
  };
  return { push: (native: JsonValue) => sent(normalizer.push(native)), flush: () => sent(normalizer.flush()) };
}

export { PACKAGE } from "./version.js";
export { createAdkInput, type AdkInputContent, type AdkInputConverter, type AdkOpenAsk, type AdkInputPart, type AdkEffort, type AdkInputSetup, type AdkPause, type AdkSettings, type AdkAskedAgain, type AdkQuestionEvent, type AdkSessionEvent, type AdkStep, type AdkStop } from "./input.js";
