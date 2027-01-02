/**
 * `@silverprotocol/openai-agents` — the OpenAI Agents SDK normalizer.
 *
 * Translates the OpenAI Agents JS SDK stream-event union into AgJSON events
 * (`AgEvent[]`, spec §4). The Agents SDK surfaces TWO event families on its
 * `RunStreamEvent` stream:
 *   1. `RunItemStreamEvent` (type:"run_item_stream_event") — a SEMANTIC wrapper
 *      around a completed `RunItem` (message / tool-call / tool-output /
 *      reasoning). Its `item.rawItem` is the protocol item.
 *   2. `RunRawModelStreamEvent` (type:"raw_model_stream_event") — its `data` is the
 *      Agents SDK's own `ResponseStreamEvent` union (`@openai/agents` protocol
 *      `StreamEvent`): the literals `output_text_delta`, `response_started`,
 *      `response_done`, and a generic `model` carrier (`{ type:"model"; event }`).
 *      The verbatim openai-node Responses events (`response.output_text.delta`,
 *      `response.function_call_arguments.delta`/`.done`, `response.completed`) ride
 *      INSIDE the `model` carrier's `event` field and use snake_case fields
 *      (`item_id`, `arguments`, `delta`, `output_index`, `sequence_number`,
 *      `incomplete_details`) — NOT camelCase.
 *
 * Both families are needed: the run-item wrapper gives the assembled tool-call /
 * reasoning items (with the `fc_`/`rs_` ids that are replay-load-bearing), while
 * the raw Responses deltas (in the `model` carrier) carry the streamed text + the
 * per-fragment tool-call argument accumulation the spec mandates (§8.1).
 *
 * A model that is not on the Responses API (Chat Completions, the AI SDK adapter, a
 * host's own Model) sends no Responses event. Its reply is translated from the
 * Agents SDK literals `output_text_delta` and `response_done` into the Responses
 * events it would have been (`routeModelRound`).
 *
 * The sole entry point is the STATEFUL {@link createOpenaiNormalizer} factory:
 * one fresh `StreamAssembler` per factory call holds the per-invoke closure state
 * (turn anchoring, fc_→call_id correlation, arg buffers, refusal flag) and drives
 * the engine from the SINGLE authoritative source per concern (BINDING canonical
 * model, plan §"Spike Findings"). `seq` is allocated monotonically from 0 by the
 * engine; the Router rebases to a global ordinal downstream (out of scope here).
 * This is the sole normalizer contract for this package — no rule-based
 * alternative exists.
 *
 * The `OpenAIStreamEvent` discriminated union below is a faithful PROJECTION of
 * the verified `@openai/agents` `RunStreamEvent` union + the openai-node
 * `ResponseStreamEvent` shapes — hand-defined as the fixture contract (the
 * subset the normalizer consumes) until the OpenAI runtime is wired. It is NOT a
 * raw-provider-event redefinition with an invented shape; field names match the
 * primary sources (snake_case for the openai-node Responses events). Verified
 * against the primary sources (June 2026):
 *   - openai/openai-agents-js packages/agents-core/src/events.ts
 *     (`RunItemStreamEvent` + `RunItemStreamEventName`;
 *      `RunRawModelStreamEvent.data: ResponseStreamEvent`)
 *   - openai/openai-agents-js packages/agents-core/src/items.ts
 *     (`RunMessageOutputItem`/`RunToolCallItem`/`RunToolCallOutputItem`/`RunReasoningItem`/
 *      `RunHandoffCallItem.{rawItem,agent}`/`RunHandoffOutputItem.{rawItem,sourceAgent,targetAgent}`)
 *   - openai/openai-agents-js packages/agents-core/src/types/protocol.ts
 *     (`AssistantMessageItem` / `FunctionCallItem.{callId,name,arguments,id}` /
 *      `FunctionCallResultItem.{callId,output}` / `ReasoningItem.{id,content,providerData}`;
 *      the `StreamEvent` union: `output_text_delta` {delta}, `response_started`,
 *      `response_done` {response}, and the generic `model` carrier {type:"model", event})
 *   - openai/openai-node responses event types (the `model` carrier's `event`):
 *     `response.output_text.delta` (`item_id`/`delta`/`output_index`/`content_index`/`sequence_number`),
 *     `response.function_call_arguments.delta` (`item_id`/`delta`),
 *     `response.function_call_arguments.done` (`arguments`/`item_id`),
 *     `response.completed`/`response.incomplete` (`response.incomplete_details.reason`),
 *     `response.failed` (`response.error.{message,code}` + openai-node ≥7.10.0's
 *      `error.misalignment` block, landed as an adapter notice message whose
 *      text block `_meta["openai/misalignment"]` holds it verbatim — SPEC §13.10,
 *      §8.0 item 33),
 *     and the reasoning item `rs_…` + `encrypted_content` stateless-replay payload
 *     (the `reasoning.encrypted_content` include; rides `ReasoningItem.providerData`).
 *
 * `@openai/agents` is declared an OPTIONAL peerDependency (for when its native
 * types are wanted) but is NOT imported — this package is fixture-only and the
 * SDK is not installed.
 *
 * KNOWN-DEFERRED (@openai/agents 0.13.2 audit, 2026-07-13 — adversarially
 * verified against both versions' dists; every surface below is OPT-IN and
 * needs a live capture before a faithful mapping slice, per fixture
 * discipline):
 *   - EXPERIMENTAL hosted multi-agent (`@openai/agents-openai/experimental/
 *     hosted-multi-agent`, opt-in via `multi_agent:{enabled:true}` +
 *     `OpenAI-Beta: responses_multi_agent=v1`): subagent `response.output_text.
 *     delta`s are indistinguishable from root-agent text at this seam (FIFO
 *     textEnd would mis-correlate); `agent_message` / `multi_agent_call` /
 *     `multi_agent_call_output` collaboration items and `agent.agent_name`
 *     attribution no-op in the raw-model arms; merged multi-response usage
 *     never reaches the `model:response.completed` usage seam (turn.done
 *     undercounts). Consumers of AgJSON see a plausible single-agent turn —
 *     mapping this without live wire would fabricate correlation (Tenet 6).
 *   - openai ≥6.46 programmatic tool calling — RESOLVED at 0.14.0 (the
 *     2026-07-29 carry): agents-core 0.14.0 promotes `program`/`program_output`
 *     to first-class protocol items (`ToolCallItem` / `RunToolCallOutputItem.
 *     rawItem` arms riding the already-handled `tool_called`/`tool_output`
 *     run-items — `dist/runner/modelOutputs.mjs` pushes them as
 *     `RunToolCallItem`/`RunToolCallOutputItem`), and `caller:{type,callerId}`
 *     provenance is a typed optional on the function/hosted/shell/apply-patch
 *     call+result items. The 0.13.2-era deferral premise (providerData-only
 *     reachability, no converter arm) no longer holds — see
 *     `OpenAIProgramCallItem`/`OpenAIProgramCallResultItem`/`OpenAIToolCaller`.
 *   - `response.inject.created`/`.failed` (hosted multi-agent lifecycle):
 *     verified immaterial — client-initiated echo, no content loss.
 */
import {
  AgBlock,
  sameArguments,
  addressWithoutLogin,
  publicLink,
  type AgEvent,
  type AgFinishReason,
  AgMeta,
  AgProviderMeta,
  AgUsage,
  type AgSafety,
  type AgSource,
  type AgSourcePayload,
  AgPausedAsk,
  type AgCitation,
  JsonValue,
  type Normalizer,
  StreamAssembler,
  NORMALIZER_ERROR_MESSAGE,
  REQUEST_FAILED,
  HOST_ASK,
  HOST_ASK_END,
  HOST_COMPLETE,
  HOST_DENIED,
  type CarryOption,
  publicAsk,
  readHostReport,
  type GrantModeOptions,
  type ToolViewOptions,
  withGrantModes,
  withToolViews,
  type UnreadNative,
  type UnreadOptions,
  type KnownMembers,
  memberFilter,
  readLimit,
  unreadBlock,
  unreadNotice,
  type CarryOptions,
  checkCarryOptions,
  publicErrorCode,
  publicErrorText,
  withAtomicPush,
  type ToolOutcome,
  type TurnDoneFields,
  AGJSON_VERSION,
  checkTargetRevision,
} from "@silverprotocol/core";
import { parseVendorJson } from "./vendor-json.js";
import { hidesArguments, warningsOn, warningText, withWarning } from "./warnings.js";
import { BUILTIN_NAMES, toolOfRequest } from "./input-tools.js";
import { ACTIONS, actionOf, askIdFor, givenTo } from "./ask-id.js";
import { ReplacedTexts, withoutCopies } from "./failure-copies.js";
import { cleanData, cleanPart, cleanTexts, dataOf, failureTexts } from "./failures.js";
import { withCleanLink } from "./links.js";
import { readable } from "./readable.js";
import { forClient } from "./server-words.js";
import { RecentMap, RecentSet, rememberNative } from "./remember.js";
import { endsInRefusal, looksLast, RunAssembler } from "./run-turn.js";
import { carriedToolConfig, reduceToolConfig } from "./tool-config.js";
import { isLeftOut } from "./unread.js";

// ─────────────────────────────────────────────────────────────────────────────
// OpenAIStreamEvent — the HAND-DEFINED fixture contract (verified shapes above).
// A minimal faithful projection of the @openai/agents `RunStreamEvent` union +
// the underlying OpenAI Responses streaming events the runtime would emit.
// ─────────────────────────────────────────────────────────────────────────────

/** Assistant message content part (protocol `OutputText`).
 * @beta
 */
export interface OpenAIOutputText {
  type: "output_text";
  text: string;
  /** url_citation and file_citation annotations on the text part (a fixture
   *  shape; the run-item wire carries them under `providerData`). */
  annotations?: OpenAIAnnotation[];
  /** Every part field but `type` and `text`, as agents-openai's converter
   *  nests them (`annotations`, `logprobs`; openaiResponsesConverter.mjs
   *  `convertToMessageContentItem`). */
  providerData?: { [k: string]: JsonValue };
}

/** url_citation annotation on an output_text part (openai-node `ResponseCitationAnnotation`).
 * @beta
 */
export interface OpenAIUrlCitationAnnotation {
  type: "url_citation";
  url: string;
  title?: string;
  start_index?: number;
  end_index?: number;
}

/** file_citation annotation on an output_text part.
 * @beta
 */
export interface OpenAIFileCitationAnnotation {
  type: "file_citation";
  file_id?: string;
  filename?: string;
  index?: number;
}

/** The subset of annotations that the normalizer handles.
 * @beta
 */
export type OpenAIAnnotation = OpenAIUrlCitationAnnotation | OpenAIFileCitationAnnotation;

/** `Refusal` content part — the model refused to answer (openai-node `ResponseOutputRefusal`).
 * @beta
 */
export interface OpenAIRefusal {
  type: "refusal";
  refusal: string;
}

/** Union of assistant message content parts the normalizer handles.
 * @beta
 */
export type OpenAIContentPart = OpenAIOutputText | OpenAIRefusal;

/** protocol `AssistantMessageItem` (the `rawItem` of a message_output_item).
 * @beta
 */
export interface OpenAIAssistantMessageItem {
  type?: "message";
  role: "assistant";
  /** NEW at agents-core 0.14.0 (programmatic tool calling): a program-driven
   *  turn can emit MULTIPLE assistant messages — running `commentary` vs the
   *  `final_answer`. This facet folds a response into ONE message, so the
   *  carry is PER-PART, on each matching `text.end`'s providerMetadata (a
   *  message-level `message.metadata` merge would clobber across items with
   *  DIFFERENT phases), plus the id-less `ext.openai.late-message` payload. */
  phase?: "commentary" | "final_answer";
  status: "in_progress" | "completed" | "incomplete";
  content: OpenAIContentPart[];
  id?: string;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ToolCaller` (agents-core 0.14.0, openai ≥6.46 programmatic tool
 *  calling) — the execution context that issued a tool call: `direct` = the
 *  model itself; `program` = a running `program` item issued it, `callerId`
 *  linking back to that program's own `callId` (the correlation is
 *  REAL-wire, never fabricated here — both fields carried verbatim). An
 *  optional `caller` rides the function/hosted/shell/apply-patch call+result
 *  items (verified against 0.14.0's `dist/types/protocol.d.ts` — NOT the
 *  computer_call/computer_call_result or tool_search items). Carried on
 *  `tool.start`/`tool.done` `providerMetadata` (wire names verbatim, the
 *  claude facet's wrapper-carry precedent); absent caller ⇒ no metadata key.
 * @beta
 */
export type OpenAIToolCaller = { type: "direct" } | { type: "program"; callerId: string };

/** protocol `FunctionCallItem` (the `rawItem` of a tool_call_item). `callId` is
 *  the model's call_id; `id` is the Responses `fc_…` item id (DISTINCT).
 * @beta
 */
export interface OpenAIFunctionCallItem {
  type: "function_call";
  callId: string;
  name: string;
  arguments: string; // a JSON STRING — MUST be JSON.parse'd for tool.args.assembled
  status?: "in_progress" | "completed" | "incomplete";
  id?: string; // fc_… Responses item id
  caller?: OpenAIToolCaller;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ToolOutputText` — the BARE-OBJECT arm of `FunctionCallResultItem.
 *  output` (`output: {type:"text", text}`, not wrapped in an array).
 * @beta
 */
export interface OpenAIToolOutputText {
  type: "text";
  text: string;
}

/**
 * protocol array-form element of `FunctionCallResultItem.output`
 * (`output: [...]`) — playbook 2026-07-03 SDK-bump adaptation, Finding #2
 * (critical). `@openai/agents-core` 0.12.0's real zod schema
 * (`protocol.d.ts`'s `FunctionCallResultItem`) discriminates the ARRAY arm's
 * elements with `input_text`/`input_image`/`input_file` literals — DIFFERENT
 * from the bare-object arm's `text`/`image`/`file` literals ({@link
 * OpenAIToolOutputText}). The prior 0.12.0 adaptation missed this: it typed
 * the array arm as `OpenAIToolOutputText[]` (i.e. assumed array elements ALSO
 * use `type:"text"`), so `toolOutputToAgBlocks`'s `part.type === "text"`
 * check never matched a real array-shaped tool result — VERIFIED LIVE
 * (playbook 2026-07-03, echo-gpt55 capture): every MCP tool call's result
 * silently produced `tool.done.content: []`, discarding the tool's entire
 * output text. `@openai/agents-core` 0.12.0 uses this array+`input_text`
 * shape for MCP-routed tool-call results (the common case for this SDK's own
 * MCP client) — this was never exercised by a live capture before now (the
 * committed openai seed cassettes predate 0.12.0). Only the text arm
 * is declared here; `toolOutputToAgBlocks` also maps the image and file parts
 * of both forms, read from the wire.
 * @beta
 */
export interface OpenAIToolOutputInputText {
  type: "input_text";
  text: string;
}

/** protocol `FunctionCallResultItem` (the `rawItem` of a tool_call_output_item).
 *  `output` is a string, a bare content object ({@link OpenAIToolOutputText}),
 *  or a content-part ARRAY ({@link OpenAIToolOutputInputText}[]) — the wrapper's
 *  own `output` field carries the stringified primary output.
 * @beta
 */
export interface OpenAIFunctionCallResultItem {
  type: "function_call_result";
  name: string;
  callId: string;
  status: "in_progress" | "completed" | "incomplete";
  output: string | OpenAIToolOutputText | OpenAIToolOutputInputText[];
  caller?: OpenAIToolCaller;
  providerData?: { [k: string]: JsonValue };
}

// ── OpenAI native BUILT-IN tool call shapes (the 2026-07-03 SDK-bump
// adaptation, @openai/agents-core 0.2.1 → 0.12.0). Shell /
// Apply-Patch / Hosted-tool calls carry NO dedicated RunItemStreamEventName —
// they reuse the pre-existing `tool_called`/`tool_output` names with NEW
// `rawItem` shapes (verified against @openai/agents-core 0.12.0's
// `types/protocol.ts`: `ShellCallItem` / `ShellCallResultItem` /
// `ApplyPatchCallItem` / `ApplyPatchCallResultItem` / `HostedToolCallItem`).

/** protocol `ShellAction` — the shell tool's per-call command spec.
 * @beta
 */
export interface OpenAIShellAction {
  commands: string[];
  timeoutMs?: number;
  maxOutputLength?: number;
}

/** protocol `ShellCallItem` (a `tool_called` rawItem for OpenAI's native shell
 *  built-in tool). Carries NO `name` field — the wire identifies the tool
 *  purely by `type`; the facet synthesizes `name:"builtin:shell"` (§8 quirk).
 *  Unlike `function_call`, there is no per-fragment argument-delta stream for
 *  this shape on this seam — the whole `action` arrives complete on this ONE
 *  wrapper, so this run-item (not the raw stream) is the sole tool-start
 *  source for it.
 * @beta
 */
export interface OpenAIShellCallItem {
  type: "shell_call";
  callId: string;
  status?: "in_progress" | "completed" | "incomplete";
  action: OpenAIShellAction;
  id?: string;
  caller?: OpenAIToolCaller;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ShellCallOutcome` (per-command exit signal).
 * @beta
 */
export interface OpenAIShellCallOutcome {
  type: "timeout" | "exit";
  exitCode?: number | null;
}

/** protocol `ShellCallOutputContent` (one command's stdout/stderr/outcome).
 * @beta
 */
export interface OpenAIShellCallOutputContent {
  stdout: string;
  stderr: string;
  outcome: OpenAIShellCallOutcome;
}

/** protocol `ShellCallResultItem` (the `rawItem` of a `tool_output` run-item for
 *  a completed shell call). `output` is an ARRAY of per-command results — a
 *  DIFFERENT shape from `OpenAIFunctionCallResultItem.output` (a bare string /
 *  content-part union); the two must NOT be handled by the same generic path
 *  (that was the orphan-hazard: shape-compatible-enough field NAMES let a
 *  `tool.done` fire with silently-empty content).
 * @beta
 */
export interface OpenAIShellCallResultItem {
  type: "shell_call_output";
  callId: string;
  /** NEW at agents-core 0.14.0 (previously absent on this result arm).
   *  `incomplete` joins the outcome mapping ('error', same rule as
   *  `function_call_result` — never success) EVEN when every per-command
   *  exit was clean; the raw value is carried verbatim on tool.done
   *  providerMetadata (the per-command outcomes alone cannot recover it). */
  status?: "in_progress" | "completed" | "incomplete";
  maxOutputLength?: number;
  output: OpenAIShellCallOutputContent[];
  id?: string;
  caller?: OpenAIToolCaller;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ApplyPatchOperation` (one file edit — create/update/delete).
 * @beta
 */
export interface OpenAIApplyPatchOperation {
  type: "create_file" | "update_file" | "delete_file";
  path: string;
  diff?: string;
  moveTo?: string;
}

/** protocol `ApplyPatchCallItem` (a `tool_called` rawItem for OpenAI's native
 *  apply-patch built-in tool). Carries NO `name` field; the facet synthesizes
 *  `name:"builtin:apply_patch"` (§8 quirk). Same single-wrapper-is-authoritative
 *  rationale as {@link OpenAIShellCallItem}.
 * @beta
 */
export interface OpenAIApplyPatchCallItem {
  type: "apply_patch_call";
  callId: string;
  status: "in_progress" | "completed";
  operation: OpenAIApplyPatchOperation;
  id?: string;
  caller?: OpenAIToolCaller;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ApplyPatchCallResultItem` (the `rawItem` of a `tool_output`
 *  run-item for a completed apply-patch call).
 * @beta
 */
export interface OpenAIApplyPatchCallResultItem {
  type: "apply_patch_call_output";
  callId: string;
  status: "completed" | "failed";
  output?: string;
  id?: string;
  caller?: OpenAIToolCaller;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `HostedToolCallItem` (a `tool_called` rawItem for a
 *  provider-HOSTED built-in tool — web_search / code_interpreter /
 *  file_search / image_generation / mcp / … — normalized into this ONE
 *  umbrella shape only at the run-item layer: the raw `response.output_item.
 *  added` event NEVER carries `item.type === "hosted_tool_call"` literally —
 *  each underlying OpenAI hosted tool has its OWN distinct raw wire type, so
 *  this discriminant only exists here). UNLIKE `function_call`/`shell_call`/
 *  `apply_patch_call`, this item carries its OWN `output` when it streams:
 *  OpenAI's hosted tools execute server-side within the same model turn, so
 *  by the time this wrapper delivers it, the call is already resolved —
 *  there is no separate `tool_output` run-item for this shape (verified
 *  against @openai/agents-core 0.12.0's `runner/modelOutputs.mjs`: a
 *  `hosted_tool_call` output item is pushed as a single `RunToolCallItem`,
 *  never paired with a `RunToolCallOutputItem`). The facet emits
 *  `tool.start` + `tool.done` TOGETHER from this one event.
 * @beta
 */
export interface OpenAIHostedToolCallItem {
  type: "hosted_tool_call";
  id?: string;
  name: string;
  arguments?: string;
  status?: string;
  output?: string;
  caller?: OpenAIToolCaller;
  providerData?: { [k: string]: JsonValue };
}

// ── OpenAI programmatic-tool-calling shapes (agents-core 0.14.0 carry,
// 2026-07-29 — supersedes the header's 0.13.2-era KNOWN-DEFERRED bullet.
// Verified against 0.14.0's `dist/types/protocol.d.ts` (`ProgramCallItem` /
// `ProgramCallResultItem` join the `ToolCallItem` / `RunToolCallOutputItem.
// rawItem` unions) and `dist/runner/modelOutputs.mjs` (`output.type ===
// 'program'` -> `RunToolCallItem`, `'program_output'` -> `RunToolCallOutputItem`
// — a PAIRED call+output on the SAME reused `tool_called`/`tool_output` event
// names, mirroring shell_call/apply_patch_call, not hosted_tool_call's
// single-shot collapse).

/** protocol `ProgramCallItem` (a `tool_called` rawItem — the model authored a
 *  PROGRAM that calls tools programmatically; openai ≥6.46). Carries NO `name`
 *  field — the facet synthesizes `name:"builtin:program"` (§8 quirk, the
 *  rawItem-derived convention shared by shell_call/apply_patch_call/
 *  computer_call — deliberately NOT the wrapper's `RunToolCallItem.toolName`
 *  synthetic `'programmatic_tool_calling'`, a wrapper-layer convenience this
 *  facet never consumes). `code` (the model-authored program source) +
 *  `fingerprint` are the call's whole wire payload — carried verbatim as
 *  `tool.args.assembled` input (the shell/apply-patch whole-payload
 *  precedent). Same single-wrapper-is-authoritative rationale as
 *  {@link OpenAIShellCallItem}: no per-fragment argument-delta stream exists
 *  for this shape on this seam, and the raw `output_item.added` carrier
 *  no-ops on the (function_call-only) raw path.
 * @beta
 */
export interface OpenAIProgramCallItem {
  type: "program";
  callId: string;
  code: string;
  fingerprint: string;
  id?: string;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ProgramCallResultItem` (the `rawItem` of a `tool_output` run-item
 *  for a completed program call, correlated by `callId`). `output` is a bare
 *  string (mirrors apply_patch_call_output); `status` is a CLOSED
 *  `'completed'|'incomplete'` enum — `incomplete` maps to `outcome:"error"`
 *  (the same rule as `function_call_result`'s incomplete arm: a truncated
 *  program run must never fold as success). Carries NO `caller` field
 *  (the program is the caller, not the callee).
 * @beta
 */
export interface OpenAIProgramCallResultItem {
  type: "program_output";
  callId: string;
  output: string;
  status: "completed" | "incomplete";
  id?: string;
  providerData?: { [k: string]: JsonValue };
}

// ── OpenAI native Computer-Use built-in tool shapes (fixture-drift ratchet
// finding, 2026-07-03 — Task 6's `sdk-surface.json` inventory surfaced that
// `computer_call`/`computer_call_result` ride the SAME `tool_called`/
// `tool_output` event names the 2026-07-03 adaptation already fixed for shell/apply-patch,
// but were left uncovered by that fix. Verified against
// @openai/agents-core 0.12.0's `dist/types/protocol.d.ts`: `ComputerUseCallItem`
// / `ComputerCallResultItem`.)

/** protocol `ComputerUseCallItem` (a `tool_called` rawItem for OpenAI's native
 *  Computer-Use built-in tool). Carries NO `name` field — the facet synthesizes
 *  `name:"builtin:computer"` (§8 quirk, mirrors shell_call/apply_patch_call).
 *  The wire carries BOTH `action` (a single computer action — click/scroll/type/screenshot/…)
 *  and `actions` (a batch array of actions); the SDK's own runtime reads `actions` FIRST
 *  (if populated), falling back to `action`. Both are OPTIONAL on the wire and carried
 *  through verbatim as the tool's args payload; nested fields are not interpreted here
 *  (fixture discipline: type only what is consumed — the facet never branches on a
 *  specific action kind). Same single-wrapper-is-authoritative rationale as
 *  {@link OpenAIShellCallItem}: no per-fragment argument-delta stream exists for this
 *  shape on this seam. The normalizer MUST mirror the SDK's precedence: `actions ?? action ?? {}`.
 * @beta
 */
export interface OpenAIComputerCallItem {
  type: "computer_call";
  callId: string;
  status: "in_progress" | "completed" | "incomplete";
  action?: JsonValue;
  actions?: JsonValue;
  id?: string;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ComputerCallResultItem` (the `rawItem` of a `tool_output` run-item
 *  for a Computer-Use call). `output` is ALWAYS the `computer_screenshot`
 *  shape, whose `data` is a `data:image/png;base64,…` URL (the SDK mirrors the
 *  Responses API `image_url` slot). When the SDK refuses the action (a declined
 *  approval, or an `onSafetyCheck` that returns false), `data` is its constant
 *  1×1 placeholder and `output.providerData` carries
 *  `{approvalStatus: "rejected", message}`.
 * @beta
 */
export interface OpenAIComputerCallResultItem {
  type: "computer_call_result";
  callId: string;
  output: { type: "computer_screenshot"; data: string; providerData?: { [k: string]: JsonValue } };
  id?: string;
  providerData?: { [k: string]: JsonValue };
}

// ── OpenAI native Tool-Search built-in shapes (fixture-drift ratchet
// disposition, 2026-07-03 — the last weak `carried` entries. Verified against
// @openai/agents-core 0.12.0's `dist/types/protocol.d.ts`: `ToolSearchCallItem`
// / `ToolSearchOutputItem`; `dist/events.d.ts`: `tool_search_called`/
// `tool_search_output_created` are DEDICATED `RunItemStreamEventName` literals
// — UNLIKE shell/apply-patch/computer/hosted-tool (§8 item 20), which all
// REUSE the pre-existing `tool_called`/`tool_output` names. `dist/runner/
// modelOutputs.mjs` confirms the PAIRED shape (mirrors shell_call/
// apply_patch_call/computer_call, not hosted_tool_call's single-shot
// collapse): `processModelResponse`/`processModelResponseAsync` push a
// `RunToolSearchCallItem` then, when the output is already resolved this SAME
// step — server-hosted execution returns both together in one
// `modelResponse.output`; client execution resolves synchronously via the
// SDK's own built-in `{paths}` loader or an AWAITED custom `toolSearchTool.
// execute()` — a `RunToolSearchOutputItem` right after; `dist/runner/
// streaming.mjs`'s `getRunItemStreamEventName` maps each RunItem class to its
// OWN event name, so these stream as TWO SEPARATE `RunItemStreamEvent`s (a
// `tool_search_called` followed by a `tool_search_output_created`), not one
// collapsed event.

/** protocol `ToolSearchCallItem` (a `tool_search_called` rawItem — the model
 *  searching a large tool catalog before invoking a specific tool; hosted
 *  server-side (`execution:"server"`) or client-executed (`execution:
 *  "client"`, either `Runner`'s built-in `{paths:string[]}` loader or a
 *  custom `toolSearchTool({execution:"client", execute})`)). Carries NO
 *  `name` field — the facet synthesizes `name:"builtin:tool_search"` (§8
 *  quirk, mirrors shell_call/apply_patch_call/computer_call). UNLIKE those
 *  three (and unlike every other builtin's REQUIRED `callId: z.ZodString`),
 *  `call_id`/`callId` are BOTH optional AND nullable on this wire — the
 *  SDK's own runtime (`dist/tooling.mjs`'s `getToolSearchProviderCallId`/
 *  `getToolSearchMatchKey`) falls back through `providerData.call_id` →
 *  `providerData.callId` → the item's own `id` → (only when NEITHER side of
 *  a pairing has ANY identifiable id) blind FIFO positional matching against
 *  pending calls. `resolveToolSearchCallId` (below, near `driveToolSearchCalled`)
 *  mirrors the id-fallback chain — NOT the FIFO fallback: fabricating a
 *  positional-match correlation with no supporting id would risk silently
 *  pairing two UNRELATED calls, so that case instead degrades to
 *  `ext.openai.unparsed` (Tenet 6 — never fabricate a correlation id).
 *  `arguments` is `z.ZodUnknown` (NOT a JSON STRING like `FunctionCallItem.
 *  arguments`) — provider-defined (`{paths, query}` for the built-in hosted
 *  loader; a custom shape for a registered `toolSearchTool`) — carried
 *  through verbatim like `computer_call`'s `action`/`actions`, never
 *  JSON.parsed.
 * @beta
 */
export interface OpenAIToolSearchCallItem {
  type: "tool_search_call";
  id?: string;
  call_id?: string | null;
  callId?: string | null;
  execution?: "client" | "server";
  arguments?: JsonValue;
  status?: string;
  providerData?: { [k: string]: JsonValue };
}

/** protocol `ToolSearchOutputItem` (the `tool_search_output_created` rawItem
 *  for a resolved tool-search call). `tools` is, per the SDK's own zod-schema
 *  doc comment, "tool references or concrete tool definitions" — an array of
 *  provider-defined records (`{type:"tool_reference", functionName,
 *  namespace}` / a serialized function-tool definition / `{type:"namespace",
 *  name, description, tools:[...]}` / hosted-MCP provider data) — a
 *  structured retrieval LISTING, never natural-language text. Carried
 *  as a single AgBlock `data` block, a hosted MCP entry by its listing
 *  members (`MCP_ENTRY_MEMBERS`), the other entries with the omissions
 *  `carriedToolConfig` names (the spec's escape hatch for
 *  structured non-text tool content — mirrors `computer_call_result`'s
 *  `file`-block treatment of its OWN non-text payload) rather than inventing
 *  a text rendering with no wire precedent; the block keeps
 *  the listing's structure
 *  (unlike `shell_call_output`'s lossy stdout/stderr join), so no separate
 *  `structuredContent` duplicate is warranted. `status` is an UNCONSTRAINED
 *  string (unlike shell/apply-patch's closed `'in_progress'|'completed'|
 *  'incomplete'` enum) — no documented error discriminant exists on this
 *  wire arm, so — mirroring `computer_call_result`'s identical precedent —
 *  every occurrence maps to `outcome:"ok"`.
 * @beta
 */
export interface OpenAIToolSearchOutputItem {
  type: "tool_search_output";
  id?: string;
  /**
   * agents-core 0.18.0 (`ToolSearchOutputItem.toolSearchAgentName`,
   * `dist/types/protocol.mjs`:426-432 / `dist/types/protocol.d.ts`:531-534 —
   * the ONLY protocol-schema addition across the whole 0.17.0→0.18.0 span, and
   * present on the OUTPUT item only, never on `ToolSearchCallItem`). Upstream
   * doc: "SDK-only discovery attribution, excluded from provider requests.
   * Names must identify the same logical Agent across reused history. Missing
   * or ambiguous ownership requires a new search; this field does not grant
   * tool execution permissions." An SDK-side field, so its name is already
   * camelCase on the wire we consume (like `executionStatus`/`callerId`) —
   * carried VERBATIM on `tool.done` providerMetadata, never re-cased. Not
   * reachable from any corpus scenario (no scenario configures tool_search), so
   * it is fixture-tested only.
   */
  toolSearchAgentName?: string;
  /**
   * agents-core 0.20.0 (`ToolSearchOutputItem.toolSearchMcpToolNames`): the
   * hosted MCP tool names a server-executed search's namespace results
   * established, recorded by the SDK so a later deferred MCP call can be
   * matched to its discovery. Upstream doc: "SDK-only hosted MCP namespace
   * identities established when this output was received. Excluded from
   * provider requests. … This records discovery, not permission to execute a
   * tool." Carried verbatim on `tool.done` providerMetadata, like
   * `toolSearchAgentName`.
   */
  toolSearchMcpToolNames?: string[];
  call_id?: string | null;
  callId?: string | null;
  execution?: "client" | "server";
  status?: string;
  tools: { [k: string]: JsonValue }[];
  providerData?: { [k: string]: JsonValue };
}

/** protocol `InputText` (the visible reasoning content part).
 * @beta
 */
export interface OpenAIReasoningTextPart {
  type: "input_text";
  text: string;
}

/** protocol `ReasoningItem` (the `rawItem` of a reasoning_item). The `rs_…` id +
 *  the `encrypted_content` (under `providerData`, the Responses stateless-replay
 *  payload) are replay-load-bearing (spec §8.2/§10.4).
 * @beta
 */
export interface OpenAIReasoningItem {
  type: "reasoning";
  id?: string; // rs_… Responses reasoning item id
  content: OpenAIReasoningTextPart[];
  providerData?: { encrypted_content?: string; [k: string]: JsonValue | undefined };
}

// ── run_item_stream_event arms (one per consumed RunItemStreamEventName) ──────
interface OpenAIMessageOutputEvent {
  type: "run_item_stream_event";
  name: "message_output_created";
  item: { type: "message_output_item"; rawItem: OpenAIAssistantMessageItem };
}
interface OpenAIToolCalledEvent {
  type: "run_item_stream_event";
  name: "tool_called";
  // Widened (the 2026-07-03 SDK-bump adaptation + the
  // fixture-drift ratchet's computer_call finding + the 0.14.0 programmatic-
  // tool-calling carry): Shell / Apply-Patch / Computer-Use / Hosted-tool /
  // Program built-ins reuse this SAME event name with a DIFFERENT `rawItem`
  // discriminant — see the interfaces above.
  item: {
    type: "tool_call_item";
    rawItem:
      | OpenAIFunctionCallItem
      | OpenAIShellCallItem
      | OpenAIApplyPatchCallItem
      | OpenAIComputerCallItem
      | OpenAIHostedToolCallItem
      | OpenAIProgramCallItem;
  };
}
interface OpenAIToolOutputEvent {
  type: "run_item_stream_event";
  name: "tool_output";
  // `item.rawItem` carries the protocol FunctionCallResultItem (callId, output, status)
  // — OR, widened (the 2026-07-03 adaptation + the fixture-drift ratchet's computer_call_result
  // finding), a Shell/Apply-Patch/Computer-Use result (DIFFERENT `output`
  // shape per discriminant; `hosted_tool_call` never reaches this event, see its
  // own doc).
  //
  // structuredContent (a reference client's cache marker, spec §2.1/§4) has TWO
  // peer-supported homes on this wrapper (playbook 2026-07-03 follow-up,
  // `extractStructuredContent`'s doc has the full wire-truth citations):
  //  - `item.customData` — populated ONLY when the caller's `MCPServer`
  //    config sets `customDataExtractor` (agents-core 0.12.0+); this is the
  //    ONLY channel `@openai/agents`'s NATIVE MCP client ever carries real
  //    structuredContent through, verified against agents-core 0.12.0's
  //    `mcpToFunctionTool`.
  //  - `item.output` (the wrapper-level field) — a defensive/legacy home:
  //    an object keyed by `.structuredContent`, for callers that front their
  //    OWN local (non-MCP-native) function tools returning a full
  //    `CallToolResult`-shaped object verbatim. NEVER produced by
  //    `@openai/agents`'s native MCP client in any peer-declared version
  //    (0.2.0–0.12.x) — kept as defense-in-depth, not a verified wire shape.
  //    Under 0.12.0's native MCP client this field is instead a
  //    JSON-stringified STRING (e.g. `'{"type":"text","text":"…"}'`) with no
  //    structuredContent inside it — parsed SAFELY as a fallback.
  // Cast-free extraction uses `isJsonObject` + `JsonValue.parse` throughout.
  item: {
    type: "tool_call_output_item";
    rawItem:
      | OpenAIFunctionCallResultItem
      | OpenAIShellCallResultItem
      | OpenAIApplyPatchCallResultItem
      | OpenAIComputerCallResultItem
      | OpenAIProgramCallResultItem;
    output?: JsonValue;
    customData?: JsonValue;
    /**
     * agents-core 0.14.3+ (`RunToolCallOutputItem.executionStatus`, a single
     * literal): present ONLY when the runner actually ran the tool
     * (`toolExecution.mjs` sets it after a function tool returns, and on an
     * executed shell, apply_patch or computer result). Absent when the result
     * item was synthesized instead — an input-guardrail rejection, a sibling
     * cancellation, an approval refusal — so a consumer can tell a tool's own
     * result from a runner-substituted one. From 0.22.0 it is also set on a
     * transfer's result when the handoff failed and its `errorFunction` built
     * the result (`runner/toolExecution.mjs:1834`). Wrapper-level (not a protocol item
     * field), so the fixture-drift inventory cannot see it; census-caught on
     * the first live capture after 0.14.2 (echo-gpt56 @ 0.17.0). Carried
     * verbatim on `tool.done` providerMetadata, for function and built-in
     * results alike.
     */
    executionStatus?: "executed";
  };
}

/** `tool_search_called` — a DEDICATED run-item event name (verified against
 *  @openai/agents-core 0.12.0's `dist/events.d.ts`: `RunItemStreamEventName`
 *  gained `'tool_search_called'`/`'tool_search_output_created'` as their OWN
 *  literals — UNLIKE shell/apply-patch/computer/hosted-tool, which all reuse
 *  the pre-existing `tool_called`/`tool_output` names (§8 item 20). The
 *  run-item's own `.type` discriminant is `"tool_search_call_item"` (verified
 *  against `dist/items.d.ts`'s `RunToolSearchCallItem`). See
 *  `OpenAIToolSearchCallItem`'s doc for the full wire-truth citations. */
interface OpenAIToolSearchCalledEvent {
  type: "run_item_stream_event";
  name: "tool_search_called";
  item: { type: "tool_search_call_item"; rawItem: OpenAIToolSearchCallItem };
}

/** `tool_search_output_created` — the paired completion event (see
 *  `OpenAIToolSearchOutputItem`'s doc for the wire-truth citations on why
 *  this is PAIRED, not collapsed like `hosted_tool_call`). The run-item's own
 *  `.type` discriminant is `"tool_search_output_item"` (`dist/items.d.ts`'s
 *  `RunToolSearchOutputItem`). */
interface OpenAIToolSearchOutputCreatedEvent {
  type: "run_item_stream_event";
  name: "tool_search_output_created";
  item: { type: "tool_search_output_item"; rawItem: OpenAIToolSearchOutputItem };
}

interface OpenAIReasoningEvent {
  type: "run_item_stream_event";
  name: "reasoning_item_created";
  item: { type: "reasoning_item"; rawItem: OpenAIReasoningItem };
}

/** Minimal projection of `protocol.CompactionItem` (0.14.3, `dist/items.d.ts`
 *  `RunCompactionItem.rawItem`) — "a compaction marker returned by a model".
 *  `encrypted_content` is the replay-load-bearing opaque blob (the openai
 *  analog of the claude facet's compaction `encrypted_content`). */
interface OpenAICompactionItem {
  type: "compaction";
  encrypted_content: string;
  id?: string;
  created_by?: string;
}

interface OpenAICompactionItemCreatedEvent {
  type: "run_item_stream_event";
  name: "compaction_item_created";
  item: { type: "compaction_item"; rawItem: OpenAICompactionItem };
}

/** Minimal projection of `@openai/agents`' `Agent` class — only `.name` is
 *  consumed anywhere on this seam (fixture discipline: type ONLY what you
 *  consume). Rides on `handoff_requested`'s wrapper (`agent`, the SOURCE
 *  agent) and `handoff_occurred`'s wrapper (`sourceAgent`/`targetAgent`) —
 *  audit M48 review, Finding 1.
 * @beta
 */
export interface OpenAIAgentRef {
  name: string;
}

/** A handoff call item (`RunHandoffCallItem.rawItem`) — verified against
 *  @openai/agents-core 0.2.1's `protocol.FunctionCallItem`: `name`,
 *  `arguments`, `callId`, `status?`, `id?`, `providerData?`. It carries NO
 *  `targetAgent` field — that was an invented field on a false premise
 *  (audit M48 review, Finding 1): the transfer target is not resolvable at
 *  this point on the real wire (see {@link OpenAIHandoffRequestedEvent}). */
interface OpenAIHandoffCallItem {
  type: "function_call";
  name: string;
  callId: string;
  arguments: string;
  id?: string;
  providerData?: { [k: string]: JsonValue };
}

/** `handoff_requested` — the run-item wrapper (`RunHandoffCallItem`) carries
 *  `agent` (real d.ts naming): the SOURCE agent whose LLM call produced this
 *  handoff call — NOT the transfer target. The target agent is resolved only
 *  once the handoff actually executes (verified against
 *  @openai/agents-core 0.2.1's `runImplementation.mjs`: `executeHandoffCalls`
 *  calls `handoff.onInvokeHandoff` — which resolves the new agent — AFTER
 *  the `RunHandoffCallItem` carrying this event is already constructed), and
 *  only appears on {@link OpenAIHandoffOccurredEvent}'s `targetAgent` below
 *  (audit M48 review, Finding 1). */
interface OpenAIHandoffRequestedEvent {
  type: "run_item_stream_event";
  name: "handoff_requested";
  item: { type: "handoff_call_item"; rawItem: OpenAIHandoffCallItem; agent: OpenAIAgentRef };
}

/** `handoff_occurred` — the REAL completion signal the original
 *  `handoff_requested` mapping assumed did not exist (audit M48 review,
 *  Finding 1; verified against @openai/agents-core 0.2.1's `events.d.ts`:
 *  `RunItemStreamEventName` includes `'handoff_occurred'`). The wrapper is a
 *  `RunHandoffOutputItem`: `rawItem` (the transfer's tool-output message,
 *  protocol `FunctionCallResultItem`-shaped — reuses
 *  {@link OpenAIFunctionCallResultItem}), `sourceAgent`, `targetAgent` (both
 *  {@link OpenAIAgentRef}) — this is where BOTH agent identities are finally
 *  known. */
interface OpenAIHandoffOccurredItem {
  type: "handoff_output_item";
  rawItem: OpenAIFunctionCallResultItem;
  sourceAgent: OpenAIAgentRef;
  targetAgent: OpenAIAgentRef;
}

interface OpenAIHandoffOccurredEvent {
  type: "run_item_stream_event";
  name: "handoff_occurred";
  item: OpenAIHandoffOccurredItem;
}

/** A tool approval request item (RunToolApprovalItem) — the call that needs
 *  human approval rides in rawItem. A function, shell, apply-patch or computer
 *  call carries its `callId`. A hosted-MCP approval request is a
 *  `hosted_tool_call` with NO callId: `{name: <the MCP tool's name>, id: <the
 *  request id>, status, providerData}` (agents-core 0.18.0
 *  runner/modelOutputs.mjs:463-470), and its request id is agents-core's own
 *  identity for it. */
interface OpenAIToolApprovalItem {
  type: string;
  name?: string;
  callId?: string;
  arguments?: string;
  id?: string;
  providerData?: { [k: string]: JsonValue };
}

interface OpenAIToolApprovalRequestedEvent {
  type: "run_item_stream_event";
  name: "tool_approval_requested";
  item: { type: "tool_approval_item"; rawItem: OpenAIToolApprovalItem };
}

/** The union of every `run_item_stream_event` arm this fixture contract declares
 *  (one per consumed `RunItemStreamEventName`). Used to hold a WIDENED reference
 *  to a run-item event in the drive() switch's `default` arm (Task 3, audit M48):
 *  once every declared `name` literal has its own `case`, TS narrows the switched-
 *  on `event` to `never` inside `default` — legally so, since every name this type
 *  declares IS handled — but a real-wire `RunItemStreamEventName` this hand-typed
 *  union does NOT declare (e.g. `mcp_approval_requested`, `mcp_list_tools`) still
 *  reaches `default` at RUNTIME (the outer guard only checks `typeof name ===
 *  "string"`, file header). A binding declared at this wider (but still concrete,
 *  non-`any`/`unknown`) type reads `.name`/`.item` without the `never` narrowing
 *  the switched expression itself is subject to — not a cast, since the runtime
 *  value genuinely does have this type shape (any run-item event IS one of these
 *  seven interfaces at the TS boundary; `default` is where the STATIC type and the
 *  DYNAMIC reality provably diverge, mirroring the M46 "widen, don't cast" fix).
 *  `handoff_occurred` used to be cited here as an example of an undeclared name —
 *  it is now a declared arm (audit M48 review, Finding 1: the fixture originally
 *  claimed no completion signal existed for a handoff; it does). */
type OpenAIRunItemEvent =
  | OpenAIMessageOutputEvent
  | OpenAIToolCalledEvent
  | OpenAIToolOutputEvent
  | OpenAIToolSearchCalledEvent
  | OpenAIToolSearchOutputCreatedEvent
  | OpenAIReasoningEvent
  | OpenAIHandoffRequestedEvent
  | OpenAIHandoffOccurredEvent
  | OpenAIToolApprovalRequestedEvent
  | OpenAICompactionItemCreatedEvent;

// ── raw_model_stream_event arm ───────────────────────────────────────────────
// `RunRawModelStreamEvent.data` is the Agents SDK's own `ResponseStreamEvent`
// union (`@openai/agents` protocol `StreamEvent`): the literals below + the
// generic `model` carrier. The verbatim openai-node Responses events ride INSIDE
// the carrier's `event` field, using snake_case.

/** openai-node `ResponseCreatedEvent` — the turn-open boundary. The real
 *  `response.id` is present here at the START of the stream (spike-confirmed),
 *  so it is the authoritative turn-anchor source (A1 canonical model). Carried via
 *  the `model` carrier. */
interface OpenAIResponsesCreated {
  type: "response.created";
  /** `model` (the per-message model): openai-node `Response.model` — the model id the API
   *  resolved for THIS response (live echo-gpt6sol: `"gpt-6-sol"`), known before
   *  the message opens → `message.start.model`. Typed as the raw `JsonValue` it
   *  is on this seam; string-guarded at the read. */
  response: { id: string; model?: JsonValue };
}
/** openai-node `ResponseFunctionCallArgumentsDeltaEvent` — the per-fragment
 *  argument delta (snake_case `item_id`/`delta`). */
interface OpenAIResponsesFnArgsDelta {
  type: "response.function_call_arguments.delta";
  item_id: string; // the fc_… Responses item id (buffer key + tool-call itemId)
  delta: string;
}
/** openai-node `ResponseFunctionCallArgumentsDoneEvent` — the sealed full
 *  arguments JSON string (snake_case `arguments`/`item_id`). */
interface OpenAIResponsesFnArgsDone {
  type: "response.function_call_arguments.done";
  item_id: string; // the fc_… Responses item id
  arguments: string;
}
/** openai-node `ResponseTextDeltaEvent` — a streamed assistant-text fragment
 *  (snake_case `item_id`/`delta`). Carried via the `model` carrier. */
interface OpenAIResponsesTextDelta {
  type: "response.output_text.delta";
  /** Absent from a server that gives its messages no id. */
  item_id?: string | null;
  output_index?: number;
  content_index?: number;
  delta: string;
}
/** openai-node `ResponseTextDoneEvent` — the assistant-text stream for `item_id`
 *  is complete (`text` carries the full assembled string). Carried via the `model`
 *  carrier. Authoritative `text.end` source per the canonical event model (A1). */
interface OpenAIResponsesTextDone {
  type: "response.output_text.done";
  item_id: string;
  text?: string;
}
/** openai-node `ResponseReasoningSummaryTextDeltaEvent`: a piece of one part of a reasoning
 *  item's summary, as the model writes it. Carried via the `model` carrier. */
interface OpenAIResponsesSummaryDelta {
  type: "response.reasoning_summary_text.delta";
  item_id: string;
  summary_index?: number;
  delta: string;
}
/** openai-node `ResponseRefusalDeltaEvent` — a streamed fragment of a
 *  `refusal` content part's text (snake_case `item_id`/`delta`). Carried via the
 *  `model` carrier. */
interface OpenAIResponsesRefusalDelta {
  type: "response.refusal.delta";
  item_id?: string | null;
  delta: string;
}
/** openai-node `ResponseRefusalDoneEvent` — the `refusal` part of `item_id` is
 *  complete; `refusal` carries its whole text. Carried via the `model` carrier. */
interface OpenAIResponsesRefusalDone {
  type: "response.refusal.done";
  item_id?: string | null;
  refusal: string;
}
/** openai-node `ResponseUsage` — per-response token counts (snake_case).
 *  Extends to include provider-specific fields like OpenRouter's `cost` superset.
 *  `cache_write_tokens` is openai ≥6.46 wire (GPT-5.6-era explicit prompt
 *  caching; required member of `InputTokensDetails` there, absent ≤6.44). */
interface OpenAIResponseUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
  cost?: number;
}

/** openai-node `ResponseCompletedEvent`/incomplete — `response.incomplete_details`
 *  is snake_case. Carried via the `model` carrier.
 *
 *  `status` is the FULL openai-node `ResponseStatus` union and OPTIONAL, exactly
 *  as upstream declares it (openai 7.15.0 `resources/responses/responses.d.ts`:
 *  6186 `ResponseStatus = 'completed'|'failed'|'in_progress'|'cancelled'|
 *  'queued'|'incomplete'`; :997 `status?: ResponseStatus` on `Response`; :1652-
 *  1656 `ResponseCompletedEvent.response: Response` — a `response.completed`
 *  event carries a FULL `Response`, not a pre-filtered success). The previous
 *  `status: "completed" | "incomplete"` narrowing was wire-untrue, and it HID a
 *  wrong mapping: a `response.completed` whose response failed or was cancelled
 *  used to close the turn as a SUCCESS. See the `response.completed` arm. */
interface OpenAIResponsesCompleted {
  type: "response.completed" | "response.incomplete";
  response: {
    id: string;
    status?: "completed" | "failed" | "in_progress" | "cancelled" | "queued" | "incomplete";
    incomplete_details?: { reason?: string };
    usage?: OpenAIResponseUsage;
    /** openai-node `Response.output: ResponseOutputItem[]` — consumed ONLY for its
     *  `type:"reasoning"` members (reasoning from the terminal output; see `terminalReasoningItems`). Typed as
     *  the raw `JsonValue` it is on this seam and narrowed item-by-item there:
     *  the outer guard (`isOpenAIStreamEvent`) validates the envelope only. */
    output?: JsonValue;
  };
}

/** One `type:"reasoning"` member of a terminal event's `response.output`
 *  (openai-node `ResponseReasoningItem`: `id`, `summary: {type:"summary_text";
 *  text}[]`, `encrypted_content?: string | null`), narrowed from `JsonValue`.
 *  `summary[i]` keeps its wire index — it becomes `reasoning.delta.partIndex`
 *  (SPEC `reasoning.start` row: "OpenAI summary_index → partIndex"). */
interface TerminalReasoningItem {
  id: string;
  summary: ReadonlyArray<{ partIndex: number; text: string }>;
  /** The model's full reasoning (`content[]`, `reasoning_text` parts). */
  full: ReadonlyArray<{ partIndex: number; text: string }>;
  encryptedContent?: string;
}

/** One `refusal` content part of a terminal event's `response.output` message
 *  member, narrowed from `JsonValue`: its item's id and vendor phase marker
 *  (when present) and its text. */
interface TerminalRefusalPart {
  itemId?: string;
  phase?: string;
  text: string;
}

/**
 * The refusal parts of a terminal event's `response.output`, in wire order —
 * the source of a round's refusal text when no refusal event streamed
 * (see "Refusal text" in the normalizer). Deserialization boundary: a
 * non-array output, a non-message member and a part whose `refusal` is not a
 * string are skipped; an empty id is no id.
 */
function terminalRefusalParts(output: JsonValue | undefined): TerminalRefusalPart[] {
  const out: TerminalRefusalPart[] = [];
  if (!Array.isArray(output)) return out;
  for (const member of output) {
    if (!isJsonObject(member) || member.type !== "message") continue;
    const content = member.content;
    if (!Array.isArray(content)) continue;
    const itemId = typeof member.id === "string" && member.id.length > 0 ? member.id : undefined;
    const phase = vendorPhase(member.phase);
    for (const part of content) {
      if (!isJsonObject(part) || part.type !== "refusal" || typeof part.refusal !== "string") continue;
      out.push({
        ...(itemId !== undefined ? { itemId } : {}),
        ...(phase !== undefined ? { phase } : {}),
        text: part.refusal,
      });
    }
  }
  return out;
}

/**
 * Did the model refuse in this response? True when any `message` member of a
 * terminal event's `response.output` carries a `refusal` content part. On the
 * live wire the `message_output_created` run-item lands AFTER the terminal
 * event, so the terminal output is where the round's own refusal is known when
 * the round closes. Absent/non-array output, or no refusal part, ⇒ false.
 */
function terminalHasRefusal(output: JsonValue | undefined): boolean {
  if (!Array.isArray(output)) return false;
  for (const member of output) {
    if (!isJsonObject(member) || member.type !== "message") continue;
    const content = member.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (isJsonObject(part) && part.type === "refusal") return true;
    }
  }
  return false;
}

/**
 * The media type of an image_generation result (base64): the item's
 * `output_format` when it carries one (openai-node 7.22.0 declares it
 * optional and nullable on ImageGenerationCall), else read from the image's
 * own signature, else `application/octet-stream`.
 */
function imageResultMediaType(providerData: { [k: string]: JsonValue } | undefined, data: string): string {
  const format = providerData?.output_format;
  if (format === "png" || format === "jpeg" || format === "webp" || format === "gif") return `image/${format}`;
  const signed = signedMediaType(data);
  return signed !== undefined && signed.startsWith("image/") ? signed : "application/octet-stream";
}

/**
 * The raw Responses output item types that @openai/agents 0.18.0 turns into a
 * built-in call run-item keeping the item's id: agents-openai's converter
 * (openaiResponsesConverter.mjs `convertToOutputItem`) maps the hosted kinds
 * to a `hosted_tool_call` with `id: item.id`, and keeps shell, apply-patch,
 * computer, program and tool-search calls under their own type. agents-core
 * streams each as a `tool_called` / `tool_search_called` run-item AFTER the
 * response's `response.completed` (it streams a response's step items after
 * the raw loop, run.mjs:1935). `local_shell_call` converts to an unknown item
 * and never streams as a call, so it is not listed.
 */
const BUILTIN_OUTPUT_ITEM_TYPES: ReadonlySet<string> = new Set([
  "web_search_call",
  "file_search_call",
  "image_generation_call",
  "code_interpreter_call",
  "mcp_list_tools",
  "mcp_approval_request",
  "mcp_call",
  "computer_call",
  "shell_call",
  "apply_patch_call",
  "program",
  "tool_search_call",
]);

/** The output item types that reach the stream: the raw events map the first four, and the
 *  SDK streams a run-item for the others. (It has no run-item for the output of a patch, a
 *  computer or a function call that the API itself lists.) */
const MAPPED_OUTPUT_ITEM_TYPES: ReadonlySet<string> = new Set([
  "message",
  "reasoning",
  "function_call",
  "compaction",
  ...BUILTIN_OUTPUT_ITEM_TYPES,
  "shell_call_output",
  "program_output",
  "tool_search_output",
]);

/** A built-in call a terminal event's `response.output` lists: its item id
 *  and raw type. */
interface TerminalBuiltinItem {
  id: string;
  type: string;
}

/**
 * The built-in calls a terminal event's `response.output` lists, in wire
 * order (see {@link BUILTIN_OUTPUT_ITEM_TYPES}). Deserialization boundary: a
 * non-array output, a non-object member and a member with no non-empty string
 * id are skipped.
 */
function terminalBuiltinItems(output: JsonValue | undefined): TerminalBuiltinItem[] {
  const out: TerminalBuiltinItem[] = [];
  if (!Array.isArray(output)) return out;
  for (const member of output) {
    if (!isJsonObject(member)) continue;
    const type = member.type;
    const id = member.id;
    if (typeof type !== "string" || !BUILTIN_OUTPUT_ITEM_TYPES.has(type)) continue;
    if (typeof id !== "string" || id.length === 0) continue;
    out.push({ id, type });
  }
  return out;
}

/** The ids of the `message` items a terminal event's `response.output` lists,
 *  in wire order (a non-object member or a member with no non-empty string
 *  id is skipped). */
function terminalMessageIds(output: JsonValue | undefined): string[] {
  const out: string[] = [];
  if (!Array.isArray(output)) return out;
  for (const member of output) {
    if (!isJsonObject(member) || member.type !== "message") continue;
    const id = member.id;
    if (typeof id === "string" && id.length > 0) out.push(id);
  }
  return out;
}

/**
 * Reasoning from the terminal output: extract the reasoning items from a terminal event's `response.output`.
 * This — not `response.output_item.done` — is the replayable source: OpenAI
 * re-encrypts `encrypted_content` per stage (live, echo-gpt6sol natives [4] vs
 * [21]: two different blobs for one `rs_`), and only the terminal blob is the
 * one stateless replay sends back (§10 item 4). The run-item the SDK builds
 * afterwards carries the same terminal blob (natives [22]); its `content[]` is
 * this `summary[]` re-labelled `input_text` (agents-openai 0.18.0
 * `openaiResponsesConverter.mjs`:1481-1497).
 *
 * Deserialization boundary: a non-array `output`, a non-object member, a member
 * with no string `id`, and a non-string summary `text` are all skipped (an
 * id-less reasoning item stays with the run-item path, which already degrades
 * it losslessly). Absent/empty output ⇒ `[]` ⇒ nothing is emitted from it (byte-identical).
 */
function terminalReasoningItems(output: JsonValue | undefined): TerminalReasoningItem[] {
  if (!Array.isArray(output)) return [];
  const items: TerminalReasoningItem[] = [];
  for (const member of output) {
    if (!isJsonObject(member) || member.type !== "reasoning") continue;
    const id = member.id;
    if (typeof id !== "string" || id.length === 0) continue;
    const summary: { partIndex: number; text: string }[] = [];
    const rawSummary = member.summary;
    if (Array.isArray(rawSummary)) {
      rawSummary.forEach((part, partIndex) => {
        if (isJsonObject(part) && typeof part.text === "string") summary.push({ partIndex, text: part.text });
      });
    }
    const full: { partIndex: number; text: string }[] = [];
    const rawContent = member.content;
    if (Array.isArray(rawContent)) {
      rawContent.forEach((part, partIndex) => {
        if (isJsonObject(part) && part.type === "reasoning_text" && typeof part.text === "string") full.push({ partIndex, text: part.text });
      });
    }
    const enc = member.encrypted_content;
    items.push({
      id,
      summary,
      full,
      ...(typeof enc === "string" && enc.length > 0 ? { encryptedContent: enc } : {}),
    });
  }
  return items;
}

/** The `ResponseStatus` members that ASSERT the response did not succeed
 *  (openai 7.15.0 `responses.d.ts`:6186). `in_progress`/`queued` are
 *  non-terminal — a `response.completed` carrying one is contradictory wire that
 *  asserts no failure — and an unrecognized string is a server-added member of
 *  an open enum; both keep the pre-existing success path rather than have the
 *  facet invent an outcome (Tenet 6). Mirrors — and deliberately outgrows by one
 *  member — @openai/agents-openai 0.18.0's own
 *  `getUnsuccessfulResponseTerminalType` (`dist/openaiResponsesModel.mjs`:851-
 *  863: `status === 'failed' || status === 'incomplete'`): a `cancelled`
 *  response is equally not a successful assistant turn, and AgJSON has no other
 *  channel that would record it. */
const UNSUCCESSFUL_RESPONSE_STATUSES: ReadonlySet<string> = new Set(["failed", "cancelled", "incomplete"]);

/** Read for a `compaction` item, and for the type of one that is not mapped. */
interface OpenAIResponsesOutputItemDone {
  type: "response.output_item.done";
  item: JsonValue;
  output_index?: JsonValue;
}

/** openai-node `ResponseOutputItemAddedEvent` — fired when a new output item starts.
 *  When `item.type === "function_call"`, this is the AUTHORITATIVE tool-start source
 *  (canonical model, A1). Note: the raw Responses event uses snake_case `call_id`
 *  (DISTINCT from the run-item's camelCase `callId`). Carried via the `model` carrier. */
interface OpenAIResponsesOutputItemAdded {
  type: "response.output_item.added";
  output_index?: number;
  item: {
    id: string; // the fc_… Responses item id
    type: string; // "function_call" | "message" | "reasoning" | …
    call_id?: string; // snake_case — only present when type==="function_call"
    name?: string; // tool name — only present when type==="function_call"
    status?: string;
    arguments?: string;
    // The VERBATIM openai-node (≥6.46) form — snake_case `caller_id`, nullable
    // (`ResponseFunctionToolCall.caller`); normalized to the protocol layer's
    // camelCase `callerId` for the providerMetadata carry (mirrors
    // agents-openai 0.14.0's own `fromOpenAIToolCaller`). This raw path is the
    // AUTHORITATIVE tool.start source for function_call, so caller provenance
    // must ride HERE — the run-item wrapper occurrence stays ignored.
    caller?: { type: "direct" } | { type: "program"; caller_id: string } | null;
    // The phase read at the raw add: openai-node `ResponseOutputMessage.phase` (`'commentary' |
    // 'final_answer' | null`) — present on a `type:"message"` item AT ADD time
    // (6/8 live openai seeds). Raw `JsonValue`; string-guarded at the read.
    phase?: JsonValue;
  };
}

/** openai-node `ResponseFailedEvent` — the response itself failed (e.g. rate limit).
 *  Carried via the `model` carrier.
 *
 *  `error.misalignment` is openai-node ≥7.10.0 wire (`ResponseError.Misalignment`,
 *  paired with the new code `misalignment_policy_violation` — GPT-6 Astra's
 *  misalignment monitoring): a safety classification (`error_type`, an OPEN
 *  string — "clients must accept additional values"), a public explanation
 *  (`detailed_explanation`) and an optional continuation instruction
 *  (`steer.message`). Typed to the documented subset; the arm carries the WHOLE
 *  object verbatim (JsonValue-validated), so any further server-added key
 *  survives. Reachability: the documented auto-stop applies only to Responses
 *  requests using persisted reasoning, WebSockets, or compaction — none of
 *  which @openai/agents 0.17.0's default HTTP transport uses in the e2e probes
 *  — so the carry is synthetic-tested only (defensive). */
interface OpenAIResponsesFailed {
  type: "response.failed";
  response: {
    id: string;
    error?: {
      message?: string;
      code?: string;
      misalignment?: {
        detailed_explanation?: string;
        error_type?: string;
        steer?: { message: string };
      };
    };
  };
}

/** A top-level streaming error event (spec §4 bare `error`). Non-terminal on
 *  OUR side; TERMINAL upstream from @openai/agents-openai 0.17.1 — see the
 *  `case "error"` arm for what that changes about the surrounding stream. */
interface OpenAIResponsesError {
  type: "error";
  message: string;
  code?: string;
}

/** The faithful projection of the openai-node `ResponseStreamEvent` events the
 *  normalizer consumes (the carrier `event` payload). */
type OpenAIRawResponsesEvent =
  | OpenAIResponsesCreated
  | OpenAIResponsesOutputItemDone
  | OpenAIResponsesOutputItemAdded
  | OpenAIResponsesFnArgsDelta
  | OpenAIResponsesFnArgsDone
  | OpenAIResponsesTextDelta
  | OpenAIResponsesTextDone
  | OpenAIResponsesSummaryDelta
  | OpenAIResponsesRefusalDelta
  | OpenAIResponsesRefusalDone
  | OpenAIResponsesCompleted
  | OpenAIResponsesFailed
  | OpenAIResponsesError;

// ── the Agents SDK `StreamEvent` union (RunRawModelStreamEvent.data) ──────────
/** `StreamEventTextStream` — `{ type:"output_text_delta"; delta }`. */
interface OpenAIStreamEventTextDelta {
  type: "output_text_delta";
  delta: string;
}
/** `StreamEventResponseStarted` — `{ type:"response_started" }`. */
interface OpenAIStreamEventResponseStarted {
  type: "response_started";
}
/** `StreamEventResponseCompleted` — `{ type:"response_done"; response? }`. */
interface OpenAIStreamEventResponseDone {
  type: "response_done";
  response?: { id: string; usage?: OpenAIResponseUsage };
}
/** `StreamEventGenericItem` — the generic `model` carrier. The verbatim
 *  openai-node Responses event rides in `event`. */
interface OpenAIStreamEventModel {
  type: "model";
  event: OpenAIRawResponsesEvent;
}
/** The SDK `ResponseStreamEvent`/`StreamEvent` union (`RunRawModelStreamEvent.data`). */
type OpenAIResponseStreamEvent =
  | OpenAIStreamEventTextDelta
  | OpenAIStreamEventResponseStarted
  | OpenAIStreamEventResponseDone
  | OpenAIStreamEventModel;

interface OpenAIRawModelStreamEvent {
  type: "raw_model_stream_event";
  data: OpenAIResponseStreamEvent;
}

/** A SYNTHETIC terminal sentinel the host feeds the normalizer when the
 *  `@openai/agents` runtime THROWS `MaxTurnsExceededError` from
 *  `await stream.completed` after the stream ends (the spike confirmed
 *  `max_turns` is NOT a native stream event). The host (T6) catches the throw
 *  and injects this; the normalizer maps it to `turn.error{code:"max_turns",…}`.
 *  `message` is the app's own text and goes to the clients: write one for them,
 *  never the message of the error that was thrown, which can quote the request.
 *  Modeled as a real arm of the native union (NOT cast) so the guard + drive
 *  switch handle it type-safely. `usage` mirrors the neutral `AgUsage` shape. */
export interface OpenAIHostError {
  type: "__host_error__";
  code: string;
  message: string;
  /** Only of work that the stream didn't show: the replies' own usage is on the turn already, and is added to this. */
  usage?: AgUsage;
  /**
   * Set it when the error is a guardrail's tripwire
   * (`InputGuardrailTripwireTriggered`, `OutputGuardrailTripwireTriggered`). The
   * SDK throws it after the reply has streamed, so the reply's turn can already
   * be closed as a success: `guardrail.result{passed: false}` marks that turn.
   * `name` is sent to clients. Nothing else is read: the guardrail's `outputInfo`
   * can be private, so no `reason` is ever set.
   */
  guardrail?: { type: "input" | "output"; name?: string };
}

/**
 * What a host pushes, before `flush()`, when it stopped the run itself (the SDK's
 * result has `cancelled: true`). The SDK's stream ends without a word then, so only
 * the host can tell a stop from a lost connection.
 */
export interface OpenAIHostCancelled {
  type: "__host_cancelled__";
}

/**
 * `type` of the event that a host pushes for a question that waits for a person: `{type, ask}`,
 * where `ask` is an AgJSON paused ask. The SDK's stream doesn't show each question: an agent used
 * as a tool can wait for one, and so can a resumed run that answered only some. When the stream
 * has ended, push one for each of `stream.interruptions`, then call `flush()`. The turn closes as
 * `paused` and names them all; one that the stream has shown is not asked twice.
 *
 * @beta
 */
export const OPENAI_HOST_ASK = HOST_ASK;

/**
 * `type` of the event that a host pushes for a call it has refused in its own words:
 * `{type, toolCallId}`. The SDK's stream has those words, but not that they are a refusal. Push it
 * to the normalizer of the resumed run, before the run's events: the call then closes as `denied`.
 * It changes nothing for a call that ran.
 *
 * @beta
 */
export const OPENAI_HOST_DENIED = HOST_DENIED;

/**
 * The `type` of the report that a run has returned normally: `{type, result?}`, where `result` is
 * `stream.finalOutput`. Push it after `await stream.completed` and before `flush()`. It closes the run's
 * turn as a success, or as paused if only calls that your client runs are left ({@link OPENAI_HOST_CLIENT_CALL}), and changes
 * nothing while an approval or another call is open. Never push it for a run that failed or was stopped.
 *
 * @beta
 */
export const OPENAI_HOST_COMPLETE = HOST_COMPLETE;

/**
 * Names one call, by its id, that your client runs: `{ type: OPENAI_HOST_CLIENT_CALL, toolCallId }`. Push it before the SDK's
 * request for an approval of that call, for a tool made with {@link clientTool}. Nobody is asked then: the turn closes as paused
 * and lists the call in `openCalls`, once you have said that the run has returned ({@link OPENAI_HOST_COMPLETE}).
 *
 * If not all of the call's arguments can be shown, a person is asked all the same.
 *
 * @beta
 */
export const OPENAI_HOST_CLIENT_CALL = "__host_client_call__";

/** See {@link OPENAI_HOST_DENIED}.
 * @beta
 */
export interface OpenAIHostDenied {
  type: typeof OPENAI_HOST_DENIED;
  toolCallId: string;
}

/** See {@link OPENAI_HOST_ASK}.
 * @beta
 */
export interface OpenAIHostAsk {
  type: typeof OPENAI_HOST_ASK;
  ask: AgPausedAsk;
}

/** After a handoff: the agent that goes on. The SDK sends it before that agent's first reply.
 * @beta
 */
export interface OpenAIAgentUpdatedEvent {
  type: "agent_updated_stream_event";
  agent: { name: string };
}

/** The fixture-contract input union (verified shapes; see file header).
 * @beta
 */
export type OpenAIStreamEvent =
  | OpenAIMessageOutputEvent
  | OpenAIToolCalledEvent
  | OpenAIToolOutputEvent
  | OpenAIToolSearchCalledEvent
  | OpenAIToolSearchOutputCreatedEvent
  | OpenAIReasoningEvent
  | OpenAIHandoffRequestedEvent
  | OpenAIHandoffOccurredEvent
  | OpenAIToolApprovalRequestedEvent
  | OpenAICompactionItemCreatedEvent
  | OpenAIAgentUpdatedEvent
  | OpenAIRawModelStreamEvent
  | OpenAIHostError
  | OpenAIHostAsk
  | OpenAIHostDenied
  | OpenAIHostCancelled;

// ─── finish-reason → AgFinishReason (spec §4) ─────────────────────────────────
// Maps any OpenAI completion / `response.incomplete_details.reason` to the
// neutral AgFinishReason superset. A bare `response.completed` (no reason) = stop.
export function mapFinishReason(reason: string | undefined | null): AgFinishReason {
  switch (reason) {
    case undefined:
    case null:
    case "stop":
    case "completed":
      return "stop";
    case "max_output_tokens":
    case "max_tokens":
      return "token_limit";
    case "content_filter":
      return "safety_blocked";
    default:
      return "unknown";
  }
}

/**
 * The finish-reason raw companion (draft.4 — SPEC.md §8.0 graceful degradation, §10 item 23; spec
 * 89c57db): the `turn.done` finish fields for a native reason. `finishReason`
 * is `mapFinishReason(reason)`; `finishReasonRaw` — the native value byte for
 * byte, but for a known form of a key — rides along ONLY when that mapping fell back ("other"/"unknown") AND a
 * native string exists. A real mapping (max_output_tokens → token_limit, a bare
 * completion → stop, content_filter → safety_blocked) sets nothing: the companion
 * is for a value with no AgJSON target, not a second copy of a mapped one
 * (the spec's scope ruling; widening it would be a new normative sentence).
 */
function finishReasonFields(
  reason: string | undefined | null,
): { finishReason: AgFinishReason; finishReasonRaw?: string } {
  const finishReason = mapFinishReason(reason);
  const isFallback = finishReason === "other" || finishReason === "unknown";
  return isFallback && typeof reason === "string" ? { finishReason, finishReasonRaw: publicErrorText(reason) } : { finishReason };
}

/** A Chat Completions or AI SDK finish reason as the Responses reason
 *  `mapFinishReason` reads; `undefined` for a normal finish. */
function translatedFinishReason(native: string | undefined): string | undefined {
  switch (native) {
    case "stop":
    case "tool_calls":
    case "tool-calls":
    case "function_call":
      return undefined;
    case "length":
      return "max_output_tokens";
    case "content-filter":
      return "content_filter";
    default:
      return native;
  }
}

/** Usage details as one object. The SDK can also hold a list, one per request:
 *  counts add up. */
function usageDetails(details: JsonValue | undefined): { [k: string]: JsonValue } | undefined {
  if (isJsonObject(details)) return details;
  if (!Array.isArray(details)) return undefined;
  const out: { [k: string]: JsonValue } = {};
  for (const entry of details) {
    if (!isJsonObject(entry)) continue;
    for (const [k, v] of Object.entries(JsonValue.parse(entry) ?? {})) {
      const sum = out[k];
      out[k] = typeof v === "number" && typeof sum === "number" ? sum + v : v;
    }
  }
  return out;
}

type ReasoningPart = { partIndex: number; text: string };

function joinedText(parts: readonly ReasoningPart[]): string {
  return parts.map((part) => part.text).join("");
}

/** An SDK reasoning item's text: `rawContent` is the full reasoning, `content` a
 *  summary, unless it is the same text again (the AI SDK adapter fills both). */
function splitReasoning(content: unknown, rawContent: unknown): { summary: ReasoningPart[]; full: ReasoningPart[] } {
  const parts = (v: unknown): ReasoningPart[] =>
    (Array.isArray(v) ? v : []).flatMap((part: unknown, partIndex) => (isJsonObject(part) && typeof part.text === "string" ? [{ partIndex, text: part.text }] : []));
  const [summary, full] = [parts(content), parts(rawContent)];
  return { summary: joinedText(full).length > 0 && joinedText(summary) === joinedText(full) ? [] : summary, full };
}

/** The SDK's own usage as the Responses one. All zeros is what the SDK reports
 *  when the provider sent none, so it is no usage: zero would claim a count. */
function translatedUsage(usage: JsonValue | undefined): OpenAIResponseUsage | undefined {
  if (!isJsonObject(usage)) return undefined;
  const count = (v: JsonValue | undefined): number | undefined => (typeof v === "number" ? v : undefined);
  const [input, output, total] = [count(usage.inputTokens), count(usage.outputTokens), count(usage.totalTokens)];
  if (!input && !output && !total) return undefined;
  const inputDetails = usageDetails(usage.inputTokensDetails);
  const outputDetails = usageDetails(usage.outputTokensDetails);
  return {
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(total !== undefined ? { total_tokens: total } : {}),
    ...(inputDetails !== undefined ? { input_tokens_details: inputDetails } : {}),
    ...(outputDetails !== undefined ? { output_tokens_details: outputDetails } : {}),
  };
}

// ─── tool-output content → AgBlock[] (spec §2) ────────────────────────────────
/** The type of base64 data by its first bytes: the image types and PDF, else
 *  undefined. */
function signedMediaType(data: string): string | undefined {
  if (data.startsWith("iVBORw0KGgo")) return "image/png";
  if (data.startsWith("/9j/")) return "image/jpeg";
  if (data.startsWith("UklGR")) return "image/webp";
  if (data.startsWith("R0lGOD")) return "image/gif";
  if (data.startsWith("JVBERi0")) return "application/pdf";
  return undefined;
}

function isBase64(s: string): boolean {
  return s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s);
}

/** A string the native calls a URL: a base64 data URL as its bytes, any other
 *  absolute URL as that URL. A relative path is neither. */
function urlSource(s: string): AgSource | undefined {
  if (/^data:/i.test(s)) {
    const comma = s.indexOf(",");
    if (comma === -1) return undefined;
    const head = s.slice("data:".length, comma);
    const data = s.slice(comma + 1);
    if (!/;base64$/i.test(head) || !isBase64(data)) return { type: "url", url: s };
    const declared = head.slice(0, -";base64".length);
    return { type: "base64", mediaType: declared.length > 0 ? declared : (signedMediaType(data) ?? "application/octet-stream"), data };
  }
  // Two characters at least, so a Windows drive is no scheme.
  return /^[a-z][a-z0-9+.-]+:\S+$/i.test(s) ? { type: "url", url: s } : undefined;
}

/** A string the native does not say the kind of: a URL, or bare base64
 *  (agents-core 0.2.1 streams an MCP image so). A path can be spelled in the
 *  base64 alphabet, so the string counts as bytes only when they start as a
 *  known type does. */
function mediaStringSource(s: string): AgSource | undefined {
  const url = urlSource(s);
  if (url !== undefined) return url;
  const mediaType = signedMediaType(s);
  return mediaType !== undefined && isBase64(s) ? { type: "base64", mediaType, data: s } : undefined;
}

/** A media part's value: a string, or an object holding `data`, `url` or a file
 *  id (`id` in the array form, `fileId` in the bare image form). */
function mediaSource(v: JsonValue | undefined): AgSource | undefined {
  if (typeof v === "string") return mediaStringSource(v);
  if (!isJsonObject(v)) return undefined;
  if (typeof v.data === "string") {
    if (typeof v.mediaType === "string" && v.mediaType.length > 0 && isBase64(v.data)) {
      return { type: "base64", mediaType: v.mediaType, data: v.data };
    }
    return mediaStringSource(v.data);
  }
  if (typeof v.url === "string") return urlSource(v.url);
  const fileId = v.fileId ?? v.id;
  return typeof fileId === "string" && fileId.length > 0 ? { type: "file", fileId } : undefined;
}

/** What a media part holds beside its source and file name. `providerData` is
 *  the tool's own bag, which the SDK copies onto the part. */
function mediaPartMeta(part: { [k: string]: JsonValue }): AgProviderMeta | undefined {
  return openaiProviderMeta({
    detail: typeof part.detail === "string" && part.detail.length > 0 ? part.detail : undefined,
    providerData: isJsonObject(part.providerData) ? carriedToolConfig(part.providerData) : undefined,
  });
}

/** One part as its block, or undefined when none fits. */
function toolOutputPartToAgBlock(part: JsonValue): AgBlock | undefined {
  if (!isJsonObject(part)) return undefined;
  switch (part.type) {
    // Two DIFFERENT discriminants ride this seam (see OpenAIToolOutputInputText):
    // "text"/"image"/"file" on the bare-object arm, "input_*" on the array arm.
    case "text":
    case "input_text":
      return typeof part.text === "string" ? { type: "text", text: part.text } : undefined;
    case "image":
    case "input_image": {
      const source = mediaSource(part.image);
      if (source === undefined) return undefined;
      const meta = mediaPartMeta(part);
      return { type: "image", source, ...(meta !== undefined ? { providerMetadata: meta } : {}) };
    }
    case "file":
    case "input_file": {
      const source = mediaSource(part.file);
      if (source === undefined) return undefined;
      const name = part.filename ?? (isJsonObject(part.file) ? part.file.filename : undefined);
      const meta = mediaPartMeta(part);
      return {
        type: "file",
        source,
        ...(typeof name === "string" && name.length > 0 ? { filename: name } : {}),
        ...(meta !== undefined ? { providerMetadata: meta } : {}),
      };
    }
    default:
      return undefined;
  }
}

/** The blocks of a result that failed, or of a call that did not run: see {@link cleanPart}. */
const ofFailure = (blocks: readonly AgBlock[]): AgBlock[] => blocks.map((block) => (block.type === "text" && block._meta === undefined ? block : AgBlock.parse(cleanPart(JsonValue.parse(block)))));

/** The SDK's text for a call that the user refused, when the app gave none of its own. */
const REFUSAL_TEXT = "Tool execution was not approved.";

/**
 * Whether the SDK says that the user refused this call. Two things have to hold: the call has no
 * mark that it ran (`executionStatus`, from agents-core 0.14.3), and its text is exactly the SDK's.
 * Neither is enough alone: a call with unreadable arguments has no mark either, and a tool can
 * return the same text. A refusal with the app's own text can't be told from other calls that
 * did not run.
 */
function wasRefused(executionStatus: string | undefined, text: unknown): boolean {
  return executionStatus === undefined && text === REFUSAL_TEXT;
}

/**
 * A function result's output as blocks: text, images and files in their order.
 * Inline data is carried whole, whatever its size, and a file id as the id.
 * A part of a new kind is a block of its own (`newKind`). `unmapped` holds each part that can't be read as what it
 * says it is, for a notice on `ext.openai.unparsed`.
 */
function toolOutputToAgBlocks(output: OpenAIFunctionCallResultItem["output"], text: (text: string) => string, newKind: (part: JsonValue, text: (text: string) => string) => AgBlock): {
  content: AgBlock[];
  unmapped: JsonValue[];
} {
  if (typeof output === "string") {
    return { content: output.length > 0 ? [{ type: "text", text: text(output) }] : [], unmapped: [] };
  }
  // A malformed item with no output at all: the push guard reports it.
  if (output === undefined || output === null) throw new TypeError("function result without an output");
  // Read as JSON: the declared arms are the text ones, the wire has more.
  const raw: JsonValue = JsonValue.parse(output);
  const content: AgBlock[] = [];
  const unmapped: JsonValue[] = [];
  for (const part of Array.isArray(raw) ? raw : [raw]) {
    const block = toolOutputPartToAgBlock(part);
    if (block !== undefined) content.push(block.type === "text" ? { ...block, text: text(block.text) } : block);
    else if (isJsonObject(part) && !RESULT_PARTS.has(part.type)) content.push(newKind(part, text));
    else unmapped.push(part);
  }
  return { content, unmapped };
}

// ─── usage mapping: OpenAI response usage → AgUsage ──────────────────────────
// cumulative:false — OpenAI usage is FINAL (not cumulative like Anthropic).
// Spec §4 (draft.3): `output_tokens` is already reasoning-INCLUSIVE upstream
// ("billed as output tokens"), so it is carried verbatim and
// `output_tokens_details.reasoning_tokens` lands on `reasoningTokens` as the
// breakdown — never added to outputTokens.
function mapUsage(usage: OpenAIResponseUsage | undefined, carryCost: boolean): AgUsage | undefined {
  if (usage === undefined) return undefined;
  const u: AgUsage = { cumulative: false };
  // Any other value is left out: a client refuses an event with one, and this event ends
  // the turn. (NaN and Infinity have no form in JSON and are null here.)
  if (typeof usage.input_tokens === "number") u.inputTokens = usage.input_tokens;
  if (typeof usage.output_tokens === "number") u.outputTokens = usage.output_tokens;
  if (typeof usage.total_tokens === "number") u.totalTokens = usage.total_tokens;
  // A detail counter maps only when it is a number; any other value (a
  // compatible provider's null) rides the usage-details carry instead
  // (`unmappedUsageDetails`), never an AgUsage counter.
  const cached: unknown = usage.input_tokens_details?.cached_tokens;
  if (typeof cached === "number") u.cacheReadTokens = cached;
  const cacheWrite: unknown = usage.input_tokens_details?.cache_write_tokens;
  if (typeof cacheWrite === "number") u.cacheWriteTokens = cacheWrite;
  const reasoning: unknown = usage.output_tokens_details?.reasoning_tokens;
  if (typeof reasoning === "number") u.reasoningTokens = reasoning;
  // Provider-reported cost (e.g. OpenRouter `cost`) maps verbatim to costUsd, if the app wants it.
  if (carryCost && typeof usage.cost === "number") u.costUsd = usage.cost;
  return u;
}

/** A copy of a usage object without what the reply cost, at any depth. */
function withoutCost(usage: JsonValue): JsonValue {
  if (Array.isArray(usage)) return usage.map(withoutCost);
  if (!isJsonObject(usage)) return usage;
  return Object.fromEntries(Object.entries(usage).flatMap(([k, v]) => (k === "__proto__" || /cost/i.test(k) ? [] : [[k, withoutCost(v)]])));
}

/** The items that list tools which a server or a search offers. */
const TOOL_LISTS: ReadonlySet<unknown> = new Set(["mcp_list_tools", "tool_search_output"]);

/** The names of the tools that a search found, in its order; none only if it found none. A group (a namespace or
 *  a server) gives the names of its tools, or its own if it lists none. A built-in tool is named by its type. */
function foundNames(tools: readonly JsonValue[]): string[] {
  return tools.flatMap((tool): string[] => {
    const entry = isJsonObject(tool) ? tool : {};
    if (Array.isArray(entry.tools) && entry.tools.length > 0) return foundNames(entry.tools);
    const name = [entry.name, entry.functionName, entry.server_label, entry.serverLabel, entry.type].find((v) => typeof v === "string" && v !== "");
    return [typeof name === "string" ? name : "unknown"];
  });
}

/** An item or event that is carried whole, without the kinds that the app has not asked for. */
function withoutKeptOut(value: JsonValue, carry: Readonly<Record<CarryOption, boolean>>): JsonValue {
  if (Array.isArray(value)) return value.map((entry) => withoutKeptOut(entry, carry));
  if (!isJsonObject(value)) return value;
  const lists = !carry.carryToolList && (TOOL_LISTS.has(value.type) || TOOL_LISTS.has(value.name));
  const out: { [k: string]: JsonValue } = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "__proto__" || (lists && (k === "tools" || k === "toolSearchMcpToolNames"))) continue;
    out[k] = k === "usage" && !carry.carryCost ? withoutCost(v) : withoutKeptOut(v, carry);
  }
  return out;
}

/** A value whose texts go through `text`, wherever they stand in it. */
function withTexts(value: JsonValue, text: (text: string) => string): JsonValue {
  if (typeof value === "string") return text(value);
  if (Array.isArray(value)) return value.map((entry) => withTexts(entry, text));
  return isJsonObject(value) ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== "__proto__").map(([k, v]) => [k, withTexts(v, text)])) : value;
}

/** The detail keys `mapUsage` maps, per detail object (number values only). */
const MAPPED_USAGE_DETAILS: ReadonlyArray<readonly [field: "input_tokens_details" | "output_tokens_details", mapped: ReadonlySet<string>]> = [
  ["input_tokens_details", new Set(["cached_tokens", "cache_write_tokens"])],
  ["output_tokens_details", new Set(["reasoning_tokens"])],
];

/**
 * The usage-detail entries `mapUsage` leaves unmapped, as received: per detail
 * object, every key but the mapped ones (a mapped key whose value is not a
 * number is not mapped, so it rides here), nested values verbatim. openai
 * 7.50.0 types one more detail key,
 * `input_tokens_details.cache_write_tokens_details` (a breakdown by cache
 * retention), which every response of the captures at @openai/agents 0.22.0
 * carries, so it rides here; an OpenAI-compatible provider can send more on
 * the same wire (a flat `audio_tokens`, a nested `by_modality`). AgUsage has no
 * field for them, so they ride `ext.openai.unparsed {name:"usage-details", raw}`
 * beside the mapped usage (SPEC §8.0 graceful degradation), never inside it.
 * A detail value that is not an object rides whole. `undefined` when nothing
 * is unmapped, so no empty carry is emitted. A copy via `JsonValue.parse`:
 * no own `__proto__` key survives (SPEC §13.7).
 */
function unmappedUsageDetails(usage: unknown, carryCost: boolean): { [k: string]: JsonValue } | undefined {
  if (!isJsonObject(usage)) return undefined;
  const out: { [k: string]: JsonValue } = {};
  for (const [field, mapped] of MAPPED_USAGE_DETAILS) {
    const details = usage[field];
    if (details === undefined || details === null) continue;
    const all = carriedToolConfig(details);
    const copy = carryCost ? all : withoutCost(all);
    if (!isJsonObject(copy)) {
      out[field] = copy;
      continue;
    }
    const rest: { [k: string]: JsonValue } = {};
    for (const [k, v] of Object.entries(copy)) if (!(mapped.has(k) && typeof v === "number")) rest[k] = v;
    if (Object.keys(rest).length > 0) out[field] = rest;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ─── output_text annotations → AgCitation ──────────────────────────────────
// In `splitAnnotations`, `partText` is the source output_text part's text
// string, used to extract the cited substring from the char-offset indices
// carried by the annotation.
/**
 * An output_text part's annotations, raw. agents-openai 0.18.0's converter
 * nests every part field but `type` and `text` under `providerData`
 * (openaiResponsesConverter.mjs `convertToMessageContentItem`), so on the real
 * wire they are `part.providerData.annotations` (15 of 17 recorded parts carry
 * them there, 0 at the top level); a top-level `annotations` is read first.
 * Anything but an array is no annotations.
 */
function partAnnotations(part: { readonly [k: string]: unknown } | OpenAIOutputText): JsonValue[] {
  const top: unknown = part.annotations;
  const providerData: unknown = "providerData" in part ? part.providerData : undefined;
  const nested: unknown = isJsonObject(providerData) ? providerData.annotations : undefined;
  const raw = Array.isArray(top) ? top : Array.isArray(nested) ? nested : undefined;
  if (raw === undefined) return [];
  const parsed = carriedToolConfig(raw);
  return Array.isArray(parsed) ? parsed.map(withCleanLink) : [];
}

/** The texts of a safety check are OpenAI's: they go out without known forms of keys. */
const withCleanMessages = (checks: JsonValue): JsonValue =>
  Array.isArray(checks) ? checks.map((check) => (isJsonObject(check) ? Object.fromEntries(Object.entries(check).map(([k, v]) => [k, typeof v === "string" ? publicErrorText(v) : v])) : check)) : checks;

/** The counts of a usage that have no field of ours. */
const COUNTS = { cached_tokens: "plain", cache_write_tokens: "plain", audio_tokens: "plain", text_tokens: "plain", image_tokens: "plain" } as const;
/** `usage`: what a provider reports beside them, such as a cost, only with the app's word. */
function knownCounts(usage: { readonly [k: string]: JsonValue }, carryCost: boolean): KnownMembers {
  const costs = (v: JsonValue | undefined): { [name: string]: KnownMembers } => (carryCost && isJsonObject(v) ? Object.fromEntries(Object.keys(v).filter((k) => /cost/i.test(k)).map((k) => [k, "plain" as const])) : {});
  return {
    input_tokens_details: { ...COUNTS, cache_write_tokens_details: { ttl_30m_tokens: "plain", ttl_12h_tokens: "plain" }, ...costs(usage.input_tokens_details) },
    output_tokens_details: { ...COUNTS, reasoning_tokens: "plain", accepted_prediction_tokens: "plain", rejected_prediction_tokens: "plain", ...costs(usage.output_tokens_details) },
  };
}

const TOKENS = { input_tokens: "plain", output_tokens: "plain", total_tokens: "plain" } as const;
const BY_KIND = { image_tokens: "plain", text_tokens: "plain" } as const;
/** What tools of OpenAI used beside the reply's own tokens. */
const TOOL_USAGE = {
  image_gen: { ...TOKENS, cached_tokens: "plain", input_tokens_details: BY_KIND, output_tokens_details: BY_KIND, cached_tokens_details: { cached_image_tokens: "plain", cached_text_tokens: "plain" } },
  web_search: { num_requests: "plain" },
} as const;
/** Whether a count in it is not 0: OpenAI sends the zeros with every reply. */
const hasCount = (v: JsonValue): boolean => (typeof v === "number" ? v !== 0 : typeof v === "object" && v !== null && Object.values(v).some(hasCount));

/** The file that an annotation names, as a source of the turn. Of a `file_citation` OpenAI gives no place in the text. */
function citedFile(part: JsonValue): { sourceId: string; source: { type: "document"; filename?: string } } | undefined {
  if (!isJsonObject(part) || (part.type !== "file_citation" && part.type !== "container_file_citation" && part.type !== "file_path")) return undefined;
  if (typeof part.file_id !== "string" || part.file_id === "") return undefined;
  return { sourceId: part.file_id, source: { type: "document", ...(typeof part.filename === "string" && part.filename !== "" ? { filename: part.filename } : {}) } };
}

/** Whether `text` can be read as an address. */
const isAddress = (text: string): boolean => {
  try {
    new URL(text);
    return true;
  } catch {
    return false;
  }
};

/** A page that a web search read, as a source of the turn, by its address without a login. A feed of OpenAI's has no address, and is none. */
function searchedPage(part: JsonValue): { sourceId: string; source: { url: string } } | undefined {
  if (!isJsonObject(part) || typeof part.url !== "string" || !/^https?:\/\//i.test(part.url) || !isAddress(part.url)) return undefined;
  const url = publicLink(part.url);
  return isAddress(url) && addressWithoutLogin(url) === url ? { sourceId: url, source: { url } } : undefined;
}

/**
 * Split a part's raw annotations. A `url_citation` with a string `url` maps
 * to an AgCitation, and so does a `container_file_citation` with its place in
 * the text; every annotation but a `url_citation` also stays
 * verbatim in `unmapped`, for the `ext.openai.late-citations` carry (SPEC:965:
 * never dropped silently). `before` is the length of the text that precedes the
 * part in its block, where the offsets count from.
 */
function splitAnnotations(raw: readonly JsonValue[], partText: string, before = 0): { citations?: AgCitation[]; unmapped: JsonValue[] } {
  const citations: AgCitation[] = [];
  const unmapped: JsonValue[] = [];
  for (const part of raw) {
    // Chat Completions nests the fields: `{type: "url_citation", url_citation: {…}}`.
    const ann = isJsonObject(part) && part.type === "url_citation" && isJsonObject(part.url_citation) ? part.url_citation : part;
    // A file that a program made, with its place in the text. The file itself is a `source` of the turn (`citedFile`).
    const file = citedFile(part);
    if (file !== undefined && isJsonObject(part) && typeof part.start_index === "number" && typeof part.end_index === "number" && part.start_index >= 0 && part.start_index <= part.end_index && part.end_index <= partText.length) {
      const title = file.source.filename;
      citations.push({ kind: "offset", startIndex: part.start_index + before, endIndex: part.end_index + before, unit: "utf16", bounds: "[start,end)", sourceIds: [file.sourceId], citedText: partText.slice(part.start_index, part.end_index), indexFrame: "response", ...(title !== undefined ? { title } : {}) });
    }
    if (!isJsonObject(part) || !isJsonObject(ann) || part.type !== "url_citation" || typeof ann.url !== "string") {
      unmapped.push(part);
      continue;
    }
    // Extract the cited substring from the part text when both offsets are present
    // and valid. Fall back to "" when any guard condition fails.
    const startIdx = typeof ann.start_index === "number" ? ann.start_index : undefined;
    const endIdx = typeof ann.end_index === "number" ? ann.end_index : undefined;
    const citedText =
      startIdx !== undefined && endIdx !== undefined && startIdx >= 0 && endIdx <= partText.length
        ? partText.slice(startIdx, endIdx)
        : "";
    const cit: AgCitation = {
      kind: "url",
      url: ann.url,
      citedText,
      indexFrame: "response",
    };
    if (typeof ann.title === "string") cit.title = ann.title;
    if (startIdx !== undefined) cit.startIndex = startIdx + before;
    if (endIdx !== undefined) cit.endIndex = endIdx + before;
    citations.push(cit);
  }
  return { ...(citations.length > 0 ? { citations } : {}), unmapped };
}

// ─── optional 0.14.0 wire fields → providerMetadata (spec §2) ─────────────────
// Wire names ride verbatim at the top level (the claude facet's wrapper-carry
// precedent — AgProviderMeta imposes no key namespacing). Drops undefined
// values; an ALL-absent input yields undefined, never an empty metadata object.
/** The phase marker: an OpenAI message `phase` as a vendor MARKER — a non-empty
 *  string, verbatim — or `undefined`. openai-node types it
 *  `'commentary' | 'final_answer' | null`; null and "" carry no marker, so they
 *  yield neither a `providerMetadata.phase` carry nor an ext.openai.late-phase
 *  (spec ruling (a), SPEC §10 item 26). Read through `unknown`: the
 *  run-item field is envelope-only-validated wire data (JsonValue boundary). */
function vendorPhase(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** SPEC §8.0 item 27 (draft.4): the first-class `phase` for an OpenAI
 *  vendor marker — `"commentary"` → `"interim"`; "final_answer", absent and
 *  every other value → `undefined` (a vendor spelling is never copied into
 *  `phase`; it stays verbatim in `providerMetadata`). */
function interimPhase(vendor: string | undefined): "interim" | undefined {
  return vendor === "commentary" ? "interim" : undefined;
}

function openaiProviderMeta(fields: { [k: string]: JsonValue | undefined }): AgProviderMeta | undefined {
  const raw: { [k: string]: JsonValue } = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) raw[k] = v;
  }
  return Object.keys(raw).length > 0 ? AgProviderMeta.parse(raw) : undefined;
}

/** What this package knows of the objects that it passes on. `true`: what the app, a file or a program put there. */
const ANNOTATION = { type: "plain", index: "plain", start_index: "plain", end_index: "plain", file_id: "plain", filename: "plain", container_id: "plain", url: "plain", title: "plain" } as const;
const CALLER = { type: "plain", callerId: "plain" } as const;
/** The calls whose card can open while the reply streams. An approval request waits for its ask. */
const LIVE_HOSTED: ReadonlySet<string> = new Set(["web_search_call", "file_search_call", "code_interpreter_call", "image_generation_call", "mcp_call", "mcp_list_tools"]);
const KNOWN_MEMBERS = {
  annotations: [{ ...ANNOTATION, url_citation: ANNOTATION }],
  web_search_sources: [{ type: "plain", url: "plain", name: "plain" }],
  file_search_results: [{ attributes: true, file_id: "plain", filename: "plain", score: "plain", text: "plain" }],
  code_interpreter_outputs: [{ type: "plain", logs: true, url: "plain" }],
  tool_usage: TOOL_USAGE,
  svg_usage: { ...TOKENS, model: "plain", reasoning_tokens: "plain" },
  acknowledgedSafetyChecks: [{ id: "plain", code: "plain", message: "plain" }],
  caller: CALLER,
  function_call_result: { type: "plain", id: "plain", name: "plain", namespace: "plain", callId: "plain", status: "plain", caller: CALLER, output: true },
  web_search_action: { type: "plain", query: "plain", queries: "plain", url: "plain", pattern: "plain" },
  ...ACTIONS,
  shell_result_entry: { stdout: "plain", stderr: "plain", outcome: { type: "plain", exitCode: "plain" } },
  misalignment: { detailed_explanation: "plain", error_type: "plain", review_target: "plain", steer: { message: "plain" } },
} as const satisfies { readonly [kind: string]: KnownMembers };

// ─── structural guard: unknown → OpenAIStreamEvent ────────────────────────────
// `createOpenaiNormalizer().push` receives the genuine JSON boundary (`JsonValue`,
// spec §0.1). The run-seam yields well-formed `OpenAIStreamEvent`s, but this is the
// deserialization boundary, so we confirm the OUTER discriminant before driving the
// engine. A user-defined type guard (not a cast) narrows on success; a failure routes
// the raw payload to `ext.openai.unparsed` and returns (graceful, Tenet 6).
//
// The guard takes `unknown` (not `JsonValue`): `OpenAIStreamEvent`'s nested
// interfaces have no index signature, so a `v is OpenAIStreamEvent` predicate over a
// `JsonValue` param is rejected by TS (TS2677). `unknown` is the genuine boundary
// input type and is predicate-compatible; the caller passes a `JsonValue`, which
// widens to `unknown` losslessly (mirrors the Claude facet's `isSDKMessage`).
function isJsonObject(v: unknown): v is { readonly [k: string]: JsonValue } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * A computer screenshot's `data` as an AgSource `base64` arm. The SDK sends a
 * `data:<media type>;base64,<payload>` URL; the payload lands as `data` and the
 * header's media type as `mediaType`. A value with no such header lands
 * verbatim as image/png.
 */
function screenshotSource(data: string): { type: "base64"; mediaType: string; data: string } {
  const header = /^data:([^;,]+);base64,/.exec(data);
  if (header === null || header[1] === undefined) return { type: "base64", mediaType: "image/png", data };
  return { type: "base64", mediaType: header[1], data: data.slice(header[0].length) };
}

/**
 * Extract `structuredContent` (a reference client's cache-marker channel, spec §2.1/§4)
 * from a `tool_output` run-item's wrapper fields. Playbook 2026-07-03
 * follow-up — the ORIGINAL extraction (feat 0969469) assumed `wrapperOutput`
 * would be an object keyed by `.structuredContent`; a live capture
 * (`echo-gpt55`, gpt-5.5 / agents-core 0.12.0) proved that assumption never
 * matches real `@openai/agents` native-MCP wire — `wrapperOutput` there is a
 * JSON-STRINGIFIED string (`'{"type":"text","text":"…"}'`), because
 * `RunToolCallOutputItem.toJSON()` (agents-core 0.12.0's `dist/items.mjs`)
 * runs `.output` through `toSmartString`, which passes strings through
 * unchanged but JSON.stringifies objects — and the object it stringifies
 * (`content[0]`, the raw MCP content ITEM) never had a `.structuredContent`
 * sibling to begin with: `mcpToFunctionTool`'s `invoke()`
 * (agents-core 0.12.0's `dist/mcp.mjs:672-738`) reads
 * `result.structuredContent` off the full `CallToolResult` but discards it
 * unless `useStructuredContent` is `true` (which instead merges it into the
 * MODEL-VISIBLE text — a spec violation, not a fix; rejected, see
 * `packages/e2e/src/agents/openai-agents-sdk/run.ts`) — so under the SDK
 * default, structuredContent is unconditionally dropped BEFORE it ever
 * reaches `item.output`. This is true for `@openai/agents-core` 0.2.1 too
 * (grep-verified: zero mentions of `structuredContent` anywhere in its
 * `dist/`) — the whole `>=0.2.0 <0.13` peer range's native MCP client drops
 * it by default; there is no version where the ORIGINAL assumed shape was
 * ever real wire truth for a native-MCP-routed tool call.
 *
 * The ONE real channel `@openai/agents-core` 0.12.0 offers is
 * `MCPServer.customDataExtractor` (absent before 0.12): a per-server
 * callback that receives `{ …, structuredContent }` and whose (JSON-
 * validated, SDK-normalized) return value lands verbatim on
 * `RunToolCallOutputItem.customData` — a NEW sibling field to `.output`,
 * included as-is (not smart-stringified) by `toJSON()`. This requires the
 * CALLER (the agent/worker that constructs the `MCPServer`) to opt in —
 * the facet cannot conjure data the wire never carries. Two homes are
 * checked, in order:
 *
 *  1. `customData.structuredContent` — the 0.12.0+ channel above.
 *  2. `wrapperOutput.structuredContent` — kept as defense-in-depth for
 *     callers whose OWN local (non-MCP-native) tool wrapping manually
 *     returns a full `CallToolResult`-shaped object (unverified against the
 *     SDK's native MCP client, but a real possible shape for a custom local
 *     tool's return value); also tried after a SAFE `JSON.parse` when
 *     `wrapperOutput` is a string (never throws out of `push()` — Tenet 6;
 *     a parse failure or a parsed value with no `.structuredContent` key is
 *     the ordinary case for a plain-text tool result, not an anomaly worth
 *     an `ext` carry).
 *
 * Neither home firing (the common case — most tool results carry no
 * structuredContent at all) is NOT a drop: it correctly yields `undefined`.
 */
function extractStructuredContent(
  wrapperOutput: JsonValue | undefined,
  customData: JsonValue | undefined,
): JsonValue | undefined {
  if (isJsonObject(customData) && isJsonObject(customData.structuredContent)) {
    return JsonValue.parse(customData.structuredContent);
  }
  if (isJsonObject(wrapperOutput) && isJsonObject(wrapperOutput.structuredContent)) {
    return JsonValue.parse(wrapperOutput.structuredContent);
  }
  if (typeof wrapperOutput === "string") {
    try {
      // The output string itself rides tool.done content whole, so a capped
      // parse loses nothing.
      const parsed: JsonValue = parseVendorJson(wrapperOutput).value;
      if (isJsonObject(parsed) && isJsonObject(parsed.structuredContent)) {
        return JsonValue.parse(parsed.structuredContent);
      }
    } catch {
      // Not JSON, or JSON with no `.structuredContent` key — the ordinary
      // shape for a plain-text tool result. No structuredContent to extract;
      // never throw out of push() (Tenet 6).
    }
  }
  return undefined;
}

/**
 * workspace#21 (a reference host's ask): the MCP tool result's `_meta`, riding the same
 * host-convention `customData` channel as `structuredContent` (SPEC.md:340) —
 * agents-core 0.18.0 hands it to `MCPServer.customDataExtractor` as
 * `context.resultMeta` (`dist/mcpUtil.d.ts`:41, `result._meta ?? content._meta`
 * at `dist/mcp.mjs`:700); a reference host's worker and this repo's capture agent return it
 * as `customData._meta`. It is a host/protocol annotation (MCP-Apps `ui.*`), so
 * it rides the tool-result block's own `_meta` VERBATIM (SPEC.md:338; §8.0
 * no-drop). Ruled option A on 2026-09-23. A non-object `_meta`
 * (null, string, array) is not a `_meta` → `undefined`, and the block is
 * byte-identical to the pre-#21 output. Mirrors the claude facet's sibling
 * `_meta` parse (claude-agent-sdk/src/index.ts:1872-1876).
 */
function extractResultMeta(customData: JsonValue | undefined): AgMeta | undefined {
  if (!isJsonObject(customData) || !isJsonObject(customData._meta)) return undefined;
  return AgMeta.parse(customData._meta);
}

// Only the OUTER envelope is validated here (the RunStreamEvent families: a
// `run_item_stream_event` with a string `name`, a `raw_model_stream_event` with a
// `data` object, or the synthetic `__host_error__` terminal sentinel the host feeds
// on `MaxTurnsExceededError`). The inner `drive` switch handles every nested arm
// structurally and no-ops anything it does not recognise — so a partially-shaped-but-
// well-typed event is never lost, and only a genuinely non-OpenAI-shaped payload
// falls to `unparsed`.
/** A JsonValue that is an AgUsage (a type guard, so no cast is needed). */
function isAgUsage(v: JsonValue): v is JsonValue & AgUsage {
  return AgUsage.safeParse(v).success;
}

/** The parts of a tool result that `toolOutputToAgBlocks` reads. */
const RESULT_PARTS: ReadonlySet<unknown> = new Set(["text", "input_text", "image", "input_image", "file", "input_file"]);

/** The kinds of part that a message and a reasoning item are read for. */
const MESSAGE_PARTS: ReadonlySet<unknown> = new Set(["output_text", "refusal"]);
const REASONING_PARTS: ReadonlySet<unknown> = new Set(["input_text", "reasoning_text", "summary_text", "output_text", "text"]);

/** The kinds of item that each run-item event brings. */
const CALL_KINDS: ReadonlySet<string> = new Set(["function_call", "shell_call", "apply_patch_call", "computer_call", "hosted_tool_call", "program"]);
const RUN_ITEM_KINDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["message_output_created", new Set(["message"])],
  ["reasoning_item_created", new Set(["reasoning"])],
  ["compaction_item_created", new Set(["compaction"])],
  ["tool_called", CALL_KINDS],
  ["tool_approval_requested", CALL_KINDS],
  ["tool_output", new Set(["function_call_result", "shell_call_output", "apply_patch_call_output", "computer_call_result", "program_output"])],
  ["tool_search_called", new Set(["tool_search_call"])],
  ["tool_search_output_created", new Set(["tool_search_output"])],
  ["handoff_requested", new Set(["function_call"])],
  ["handoff_occurred", new Set(["function_call_result"])],
]);

const NATIVE_KINDS: ReadonlySet<unknown> = new Set(["run_item_stream_event", "raw_model_stream_event", "agent_updated_stream_event", "__host_error__", "__host_cancelled__", OPENAI_HOST_ASK, OPENAI_HOST_DENIED]);

function isOpenAIStreamEvent(v: unknown): v is OpenAIStreamEvent {
  if (!isJsonObject(v)) return false;
  if (v.type === "run_item_stream_event") return typeof v.name === "string";
  if (v.type === "raw_model_stream_event") return isJsonObject(v.data);
  if (v.type === "agent_updated_stream_event") return isJsonObject(v.agent) && typeof v.agent.name === "string" && v.agent.name !== "";
  if (v.type === "__host_cancelled__") return true;
  if (v.type === OPENAI_HOST_ASK) return isJsonObject(v.ask);
  if (v.type === OPENAI_HOST_DENIED) return typeof v.toolCallId === "string" && v.toolCallId !== "";
  if (v.type === "__host_error__")
    return typeof v.code === "string" && typeof v.message === "string";
  return false;
}

// ─── the stateful normalizer (A1 §5-6) ────────────────────────────────────────
/**
 * Build a stateful OpenAI-facet normalizer over a fresh {@link StreamAssembler}.
 *
 * OpenAI has no native `turn.start` and the assistant turn is delivered as a
 * stream of redundant representations (the SDK emits `response_started`, a
 * `model:response.created`, an in-progress duplicate, BOTH a flattened
 * `output_text_delta` literal and the real item-id-keyed
 * `model:response.output_text.delta`, a `response_done` literal, and TWO
 * `model:response.completed` events per response). The normalizer drives the
 * engine from the SINGLE authoritative source per concern (BINDING canonical
 * model, plan §"Spike Findings") and ignores the rest:
 *
 *  - turn open  ← `model:response.created` (real `response.id` present at start)
 *  - text       ← `model:response.output_text.delta` (carries `item_id`)
 *  - refusal    ← `model:response.refusal.delta` / `.done` (a `text` block,
 *                 id `<item_id>:refusal`); with no refusal event in the round,
 *                 the terminal output's refusal part (see "Refusal text")
 *  - text end   ← the `message_output_created` run-item (authoritative close +
 *                 citations carrier — `response.output_text.done` is a
 *                 no-op; text streams left open by it fall to the defensive
 *                 close-any-dangling-stream fallback in `closeResponse()` /
 *                 `endOpenStreamsAndCloseMessage()` / `emitRoundClose()`)
 *  - reasoning  ← opens at `model:response.output_item.added{reasoning}` (wire
 *                 position), filled from the `model:response.completed` /
 *                 `.incomplete` `response.output` (reasoning from the terminal output — the final, replayable
 *                 `encrypted_content`); `reasoning_item_created` is the fallback
 *  - turn close ← `model:response.completed` (guard close-once)
 *
 * `ensureResponseOpen()` opens turn + message exactly once per response;
 * `closeResponse()` resets per-response state so the duplicate `response.completed`
 * is a no-op.
 *
 * `reasoning_item_created` / `tool_approval_requested` (Task 3, audit M48) map to
 * `reasoning.start/delta/end/opaque` and `hitl.ask{kind:"approval"}` respectively —
 * see `driveReasoningItemCreated` and the run-item switch below for the full
 * rationale. `handoff_requested` / `handoff_occurred` (Task 3, audit M48 review
 * Finding 1) map to a `subagentStart`/`subagentDone` PAIR bracketing the transfer —
 * the ORIGINAL Task-3 mapping used a standalone `handoff` event on the false premise
 * that the wire carried no completion signal; `handoff_occurred` IS that signal
 * (verified against the installed `@openai/agents-core` 0.2.1 peer dep's
 * `events.d.ts`). The bare `handoff` event still fires — carrying `toAgentName` —
 * but only once it's actually known, at `handoff_occurred` (the target agent is not
 * resolvable at `handoff_requested` time on the real wire; see the run-item switch's
 * `handoff_requested`/`handoff_occurred` cases for the full rationale, including why
 * identity can't ride the `subagentStart` call itself). `emitExt` is reserved for a
 * genuinely unrecognisable OUTER envelope AND — per the run-item switch's default
 * arm — a genuinely-unknown run-item `name` (mirrors the Claude facet).
 */
/**
 * The OpenAI Agents SDK normalizer. The inner, deterministic normalizer
 * (`createInnerOpenaiNormalizer` below) is wrapped in core's `withAtomicPush`
 * (the binding guard ruling, 2026-09-24). Every `push()` is
 * atomic, and none of it lives in the facet:
 * - The native is normalized with `toJsonValueSafe`, so LIVE SDK objects map
 *   exactly like the JSON corpus.
 * - On a throw anywhere in the facet, this native's partial batch is
 *   discarded. The inner is rebuilt from the journal of accepted natives
 *   (identical state and seq; the facet never reads the clock or randomness),
 *   and ONE core `error {message: "normalizer error", code: <constructor
 *   name>}` takes the next seq. It carries no payload and no message text.
 * So push() never throws (SPEC.md:933), no seq is consumed by the discarded
 * batch (INV-SEQ), and no facet state ever believes a block or message is
 * open that never reached the wire.
 */
/**
 * The schema revisions this package can emit for: what the option `target` accepts. Today that
 * is its own only. It can be read without creating a normalizer.
 *
 * @beta
 */
export const ACCEPTED_REVISIONS: readonly string[] = Object.freeze([AGJSON_VERSION]);

/** Options for {@link createOpenaiNormalizer}. */
export interface OpenaiNormalizerOptions extends CarryOptions, ToolViewOptions, GrantModeOptions {
  /**
   * The name of the agent that begins this run, or goes on in it after an approval: the SDK's stream names an agent only
   * when it takes over. It stands at the messages (`agentName`) until another agent does.
   */
  agentName?: string;
  /**
   * The stem for the ids this facet mints on its own: a fallback turn (a
   * response with no `response.created`, or a host-error sentinel with no turn
   * open) is `turn_<invokeId>_<n>`, and a handoff's subagent turn is
   * `turn_<invokeId>_handoff_<n>`.
   *
   * These ids must be unique across every invoke folded into one reducer. The
   * delivery-integrity rule and INV-BLOCK's collision-free derived ids require it: a reference host
   * folds a whole conversation into ONE Reducer, and a repeated turn id
   * re-opens a closed turn, which parks INV-TURN / INV-MSG consumers.
   * A review of the minted ids found the old per-normalizer
   * counters (`turn_openai_<n>`, `turn_handoff_<n>`) repeating across invokes.
   *
   * By default each normalizer draws a fresh `openai_<16 hex>` stem from
   * `crypto.getRandomValues`. It's drawn ONCE, outside the atomic inner
   * factory, so a `withAtomicPush` rebuild mints the SAME ids. Pass one to make
   * the output deterministic (replay, tests). A host that passes one MUST keep
   * it unique per invoke within a fold. Ids taken from the wire
   * (`turn_<response.id>`) are unaffected. This mirrors
   * the vercel facet's e900d03.
   */
  invokeId?: string;
  /**
   * The thread the host assigned this invoke to: its partition root (SPEC §8.0
   * Partition root; §1.2). It is stamped on every `turn.start` and
   * `message.start` of the invoke, nested (handoff) turns included, and never
   * placed in a `turnId` or `parentTurnId`. With no `threadId` the facet stamps
   * the fixed label `"openai"` as a facet-local placeholder, not a partition
   * root; a host that persists, routes or folds across invokes by `threadId`
   * supplies its own.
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
   * `true`: a failure's reason goes to the clients, without known forms of keys. By default they
   * get a fixed text and the code: OpenAI, a provider and the SDK write such a text for a
   * developer, and it can quote a request. Log the reason on your server. Any other value than
   * `true` or `false` throws an `UnsupportedOptionError`.
   *
   * @beta
   */
  carryErrorText?: boolean;
  /**
   * `true`: the run's turn stays open until the app says how the run ended: `{ type: OPENAI_HOST_COMPLETE,
   * result }` when it returned, a host error when it threw. `result` is the answer that the SDK has checked
   * (`stream.finalOutput`); it goes into the turn's `outcome.result`, because the SDK's stream has only its
   * text. Without a report, `flush()` closes the turn as cut off. Without this option the package closes the
   * turn after a reply that looks like the last one, and a report counts as long as the turn is open.
   *
   * @beta
   */
  hostCompletion?: boolean;
  /**
   * How many events that can't be read a very long run survives, once it is too long to be rebuilt: a whole
   * number from 0 to 16, 2 by default. Each one costs the work of a second normalizer from there on.
   *
   * @beta
   */
  spares?: number;
}

/** Eight hex characters for a call's id (FNV-1a). The run's stem keeps runs apart; this keeps two runs apart that an app gave one `invokeId`. */
function shortMark(callId: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < callId.length; i++) hash = Math.imul(hash ^ callId.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16).padStart(8, "0");
}

/** 64 random bits as 16 hex chars: the default per-invoke id stem. */
function mintInvokeNonce(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * An `Error` that the app made a host error of (`Object.assign(error, { type: "__host_error__", … })`),
 * as the plain object it stands for. Of any `Error` only its short facts are read, so its usage
 * and its guardrail are taken here. Its message can be the one that was
 * thrown, so it goes out only on request.
 */
function plainHostError(native: unknown, carryErrorText: boolean, said: ReplacedTexts): unknown {
  try {
    if (!(native instanceof Error) || Reflect.get(native, "type") !== "__host_error__") return native;
    const read = (member: string): object => {
      const value: unknown = Reflect.get(native, member);
      return value === undefined ? {} : { [member]: value };
    };
    if (!carryErrorText && typeof native.message === "string") said.add(native.message);
    return { type: "__host_error__", ...read("code"), message: carryErrorText ? native.message : REQUEST_FAILED, ...read("usage"), ...read("guardrail") };
  } catch {
    return native;
  }
}

export function createOpenaiNormalizer(options: OpenaiNormalizerOptions = {}): Normalizer {
  checkTargetRevision(options.target, ACCEPTED_REVISIONS);
  const carry = checkCarryOptions(options);
  const hostCompletion = options.hostCompletion === true;
  const { carryErrorText } = carry;
  const invokeStem = options.invokeId ?? `openai_${mintInvokeNonce()}`;
  const threadId = options.threadId ?? "openai";
  // The tools of the approvals that this run has shown: the call itself can have started in an earlier run.
  const askedTools: AskedTools = new Map();
  // The words of failures that this run has replaced: a copy of them doesn't go out either.
  const said = new ReplacedTexts();
  const inner = withAtomicPush(() => createInnerOpenaiNormalizer(invokeStem, threadId, carry, hostCompletion, options.agentName, askedTools, said), { errorMessages: carryErrorText, remember: rememberNative, ...(options.spares !== undefined ? { spares: options.spares } : {}) });
  // The tool of the result that is being read: its call can have started in an earlier run.
  let resultOf: string | undefined;
  const read = (native: unknown): unknown => {
    resultOf = undefined;
    try {
      const item: unknown = isJsonObject(native) && native.name === "tool_output" && isJsonObject(native.item) ? native.item.rawItem : undefined;
      if (isJsonObject(item) && typeof item.name === "string") resultOf = item.name;
    } catch {
      // An object that can't be read. The normalizer says so.
    }
    return plainHostError(native, carryErrorText, said);
  };
  const pass = (events: AgEvent[]): AgEvent[] => (said.size === 0 ? events : events.map((event) => withoutCopies(event, said)));
  const viewed = withToolViews({ push: (native) => pass(inner.push(read(native))), flush: () => pass(inner.flush()) }, options, () => (resultOf !== undefined ? { name: resultOf } : undefined));
  return withGrantModes(viewed, options, (toolCallId) => askedTools.get(toolCallId));
}

/**
 * The `turn.error` message of a transfer's nested turn when the handoff
 * failed (agents-core 0.22.0: the handoff's invocation failed, because
 * `onHandoff` threw or the model's handoff input was empty or did not parse,
 * and the handoff's `errorFunction` built the result). agents-core records the
 * same words on the handoff span (`runner/toolExecution.mjs:1829`); whatever
 * the host's `errorFunction` returns rides the call's `tool.done`.
 */
const HANDOFF_FAILED_MESSAGE = "Handoff invocation failed";

type AskedTools = Map<string, { name: string; serverName?: string }>;

function createInnerOpenaiNormalizer(invokeStem: string, threadId: string, carry: Readonly<Record<CarryOption, boolean>>, hostCompletion: boolean, firstAgent: string | undefined, askedTools: AskedTools, said: ReplacedTexts): Normalizer {
  const failures = failureTexts(carry.carryErrorText, said);
  const a = new RunAssembler(!hostCompletion, new RecentMap<string, string>());
  /** How much of long texts may still be read in this native: one limit for all that is carried of it. */
  let limit = readLimit();
  const noticeOptions: UnreadOptions = {
    carryOriginal: carry.carryOriginal,
    carryErrorText: carry.carryErrorText,
    keepInErrors: ["misalignment"],
    reduce: (native) => withoutKeptOut(reduceToolConfig(native), carry),
    hide: failures.toolFailures,
    // An event of the API repeats the request in these: the app's instructions, tools and settings.
    leaveOut: ["response", "instructions"],
  };
  /** The notice for something that has no place in our stream. */
  function unread(unit: UnreadNative["unit"], reason: UnreadNative["reason"], name: unknown, original: unknown): void {
    a.emitExt("openai", "unparsed", { ...unreadNotice({ unit, reason, name, original: original ?? null }, { ...noticeOptions, limit }) });
  }
  /** A part of a new kind in a tool's result. The SDK gives no sign that a tool server sent it, so it goes out like the
   *  other parts of a tool's result: as given, also a key in it. A sentence that the SDK wrote for a failure is replaced,
   *  as in a text (`text`). */
  const newKind = (part: JsonValue, text: (text: string) => string): AgBlock => ({ type: "provider-raw", vendor: "openai", raw: withTexts(part, text) });
  /** The same in a result that failed: less what is taken out of everything that this package can't read. Each part has a
   *  limit of its own, so that none is lost to another. */
  const newKindOfFailed = (part: JsonValue): AgBlock =>
    unreadBlock("openai", { unit: "part", reason: "unknown", name: isJsonObject(part) ? part.type : undefined, original: part }, { ...noticeOptions, reduce: reduceToolConfig, carryOriginal: true, leaveOut: [] });
  const filter = memberFilter(noticeOptions);
  /** An object of the API or the SDK that goes out as it is: without a member that this package doesn't know, which a
   *  notice names first. */
  function onlyKnown(kind: keyof typeof KNOWN_MEMBERS, value: JsonValue): JsonValue {
    return filtered(kind, value, KNOWN_MEMBERS[kind]);
  }
  function filtered(kind: string, value: JsonValue, members: KnownMembers): JsonValue {
    const { value: known, notices } = filter(kind, value, members, { limit });
    for (const notice of notices) a.emitExt("openai", "unparsed", { ...notice });
    return known;
  }
  /** The same for a usage's details, of which none may be left. */
  function onlyKnownCounts(details: { readonly [k: string]: JsonValue }): JsonValue | undefined {
    const known = cleanTexts(filtered("usage", details, knownCounts(details, carry.carryCost)));
    const left = isJsonObject(known) ? Object.entries(known).filter(([, v]) => !isJsonObject(v) || Object.keys(v).length > 0) : [];
    return left.length > 0 ? Object.fromEntries(left) : undefined;
  }
  const callerOf = (caller: OpenAIToolCaller | undefined): JsonValue | undefined => (caller === undefined ? undefined : onlyKnown("caller", carriedToolConfig(caller)));
  // The agent that took over, for the messages after a handoff. The SDK names it before its first
  // reply. It names the agent that began the run only on items after a reply, too late for a message.
  let speaker = firstAgent;
  // OpenAI's native stream carries no host thread id (conversationId /
  // previousResponseId are run options the host holds); with no `threadId`
  // option this facet stamps a fixed placeholder label, not a partition root
  // (SPEC §8.0 Partition root).

  // Per-response anchoring state (one open response at a time on this seam).
  let turnCounter = 0;
  let turnId: string | undefined; // current open response's turn id
  let msgId: string | undefined; // current open message id
  let responseId: string | undefined; // real response.id once known
  // One normalizer reads one run (README "Ids across invokes"), so both live as
  // long as it does. The turn of the last model reply, open or closed: the one a
  // guardrail error is about.
  let lastReplyTurnId: string | undefined;
  /** The texts of the newest reply, by item, and whether it has any. */
  const replyTexts = new Map<string, string>();
  /** The words of a refused computer call, until the next run item: the SDK repeats them in a message. */
  let refusalWords: string | undefined;
  let ownMessages = 0;
  const recordedGuardrails = new RecentSet<string>();
  let idlessReasoning = 0; // reasoning run-items with no id, for a minted one
  // Open text streams keyed by Responses item_id (textStart once per id).
  const openTextStreams = new Set<string>();
  // Reasoning-block state (reasoning from the terminal output). `openReasoning`: rs_ id → the message id its
  // block opened in (at `output_item.added{reasoning}`), awaiting its fill from
  // the terminal output; per-response (cleared by `resetResponseState`).
  // `filledReasoning`: every rs_ id whose block has been filled — normalizer-
  // lifetime, because the SDK's `reasoning_item_created` for it lands AFTER the
  // response closed and must dedupe against it (single source per rs_ id).
  const openReasoning = new Map<string, string>();
  const filledReasoning = new RecentSet<string>();
  // What of an open block's summary has gone out live, per `summary_index`.
  const liveSummary = new Map<string, Map<number, string>>();
  // Phase state (the phase read at the raw add). `pendingPhase`: message item id → the phase its raw
  // `output_item.added` announced, awaiting that item's `text.start`
  // (per-response). `carriedPhase`: item id → the phase that rode its
  // `text.start` — normalizer-lifetime, because the run-item it retires
  // `ext.openai.late-phase` against lands AFTER the response closed.
  const pendingPhase = new Map<string, string>();
  const unnamedPhase = new Map<unknown, string>(); // of a message without an id, by its place in the reply
  const carriedPhase = new RecentMap<string, string>();
  // The first-class phase (draft.4): text stream ids whose `text.start` already set the
  // first-class `phase:"interim"` (so no `*.end` repeats it), and per-stream
  // `text.end` fields learned for a round close that is STASHED (deferred until
  // its tool results land) — consumed by `emitRoundClose`.
  const interimAtStart = new RecentSet<string>();
  const stashedEndFields = new RecentMap<string, { phase?: string; providerMetadata?: AgProviderMeta; citations?: AgCitation[] }>();
  // Message items whose url citations came with the terminal output, so the run-item,
  // which lands after it, does not carry them again.
  const citedItems = new RecentSet<string>();
  // O1 (fold/flush option 1): callId → the askId of the `hitl.ask{approval}`
  // emitted for it. A deferred round whose still-pending call has one flushes
  // as `paused` naming that ask (INV-FLUSH (2)).
  const askedApprovals = new Map<string, string>();
  // Every ask of this run by its id, and the open ones that the host reported.
  const askIds = new Set<string>();
  const askedFor = new Map<string, string>(); // what the stream asked for, by the call and its pause
  /** The provider's id of the newest reply: the pause in which a request stands. The SDK's saved run has the same one. */
  let replyId: unknown;
  const refusedCalls = new Set<string>(); // reported by the host, until their result comes
  let hostAsks: AgPausedAsk[] = [];
  /** The calls that the app has named, each by its id, as run by its client ({@link OPENAI_HOST_CLIENT_CALL}). A second call
   *  that the provider gives the same id has another one here, so the name is not for it. */
  const clientCalls = new Set<string>();
  /** Those of them that the SDK has stopped for: nobody is asked, and the client's result ends them. */
  const leftToClient = new Set<string>();
  /** What the card of a call was made of, by the call's id, until the call has its result: until then the SDK can ask about it. */
  const shown = new Map<string, unknown>();
  /** The calls that the SDK asks about with other arguments than their card has. */
  const askedOtherwise = new Set<string>();
  const warnings = new Map<string, unknown>(); // by the id of a call: what OpenAI warned of
  /** Whichever item of a call has the warning, the call and each question about it get it, the newest one if there are
   *  several. A question that went out before has it in the turn's close. */
  function noteWarning(callId: string, rawItem: unknown): void {
    const found = warningsOn(rawItem);
    if (found !== undefined) changeWarning(callId, () => warnings.set(callId, found));
  }
  /** What a yes lets run has to stand on the card. Where the SDK's request has something else, the question says so. */
  function compareWithCard(callId: string, rawItem: unknown): void {
    if (shown.has(callId) && !sameArguments(givenTo(rawItem), shown.get(callId))) changeWarning(callId, () => askedOtherwise.add(callId));
  }
  function changeWarning(callId: string, change: () => void): void {
    const before = warningFor(callId);
    change();
    // The app's own words stay, and an older warning after them goes.
    const own = (message: string | undefined): string | undefined => (before !== undefined && message?.endsWith(before) === true ? message.slice(0, -before.length).trimEnd() : message);
    hostAsks = hostAsks.map((ask) => (ask.toolCallId === callId ? { ...ask, ...withWarning(own(ask.message), warningFor(callId)) } : ask));
  }
  function warningFor(callId: string): string | undefined {
    const isClients = clientCalls.has(callId);
    const own = warningText(warnings.get(callId), isClients);
    if (!askedOtherwise.has(callId)) return own;
    const other = warningText(hidesArguments, isClients);
    return own === undefined || own === other ? other : `${own}\n${other}`;
  }
  // Both by the ask id, with the number of the turn: a question that still waits can be reported again in the next one.
  // The handoff round release (§8.0 item 14): function calls
  // started from the raw stream (`tool.start` this invoke) that no run-item has
  // yet named, with their names. A run-item names a call when its `rawItem`
  // carries that call's `callId`, whatever the run-item's name. Also the calls
  // released at a handoff, mapped to the round they were released from.
  const awaitingRunItem = new Map<string, string>();
  const droppedCalls = new Map<string, string>(); // ids of calls: kept until the run ends

  /** The `callId` a run-item's `rawItem` carries, if any (the handoff round release). */
  function runItemCallId(item: unknown): string | undefined {
    if (typeof item !== "object" || item === null || !("rawItem" in item)) return undefined;
    const raw = item.rawItem;
    if (typeof raw !== "object" || raw === null || !("callId" in raw)) return undefined;
    const callId = raw.callId;
    return typeof callId === "string" ? callId : undefined;
  }
  // Close-once guard: the SDK emits `response.completed` TWICE per response. Once a
  // response.id (or a synthesized turnId) has been closed, any further terminal event
  // for it is a no-op — it must NOT reopen a fresh message/turn.
  const closedResponses = new RecentSet<string>();

  // Task 3 (audit M48 review, Finding 1) — handoff-bracket state. Every
  // run-item event on this seam arrives AFTER its owning round's
  // `response.completed` on the real wire (M22 late-citations / Task 4b
  // late-tool-result precedent — verified against @openai/agents-core
  // 0.2.1's `run.mjs`/`runImplementation.mjs`: `streamStepItemsToRunResult`
  // streams `processedResponse.newItems` — which includes the
  // `handoff_call_item` — only AFTER the raw-event loop for that round
  // completes, and the `handoff_output_item` from `executeHandoffCalls`
  // streams later still, before the NEXT round's `response.created`). So by
  // the time either `handoff_requested` or `handoff_occurred` lands, the
  // per-response `turnId` var above has already been reset to `undefined` by
  // `resetResponseState()` — this facet needs a tracker that SURVIVES that
  // reset to resolve "the round that requested the handoff" as the subagent
  // bracket's `parentTurnId`. Set once per genuinely-new round in
  // `ensureResponseOpen()`; never cleared on close (deliberately — that's
  // the whole point). Intermediate response rounds after a handoff continue
  // opening their OWN top-level turns from their own `response.id` (openai's
  // turn model) — the subagent pair BRACKETS the transfer, it does not
  // re-parent later rounds to it.
  let lastTopLevelTurnId: string | undefined;
  // Per-invoke ordinal for the synthetic subagent turnId (`turn_handoff_<n>`).
  let handoffOrdinal = 0;
  // Per-invoke ordinal for a derived id (INV-BLOCK, SPEC:767) when a native
  // item carries no id the facet can key on.
  let derivedOrdinal = 0;
  // Open handoff brackets, keyed by the transfer call's callId (paired turnId
  // + the SAME parentTurnId `subagentStart` used — `subagentDone` must replay
  // it verbatim, mirroring the claude-agent-sdk facet's paired start/done
  // convention). Matched by callId,
  // not FIFO, because agents-core <=0.8.0 opens a bracket for EVERY transfer
  // the model calls but runs only the first: a bracket closes at
  // `handoff_occurred` for its own call, or at that call's `tool_output` (the
  // handoff did not complete: ignored up to 0.8.0, failed from 0.22.0).
  const openHandoffs: { turnId: string; parentTurnId: string; callId: string }[] = [];

  /** Remove and return the open bracket for `callId`, if any. */
  function takeOpenHandoff(callId: string): { turnId: string; parentTurnId: string; callId: string } | undefined {
    const i = openHandoffs.findIndex((h) => h.callId === callId);
    if (i === -1) return undefined;
    const open = openHandoffs[i];
    openHandoffs.splice(i, 1);
    return open;
  }

  // Per-instance tool state (T5b — replaces the module-level statics for the factory path).
  // fc_… item id → model call_id correlation, populated by response.output_item.added
  // (the AUTHORITATIVE tool-start source per the canonical model, A1).
  const instanceCallIdByItemId = new RecentMap<string, string>();
  // Accumulated function_call_arguments.delta fragments, keyed by fc_ item id.
  // The engine accumulates for downstream use; `.done.arguments` carries the full
  // string so argBuffers is primarily for the fallback path.
  const instanceArgBuffers = new Map<string, string>();

  // Refusal tracking (T5c). Set when a refusal event streams, or when a
  // `message_output_created` run-item carries a `refusal` content part BEFORE
  // its response's terminal event (a synthetic order); the terminal arm also
  // reads the refusal from its own `response.output` (`terminalHasRefusal`),
  // which is the live order: the run-item lands after the close. Cleared on
  // every response close and at every `response.created`, so a late run-item's
  // refusal never reaches the next round.
  let pendingRefusal = false;
  // Whether the newest reply ends in a refusal alone: if the app then reports the SDK's error, the turn closes as refused.
  let refusedAlone = false;

  // Refusal text (SPEC §8.0 graceful degradation: a native event the
  // normalizer can map is never dropped silently). A `refusal` content part's
  // text is a `text` block in the round's message, id `<item id>:refusal` (the
  // same item can also carry an `output_text` part, whose block id is the item
  // id), its `text.start` carrying `providerMetadata.type: "refusal"`, the
  // part's own wire discriminant and the marker a replay reads to send a
  // refusal part back, beside the item's `phase` marker as an output_text
  // block carries it. ONE source per round:
  //  - the raw `response.refusal.delta` / `.done` events, when any arrived;
  //  - else the refusal part itself, from whichever comes first of the
  //    terminal output (read before the round closes) and a
  //    `message_output_created` run-item that lands while the round is open.
  //    A run-item that lands after the close, with no copy emitted, rides
  //    `ext.openai.late-message` (the message is sealed).
  // The source is chosen per round, not matched per item id: a run-item's ids
  // can be a different id space from the raw `item_id`s (the OpenRouter
  // surface mints `msg_tmp_` run-item ids), where an id match would copy the
  // text twice.
  // `openRefusalBlocks`: this response's refusal blocks not yet ended;
  // `refusalBlocks`: every refusal block this response opened (a repeated
  // `.done` never reopens one); `refusalTextEmitted`: the round has its
  // refusal text, cleared at `response.created` only, because the run-item
  // that reads it lands after the round closed. `refusalCarriedPhase`: item id
  // → the phase marker its refusal block carried (normalizer-lifetime, like
  // `carriedPhase`, which stays the output_text blocks' own record).
  const openRefusalBlocks = new Set<string>();
  const refusalBlocks = new Set<string>();
  let refusalTextEmitted = false;
  const refusalCarriedPhase = new RecentMap<string, string>();

  /** The item's vendor phase marker for a refusal block's `text.start`: the one
   *  announced at `output_item.added`, else the one an output_text block of the
   *  same item already carried. */
  function refusalItemPhase(itemId: string): string | undefined {
    return pendingPhase.get(itemId) ?? carriedPhase.get(itemId);
  }

  /** A refusal block id not yet used this response, for the whole-part sources
   *  (an id-less item keys on the message id). */
  function freshRefusalBlockId(itemId: string | undefined, mId: string): string {
    const base = `${itemId ?? mId}:refusal`;
    let id = base;
    for (let k = 2; refusalBlocks.has(id); k++) id = `${base}:${k}`;
    return id;
  }

  /** Open refusal block `blockId` in message `mId`. The phase marker rides
   *  `text.start` as on an output_text block (the first-class `phase:"interim"`
   *  for "commentary"), and is recorded as carried for the late run-item. */
  function openRefusalBlock(blockId: string, mId: string, phase: string | undefined, itemId: string | undefined): void {
    const startMeta = openaiProviderMeta({ phase, type: "refusal" });
    const interim = interimPhase(phase);
    a.textStart(blockId, mId, {
      role: "assistant",
      ...(startMeta !== undefined ? { providerMetadata: startMeta } : {}),
      ...(interim !== undefined ? { phase: interim } : {}),
    });
    if (phase !== undefined && itemId !== undefined) refusalCarriedPhase.set(itemId, phase);
    openRefusalBlocks.add(blockId);
    refusalBlocks.add(blockId);
    refusalTextEmitted = true;
  }

  /** A whole refusal part as one block: start, the text as one delta (none for
   *  an empty text), end. */
  function emitWholeRefusal(blockId: string, mId: string, text: string, phase: string | undefined, itemId: string | undefined): void {
    openRefusalBlock(blockId, mId, phase, itemId);
    if (text.length > 0) a.textDelta(blockId, mId, text, { cumulative: false });
    a.textEnd(blockId, mId);
    openRefusalBlocks.delete(blockId);
  }

  /** End every refusal block the stream left open (no `.done` before the close). */
  function endOpenRefusalBlocks(mId: string): void {
    for (const blockId of openRefusalBlocks) a.textEnd(blockId, mId);
    openRefusalBlocks.clear();
  }

  // ── Task 4b: defer a round's close past its pending tool results ───────────
  // (SPEC §5.0 INV-MSG). On the real wire, the `tool_output` run-item arrives
  // AFTER `response.completed` — closing at native-close time would put a later
  // `tool.done` on an already-sealed message / closed turn, which `reduce()`
  // correctly parks (resync). Per-turn pending set: toolCallIds that have had
  // `tool.start` emitted but no `tool.done` yet.
  const pendingToolsByTurn = new Map<string, Set<string>>();
  // toolCallId → the turnId it started under. `tool_output` may land after this
  // response's local `turnId` var has been reset (resetResponseState runs at
  // native-close time regardless of deferral) and/or after a NEW round has
  // opened, so the engine's #lastTurn backfill could misattribute a late result
  // to the wrong turn without this explicit map.
  const turnIdByToolCallId = new Map<string, string>();

  /**
   * Register `callId` as pending a `tool.done` under the CURRENT open turn
   * (Task 4b). Shared by the raw `response.output_item.added` function_call
   * path and the built-in Shell/Apply-Patch `tool_called` synthesis path
   * (the 2026-07-03 SDK-bump adaptation) — both start a call
   * whose result arrives via a LATER `tool_output` run-item. No-ops if no turn
   * is open (defensive; every caller already calls `ensureResponseOpen()` first).
   */
  function registerPendingTool(callId: string): void {
    registerPendingToolFor(turnId, callId);
  }

  /** Register `callId` as pending a `tool.done` under round `tid`. */
  function registerPendingToolFor(tid: string | undefined, callId: string): void {
    if (tid === undefined) return;
    let pending = pendingToolsByTurn.get(tid);
    if (pending === undefined) {
      pending = new Set<string>();
      pendingToolsByTurn.set(tid, pending);
    }
    pending.add(callId);
    turnIdByToolCallId.set(callId, tid);
  }

  // ── Built-in round attach ───────────────────────────────────────────────────
  // (A round is one reply of the model. The run's one turn is run-turn.ts.)
  // agents-core streams a response's built-in call run-items (`tool_called`,
  // `tool_search_called`) after its `response.completed`, so the round has
  // already reached its terminal when they land. A round whose terminal
  // `response.output` lists a built-in call (see BUILTIN_OUTPUT_ITEM_TYPES)
  // defers its close as §8.0 item 14 defers a round for its pending tool
  // results, and each late run-item attaches to THAT round's message. The
  // message ends:
  //  - when every listed call has its run-item and every pending result has
  //    landed (`maybeReleaseRound`);
  //  - at the next `response.created`, when the round still waits only on
  //    listed calls whose run-item never streamed (agents-core can suppress
  //    one); those calls stop being the round's;
  //  - at flush, per INV-FLUSH (2).
  // A listed `mcp_approval_request` becomes a pending call of its round when
  // its `tool_called` lands, and its answer (`mcp_approval_response`) closes
  // it; with no answer, the round flushes paused naming its ask (INV-FLUSH
  // (2)). `listedBuiltinsByTurn`: round → listed item ids still waiting.
  // `builtinTurnByItemId`: listed item id → its round.
  // `seenBuiltinItemIds`: built-in items whose run-item already landed (one
  // that lands before its terminal, a synthetic order), so the terminal never
  // lists them. Of one reply only.
  const listedBuiltinsByTurn = new Map<string, Set<string>>();
  const builtinTurnByItemId = new RecentMap<string, string>();
  let seenBuiltinItemIds = new RecentSet<string>();
  // Approval requests an `mcp_approval_response` has closed in this invoke.
  const answeredRequests = new Set<string>(); // ids of calls: kept until the run ends
  const listedRequests = new RecentSet<string>(); // approval requests that a reply's end has listed

  /** List round `tid`'s built-in calls (those whose run-item has not landed). */
  /** List round `tid`'s built-in calls whose run-item has not landed. When
   *  it lists any, the round's `message` items are listed too, so their
   *  `message_output_created` (and the citations it carries) lands while the
   *  round's close is still deferred. */
  function listBuiltins(tid: string, items: readonly TerminalBuiltinItem[], messageIds: readonly string[]): string[] {
    const ids: string[] = [];
    for (const item of items) {
      if (seenBuiltinItemIds.has(item.id)) continue;
      ids.push(item.id);
      if (item.type === "mcp_approval_request") listedRequests.add(item.id);
      builtinTurnByItemId.set(item.id, tid);
    }
    if (ids.length === 0) return ids;
    for (const id of messageIds) {
      if (seenBuiltinItemIds.has(id)) continue;
      ids.push(id);
      builtinTurnByItemId.set(id, tid);
    }
    listedBuiltinsByTurn.set(tid, new Set(ids));
    return ids;
  }

  /** The stashed round a late built-in run-item belongs to: the round whose
   *  terminal listed `key`, else, when no response is open, the invoke's last
   *  round if its close is still stashed (a run-item its terminal did not
   *  list). Undefined when neither holds. */
  function lateBuiltinRound(key: string | undefined): { tid: string; mId: string } | undefined {
    const listedTid = key !== undefined ? builtinTurnByItemId.get(key) : undefined;
    const tid = listedTid ?? (turnId === undefined ? lastTopLevelTurnId : undefined);
    if (tid === undefined) return undefined;
    const stashed = stashedCloseByTurn.get(tid);
    return stashed !== undefined ? { tid, mId: stashed.msgId } : undefined;
  }

  /** The listed item `key` has what it waited for: drop it, and release its
   *  round if nothing else keeps the round open. */
  function drainListedBuiltin(key: string | undefined): void {
    if (key === undefined) return;
    const tid = builtinTurnByItemId.get(key);
    if (tid === undefined) return;
    const listed = listedBuiltinsByTurn.get(tid);
    if (listed === undefined || !listed.delete(key)) return;
    maybeReleaseRound(tid);
  }

  const waitsForCall = (tid: string): boolean => (pendingToolsByTurn.get(tid)?.size ?? 0) > 0;
  const waitsForResult = (tid: string): boolean => waitsForCall(tid) || (listedBuiltinsByTurn.get(tid)?.size ?? 0) > 0;

  /** Release round `tid`'s stashed close when no pending result and no listed
   *  built-in call keeps it open. */
  function maybeReleaseRound(tid: string): void {
    const stashed = stashedCloseByTurn.get(tid);
    if (stashed === undefined || waitsForResult(tid)) return;
    stashedCloseByTurn.delete(tid);
    listedBuiltinsByTurn.delete(tid);
    emitRoundClose(tid, stashed.msgId, stashed.openTextStreamIds, stashed.fields);
  }

  /** At a new `response.created`: every round still waiting on listed calls
   *  whose run-item never streamed stops waiting on them, and is released if
   *  no pending result keeps it open. `isReport`: the app says that the run has returned. The SDK streams each approval
   *  request before it returns, so one that has not come yet shows that the report is too early, and is waited for. */
  function releaseListedAtNextResponse(isReport = false): void {
    if (!isReport) seenBuiltinItemIds = new RecentSet<string>();
    for (const [tid, listed] of [...listedBuiltinsByTurn]) {
      for (const id of [...listed]) if (!isReport || !listedRequests.has(id)) listed.delete(id);
      if (listed.size > 0) continue;
      listedBuiltinsByTurn.delete(tid);
      maybeReleaseRound(tid);
    }
  }
  // A round's close is MORE than `closeTurnDone`: `reduce()`'s message.end
  // handler (SPEC §5.0 INV-MSG, same enforcement commit) clears the message's
  // open-pointer UNCONDITIONALLY — independent of turn state — so a `tool.done`
  // landing after `message.end` resync-parks just as surely as one landing
  // after `turn.done`. Deferring `turn.done` alone is NOT sufficient: closing
  // the message must be deferred too, or the late `tool.done` has nowhere live
  // to attach. So the stash captures everything `endOpenStreamsAndCloseMessage`
  // + `closeTurnDone` need — captured because `resetResponseState()` (which
  // always runs at native-close time, deferred or not) clears the local
  // `msgId`/`openTextStreams` vars before the drain can replay them.
  interface StashedRoundClose {
    msgId: string;
    openTextStreamIds: string[];
    fields: TurnDoneFields;
  }
  // Stashed close for a turn whose pending set was non-empty at close time,
  // keyed by turnId. Consumed the moment its pending set drains (emitted right
  // after the draining `tool.done`, same push() batch), or by `flush()`
  // verbatim if the result never arrives (the round genuinely completed — a
  // missing tool result must not swallow the close).
  const stashedCloseByTurn = new Map<string, StashedRoundClose>();

  /**
   * End open text streams + close the message + closeTurnDone for `tid`, using
   * whichever values are live right now (immediate path) or were captured at
   * defer time (drain path) — same three calls either way.
   */
  /** Is `streamId`'s text.end still pending in a STASHED round close
   *  (a deferred tool round), i.e. not yet emitted? */
  function isStashedTextStream(streamId: string): boolean {
    for (const stashed of stashedCloseByTurn.values()) {
      if (stashed.openTextStreamIds.includes(streamId)) return true;
    }
    return false;
  }

  function endStashedTextStreams(mId: string, textStreamIds: readonly string[]): void {
    for (const streamId of textStreamIds) {
      // Citations and a phase learned while this close sat stashed ride its
      // text.end, in the live path's field order.
      const f = stashedEndFields.get(streamId);
      stashedEndFields.delete(streamId);
      a.textEnd(
        streamId,
        mId,
        f === undefined
          ? undefined
          : {
              ...(f.citations !== undefined ? { citations: f.citations } : {}),
              ...(f.providerMetadata !== undefined ? { providerMetadata: f.providerMetadata } : {}),
              ...(f.phase !== undefined ? { phase: f.phase } : {}),
            },
      );
    }
  }

  /**
   * The url citations of a terminal event's message items, for the `text.end` of their
   * text, which the round's close sends. The run-item that also carries them lands after
   * the close, where the text block has ended.
   */
  function noteTerminalCitations(output: JsonValue | undefined): void {
    for (const member of Array.isArray(output) ? output : []) {
      if (!isJsonObject(member) || member.type !== "message" || !Array.isArray(member.content)) continue;
      const id = member.id;
      if (typeof id !== "string" || !openTextStreams.has(id)) continue;
      // The item's text parts share one block, so a later part's offsets are moved
      // behind the text before it.
      const citations: AgCitation[] = [];
      let before = 0;
      for (const part of member.content) {
        if (!isJsonObject(part) || part.type !== "output_text" || typeof part.text !== "string") continue;
        citations.push(...(splitAnnotations(partAnnotations(part), part.text, before).citations ?? []));
        before += part.text.length;
      }
      if (citations.length === 0) continue;
      stashedEndFields.set(id, { ...stashedEndFields.get(id), citations });
      citedItems.add(id);
    }
  }

  function emitRoundClose(tid: string, mId: string, textStreamIds: readonly string[], fields: TurnDoneFields): void {
    endStashedTextStreams(mId, textStreamIds);
    a.closeMessage(mId, fields.usage);
    if (fields.outcome.type !== "success") sealReplies();
    a.closeTurnDone(tid, fields);
  }

  /** The questions that are open now: of calls without a result, and those the app has reported. */
  function openAsks(): AgPausedAsk[] {
    const asks: AgPausedAsk[] = [];
    for (const tid of stashedCloseByTurn.keys()) {
      for (const callId of pendingToolsByTurn.get(tid) ?? []) {
        const askId = askedApprovals.get(callId);
        if (askId === undefined) continue;
        // What the app has asked itself stays as it asked it: its kind, its words and its form.
        asks.push(hostAsks.find((ask) => ask.askId === askId) ?? { askId, kind: "approval", toolCallId: callId, ...withWarning(undefined, warningFor(callId)) });
      }
    }
    return [...asks, ...hostAsks.filter(({ askId }) => !asks.some((ask) => ask.askId === askId))];
  }

  /**
   * Ends what is open of the run at the end of the stream, or ahead of what the app reports (INV-FLUSH):
   * a handoff in progress first, then each message, with its reply's usage. The turn closes as paused while
   * a question is open, and with the close of a cut reply that waited for its call. Otherwise it stays open:
   * nothing here closes it as a success.
   */
  function releaseAll(): void {
    const held = releaseReplies();
    if (held !== undefined) a.closeRun(held);
  }

  /** The same, but the close of the cut or blocked reply is given back and the turn stays open for it. */
  function releaseReplies(forClient?: { asks: AgPausedAsk[]; openCalls: { toolCallId: string }[] }): TurnDoneFields | undefined {
    for (const open of openHandoffs.splice(0).reverse()) a.emit({ type: "turn.abort", turnId: open.turnId, reason: "stream-truncated" });
    const asks = forClient?.asks ?? openAsks();
    const openCalls = forClient?.openCalls ?? [];
    const failed = sealReplies();
    hostAsks = [];
    const isPaused = asks.length > 0 || forClient !== undefined;
    if (!isPaused && failed === undefined) return undefined;
    if (turnId !== undefined) closeResponse();
    if (!isPaused) return failed;
    // A turn that waits is not one that has finished: only a reason other than a normal end stays.
    const { finishReason: last, finishReasonRaw: raw, ...rest } = a.lastDone ?? {};
    const isNormal = last === undefined || last === "stop" || last === "tool_call" || (last === "unknown" && raw === undefined);
    a.closeRun({ ...rest, outcome: { type: "paused", asks, ...(openCalls.length > 0 ? { openCalls } : {}) }, ...(isNormal ? { finishReason: "paused" } : { finishReason: last, ...(raw !== undefined ? { finishReasonRaw: raw } : {}) }) });
    return undefined;
  }

  /** Ends the message of each reply that waits for results. Returns the close of one that was cut. */
  function sealReplies(): TurnDoneFields | undefined {
    let failed: TurnDoneFields | undefined;
    for (const [tid, stashed] of [...stashedCloseByTurn]) {
      endStashedTextStreams(stashed.msgId, stashed.openTextStreamIds);
      a.closeMessage(stashed.msgId, stashed.fields.usage);
      a.sealReply(tid, stashed.fields);
      if (stashed.fields.outcome.type !== "success") failed = stashed.fields;
    }
    stashedCloseByTurn.clear();
    listedBuiltinsByTurn.clear();
    return failed;
  }

  /** The calls of the run that wait for the client's result, without those that a question names. */
  function callsLeft(asks: readonly AgPausedAsk[]): { toolCallId: string }[] {
    const all = [...stashedCloseByTurn.keys()].flatMap((tid) => [...(pendingToolsByTurn.get(tid) ?? [])]);
    return all.filter((id) => leftToClient.has(id) && !asks.some((ask) => ask.toolCallId === id)).map((toolCallId) => ({ toolCallId }));
  }

  /** The run has returned and waits for its client alone, or for a person too. Whether that closed the turn. */
  function closeForClient(): boolean {
    const asks = openAsks();
    const openCalls = callsLeft(asks);
    if (openCalls.length === 0) return false;
    const pending = [...stashedCloseByTurn.keys()].flatMap((tid) => [...(pendingToolsByTurn.get(tid) ?? [])]);
    if (openHandoffs.length > 0 || msgId !== undefined || pending.some((id) => !leftToClient.has(id) && !askedApprovals.has(id))) return false;
    releaseReplies({ asks, openCalls });
    return true;
  }

  /** Whether the host has said that it refused this call ({@link OPENAI_HOST_DENIED}). A call that ran was not. */
  function hostRefused(toolCallId: string, executionStatus: string | undefined): boolean {
    return refusedCalls.delete(toolCallId) && executionStatus === undefined;
  }

  /** Nobody is asked: one sign, with nothing of the question in it (SPEC §8.0 host obligation 12). */
  function notAsked(reason: "malformed" | "unplaced", name: string = OPENAI_HOST_ASK): void {
    a.emitExt("openai", "unparsed", unreadNotice({ unit: "event", reason, name }, { carryOriginal: false, carryErrorText: false }));
  }

  /** The open turn is that of a question which belongs to no run. */
  let isOwnTurn = false;
  let ownTurns = 0;
  let askTurns = 0;
  /** Closes it: what comes next is of another turn. */
  function closeOwnTurn(): void {
    if (!isOwnTurn) return;
    isOwnTurn = false;
    const asks = hostAsks.splice(0);
    returned = undefined; // a word on the end that came before this is none on the next run
    a.closeRun(asks.length > 0 ? { outcome: { type: "paused", asks }, finishReason: "paused" } : { outcome: { type: "success" }, finishReason: "unknown" });
  }

  /** A question that the host reports ({@link OPENAI_HOST_ASK}), on the turn that is open, else on one of its own. That
   *  turn is the run's only for a question that the run waits in (`duringRun`), and only while no turn of a run has closed:
   *  later, nobody can tell it from a late question of the run before. */
  function driveHostAsk(event: OpenAIHostAsk): void {
    const parsed = AgPausedAsk.safeParse(event.ask);
    if (!parsed.success) return notAsked("malformed");
    const own = publicAsk(parsed.data);
    const ask: AgPausedAsk = own.toolCallId === undefined ? own : { ...own, ...withWarning(own.message, warningFor(own.toolCallId)) };
    const isOver = ask.toolCallId !== undefined && hasLanded(ask.toolCallId);
    // The SDK's own request for a call that is the client's: `openAsks()` of the converter has it too.
    if (ask.kind === "approval" && ask.toolCallId !== undefined && leftToClient.has(ask.toolCallId)) return;
    // An app that makes the id by hand, as earlier versions told it: the stream has asked for this call under its full id.
    const isShown = ask.toolCallId !== undefined && ask.askId === `approval_${ask.toolCallId}` && askedApprovals.has(ask.toolCallId);
    if (askIds.has(ask.askId) || isShown || isOver || stopped || a.hasFailed) return notAsked("unplaced");
    askIds.add(ask.askId);
    const isOfRun = ask.duringRun === true && (isOwnTurn || a.openRun === undefined) && a.turns === ownTurns;
    if (isOfRun) closeOwnTurn();
    if (a.openRun === undefined) {
      // A count of its own: a question changes no id of the run after it.
      a.openTurn(`turn_${invokeStem}_ask_${++askTurns}`, threadId);
      isOwnTurn = !isOfRun;
      if (isOwnTurn) ownTurns++;
    }
    hostAsks.push(ask);
    a.waitsForPerson();
    if (a.openRun !== undefined) a.emit({ type: "hitl.ask", ...ask, turnId: a.openRun });
  }


  /**
   * Close the round now, unless `tid`'s pending-tool set is non-empty — in
   * which case stash everything the close needs (message id, dangling text
   * stream ids, turn.done fields) for the `tool_output` handler (or `flush()`)
   * to replay later. `closeTurnError` paths never call this (they close
   * immediately via `endOpenStreamsAndCloseMessage` — an errored round's
   * pending results are moot, by design).
   */
  function finishOrDeferRound(
    tid: string,
    mId: string,
    textStreamIds: readonly string[],
    fields: TurnDoneFields,
    listing: { builtins: readonly TerminalBuiltinItem[]; messageIds: readonly string[] } = { builtins: [], messageIds: [] },
  ): void {
    const listed = listBuiltins(tid, listing.builtins, listing.messageIds);
    if (waitsForResult(tid) || listed.length > 0) {
      stashedCloseByTurn.set(tid, { msgId: mId, openTextStreamIds: [...textStreamIds], fields });
      return;
    }
    emitRoundClose(tid, mId, textStreamIds, fields);
  }

  /**
   * Open the turn + message exactly once per response. Uses the real `response.id`
   * (`turn_<id>`) when known; synthesizes a stable id only if `response.created` was
   * somehow absent (defensive — the spike confirms the id is always present at start).
   * Returns the close-once key (the real response.id, else the synthesized turnId),
   * or `undefined` when the response has already been closed (caller must no-op).
   * `model` (the per-message model) rides `message.start.model` — only the authoritative
   * `response.created` open passes it; a defensive open never invents one.
   */
  function ensureResponseOpen(respId?: string, model?: string): string | undefined {
    const key = openResponse(respId, model);
    if (key !== undefined) lastReplyTurnId = turnId;
    return key;
  }

  function openResponse(respId?: string, model?: string): string | undefined {
    // Already closed → never reopen (the duplicate `response.completed` lands here).
    if (respId !== undefined && closedResponses.has(respId)) return undefined;
    if (turnId !== undefined) {
      // Backfill the real id if it arrives after a defensive synthesized open.
      if (respId !== undefined && responseId === undefined) responseId = respId;
      // A resumed invoke's turn (`openTurnForLeadingResult`) opens with no
      // assistant message: the resumed response opens it here, AFTER the
      // leading tool result's own message, so the fold stays chronological.
      if (msgId === undefined) {
        msgId = `msg_${turnId}`;
        a.beginReply(turnId);
        a.openMessage({ id: msgId, role: "assistant", turnId, threadId, ...(speaker !== undefined ? { agentName: speaker } : {}), ...(model !== undefined ? { model } : {}) });
      }
      return responseId ?? turnId;
    }
    replyTexts.clear();
    responseId = respId;
    turnId = respId !== undefined ? `turn_${respId}` : `turn_${invokeStem}_${++turnCounter}`;
    msgId = `msg_${turnId}`;
    // Task 3 (audit M48 review, Finding 1): survives resetResponseState() —
    // see the closure-state doc above.
    lastTopLevelTurnId = turnId;
    a.openTurn(turnId, threadId);
    a.beginReply(turnId);
    a.openMessage({ id: msgId, role: "assistant", turnId, threadId, ...(speaker !== undefined ? { agentName: speaker } : {}), ...(model !== undefined ? { model } : {}) });
    return responseId ?? turnId;
  }

  /**
   * INV-TURN (SPEC:743) for a RESUMED invoke — the c20 ruling, A.6
   * (openai): when a tool result's round is unknown to this invoke
   * (`resolvePendingTurnId` misses) and no response is open, the result is the
   * resumed stream's LEADING event (the live approval-resume capture,
   * 2026-09-24: after `RunState.fromString` + approve/reject, the approved or
   * rejected call's `tool_output` arrives before any `response.created`). Open a
   * turn for it — `turn_<stem>_c<mark of callId>`: the stem is the invoke's own, so two resumed invokes of
   * one conversation have their own, and it is never a leg-1 `turn_resp_*` id (INV-XINV) — and land the result as its OWN role:"tool"
   * message (`messageId: "<turnId>:<callId>:result"`). The resumed model response then
   * opens its assistant message in this same turn (`ensureResponseOpen`) and its
   * response.completed closes it. Returns the toolDone fields, or `undefined`
   * when the result joins a known round or an open response (unchanged).
   */
  function openTurnForLeadingResult(callId: string): { turnId: string; messageId: string } | undefined {
    if (turnId === undefined) {
      const opened = `turn_${invokeStem}_c${shortMark(callId)}`;
      turnId = opened;
      lastTopLevelTurnId = opened;
      a.openTurn(opened, threadId);
      return { turnId: opened, messageId: `${opened}:${callId}:result` };
    }
    // Approve-all (pinned 2026-09-24): the resuming invoke can
    // replay SEVERAL results before its response. While the resume turn is
    // open with no assistant message yet (turnId set, msgId unset — a state
    // only this helper creates), each further result joins THAT turn as its
    // own role:"tool" message; no second turn opens.
    if (msgId === undefined) return { turnId, messageId: `${turnId}:${callId}:result` };
    return undefined;
  }

  /**
   * The owner of a tool result whose call has no `tool.start` in this invoke
   * (SPEC §5.0 INV-XINV): the leading-result turn when no response is open
   * (`openTurnForLeadingResult`), else the open turn, with the result in its
   * own role:"tool" message, `"<turnId>:<callId>:result"`, the id the leading arm
   * derives. A result carrying no `messageId` would land inside the open
   * assistant message. Undefined only while no turn is open, which
   * `openTurnForLeadingResult` never leaves.
   */
  function unmatchedResultOwner(callId: string): { turnId: string; messageId: string } | undefined {
    const leading = openTurnForLeadingResult(callId);
    if (leading !== undefined) return leading;
    return turnId !== undefined ? { turnId, messageId: `${turnId}:${callId}:result` } : undefined;
  }

  /** The misalignment notice (SPEC §13.10, §8.0 item 33; see the `response.failed` arm). */
  function emitMisalignmentNotice(
    responseIdForNotice: string,
    tid: string,
    misalignment: { readonly [k: string]: JsonValue },
    errorMessage: string | undefined,
  ): void {
    const noticeId = `notice_misalignment_${responseIdForNotice}`;
    const textId = `${noticeId}_text`;
    const explanation = misalignment.detailed_explanation;
    // With no explanation for the user, what stands here is about the failure.
    const text = typeof explanation === "string" && explanation.length > 0 ? publicErrorText(explanation) : errorMessage === undefined ? "" : failures.request(errorMessage, undefined).message;
    // Ahead of the notice, so that a client knows of a new member when it reads it.
    const notice = cleanTexts(onlyKnown("misalignment", carriedToolConfig(misalignment)));
    a.openMessage({ id: noticeId, role: "notice", noticeSource: "adapter", turnId: tid, threadId });
    a.emit({
      type: "text.start",
      id: textId,
      messageId: noticeId,
      // The whole object, not core's list for errors: it is a notice for the user, and SPEC §10
      // item 53 (d) asks for it as OpenAI gave it. Only known forms of keys leave its texts.
      _meta: AgMeta.parse({ "openai/misalignment": notice }),
    });
    if (text.length > 0) a.textDelta(textId, noticeId, text);
    a.textEnd(textId, noticeId);
    a.closeMessage(noticeId);
  }

  /** Reset per-response state after a close. Marks the response closed (close-once). */
  function resetResponseState(): void {
    const key = responseId ?? turnId;
    if (key !== undefined) closedResponses.add(key);
    openTextStreams.clear();
    // An rs_ block opened but never filled (e.g. `response.failed`) stays
    // as the spec's own unsealed-block outcome (INV-FLUSH (3)); forget it so a
    // late run-item for it takes the existing `late-reasoning` degrade.
    openReasoning.clear();
    liveSummary.clear();
    pendingPhase.clear();
    unnamedPhase.clear();
    openRefusalBlocks.clear();
    refusalBlocks.clear();
    instanceArgBuffers.clear(); // of a call that was cut in the middle
    turnId = undefined;
    msgId = undefined;
    responseId = undefined;
    pendingRefusal = false;
  }

  /**
   * Close any dangling open message/turn (flush path: a stream ended before
   * `response.completed`). Ends open text streams, closes the message, and reuses
   * `resetResponseState` so the response is marked closed.
   */
  function closeResponse(): void {
    if (msgId !== undefined) {
      for (const streamId of openTextStreams) a.textEnd(streamId, msgId);
      endOpenRefusalBlocks(msgId);
      a.closeMessage(msgId);
    }
    resetResponseState();
  }

  /** Drive the engine from one verbatim openai-node Responses event (snake_case). */
  function driveRawResponsesEvent(ev: OpenAIRawResponsesEvent): void {
    const reply: unknown = isJsonObject(ev) ? ev.response : undefined;
    if (translated === undefined && isJsonObject(reply) && typeof reply.id === "string") replyId = reply.id;
    for (const item of [isJsonObject(ev) ? ev.item : undefined, ...(isJsonObject(reply) && Array.isArray(reply.output) ? reply.output : [])]) noteHostedFailure(item);
    switch (ev.type) {
      case "response.created": {
        // A new response: a refusal recorded by a late run-item belongs to the
        // response before it, never to this one; so does its refusal text.
        pendingRefusal = false;
        refusalTextEmitted = false;
        releaseNotRun();
        // A round still waiting only on listed built-in calls whose run-item
        // never streamed is released before this response's turn opens (see
        // "Built-in round attach").
        refusedAlone = false;
        releaseListedAtNextResponse();
        // Authoritative turn open — the real response.id is present at start.
        // So is the resolved model id (JsonValue boundary: string-guarded).
        const rawModelId: unknown = ev.response.model;
        ensureResponseOpen(
          ev.response.id,
          typeof rawModelId === "string" && rawModelId.length > 0 ? publicErrorText(rawModelId) : undefined,
        );
        return;
      }
      case "response.output_text.delta": {
        ensureResponseOpen();
        if (msgId === undefined) return; // unreachable post-ensure; satisfies the narrowing
        const textId = ev.item_id ?? unnamedTextId(msgId, ev.output_index, ev.content_index ?? 0);
        if (textId === undefined) return; // the reply's end has the text
        replyTexts.set(textId, (replyTexts.get(textId) ?? "") + ev.delta);
        if (!openTextStreams.has(textId)) {
          openTextStreams.add(textId);
          // The phase announced at output_item.added rides text.start
          // (R&D items 13+17, stage 1, ruled 2026-09-23; vercel parity c4f5981).
          const phase = pendingPhase.get(textId) ?? (typeof ev.item_id !== "string" ? unnamedPhase.get(ev.output_index) : undefined);
          const startMeta = openaiProviderMeta({ phase });
          // The first-class phase (draft.4, SPEC §8.0 item 27 + §5 "phase timing"): known before
          // the first delta ⇒ the first-class `phase` goes on text.start.
          const interim = interimPhase(phase);
          a.textStart(textId, msgId, {
            role: "assistant",
            ...(startMeta !== undefined ? { providerMetadata: startMeta } : {}),
            ...(interim !== undefined ? { phase: interim } : {}),
          });
          if (phase !== undefined) {
            pendingPhase.delete(textId);
            carriedPhase.set(textId, phase);
          }
          if (interim !== undefined) interimAtStart.add(textId);
        }
        // OpenAI text deltas are suffix-only fragments (cumulative:false, the default).
        a.textDelta(textId, msgId, ev.delta, { cumulative: false });
        return;
      }
      case "response.output_text.done": {
        // NO-OP: the citations carrier — `message_output_created` — is
        // the authoritative text-end source (it also reports refusal parts and
        // arrives with the annotated part, so closing here would emit `text.end`
        // BEFORE citations are known). The stream stays in `openTextStreams`;
        // `driveMessageOutputCreated` closes it (with citations if present), or —
        // defensively, if that run-item never arrives — `closeResponse()` /
        // `endOpenStreamsAndCloseMessage()` / `emitRoundClose()` do at native close.
        return;
      }
      case "response.refusal.delta": {
        if (typeof ev.item_id !== "string") return; // the reply's end has the refusal, whole
        // Refusal text streams like output_text (see "Refusal text"): the raw
        // refusal events are this round's source once any arrives.
        ensureResponseOpen();
        if (msgId === undefined) return; // unreachable post-ensure; satisfies the narrowing
        pendingRefusal = true;
        const blockId = `${ev.item_id}:refusal`;
        if (!refusalBlocks.has(blockId)) openRefusalBlock(blockId, msgId, refusalItemPhase(ev.item_id), ev.item_id);
        a.textDelta(blockId, msgId, ev.delta, { cumulative: false });
        return;
      }
      case "response.refusal.done": {
        if (typeof ev.item_id !== "string") return; // the reply's end has the refusal, whole
        // Ends the part's block. With no delta before it, its `refusal` is the
        // whole text. A refusal part carries no annotations, so unlike
        // `response.output_text.done` nothing arrives later for its `text.end`.
        ensureResponseOpen();
        if (msgId === undefined) return; // unreachable post-ensure; satisfies the narrowing
        pendingRefusal = true;
        const blockId = `${ev.item_id}:refusal`;
        if (!refusalBlocks.has(blockId)) {
          emitWholeRefusal(blockId, msgId, ev.refusal, refusalItemPhase(ev.item_id), ev.item_id);
          return;
        }
        if (openRefusalBlocks.delete(blockId)) a.textEnd(blockId, msgId);
        return;
      }
      case "response.reasoning_summary_text.delta": {
        // The model's own summary as it is written. The full reasoning of other models waits for
        // the end of the reply: only then is it known that there is no summary.
        const mId = openReasoning.get(ev.item_id);
        if (mId === undefined || ev.delta.length === 0) return;
        const partIndex = typeof ev.summary_index === "number" ? ev.summary_index : 0;
        const sent = liveSummary.get(ev.item_id) ?? new Map<number, string>();
        sent.set(partIndex, (sent.get(partIndex) ?? "") + ev.delta);
        liveSummary.set(ev.item_id, sent);
        a.emit({ type: "reasoning.delta", id: ev.item_id, messageId: mId, delta: ev.delta, partIndex });
        return;
      }
      case "response.output_item.done": {
        if (turnId !== undefined) nameUnmapped(ev.item, ev.output_index); // else the terminal output brings it
        finishHosted(ev.item);
        if (!isJsonObject(ev.item) || ev.item.type !== "compaction") return; // superseded by the terminal output
        ensureResponseOpen();
        emitCompaction(ev.item);
        return;
      }
      case "response.output_item.added": {
        // A reasoning item OPENS its block here — id only, the added event
        // carries no replayable content — so the block takes its wire position
        // ahead of the `fc_` it precedes (§5 block insertion order, SPEC:763;
        // §10 item 4's stateless loop replays `rs_` before its `fc_`). It is
        // filled from the terminal output (`fillReasoningFromTerminalOutput`).
        if (ev.item.type === "reasoning") {
          ensureResponseOpen();
          // typeof guard: the envelope guard does not validate `item.id` (JsonValue boundary).
          const rsId: unknown = ev.item.id;
          if (typeof rsId === "string") openReasoningBlock(rsId);
          return;
        }
        // A message item announces its `phase` here, BEFORE its first
        // text delta — record it for that item's `text.start`. Record only: no
        // response open, no emit, so an absent/null/non-string/empty phase is
        // byte-identical to a stream without this event.
        if (ev.item.type === "message") {
          const itemId: unknown = ev.item.id;
          const phase: unknown = ev.item.phase;
          if (typeof phase === "string" && phase.length > 0) {
            if (typeof itemId === "string") pendingPhase.set(itemId, phase);
            else unnamedPhase.set(ev.output_index, phase);
          }
          return;
        }
        announceHosted(ev.item);
        // Authoritative tool-start source (canonical model, A1 §"Spike Findings").
        // Only function_call items carry a tool name + call_id; message items are
        // no-op'd here — their lifecycle is handled elsewhere.
        if (ev.item.type === "function_call" && ev.item.call_id !== undefined && ev.item.name !== undefined) {
          const fcId = ev.item.id;
          ensureResponseOpen();
          if (isListedAgain(fcId, ev.item.call_id)) return;
          const callId = ownCallId(ev.item.call_id);
          // Record the fc_→call_id correlation (the raw argument events carry only
          // the fc_ item id, not the call_id; this mapping allows recovery).
          instanceCallIdByItemId.set(fcId, callId);
          if (!usedCallIds.has(callId)) usedCallIds.set(callId, false);
          // Caller provenance (0.14.0 carry): the raw wire's snake_case
          // `caller_id` is normalized to the protocol layer's camelCase form
          // before the verbatim providerMetadata carry (see the item doc).
          const rawCaller = ev.item.caller;
          const startMeta = openaiProviderMeta({
            caller:
              rawCaller == null
                ? undefined
                : rawCaller.type === "program"
                  ? { type: "program", callerId: rawCaller.caller_id }
                  : { type: "direct" },
          });
          a.toolStart({
            toolCallId: callId,
            name: ev.item.name,
            ...(translated === undefined ? { itemId: fcId } : {}),
            ...(startMeta !== undefined ? { providerMetadata: startMeta } : {}),
            messageId: msgId,
          });
          // Task 4b: this call is now pending a tool.done under the current turn
          // (ensureResponseOpen() above guarantees `turnId` is defined here).
          registerPendingTool(callId);
          awaitingRunItem.set(callId, ev.item.name);
        }
        return;
      }
      case "response.function_call_arguments.delta": {
        // Accumulate the fragment per fc_ item id (spec §8.1).
        const prevDelta = instanceArgBuffers.get(ev.item_id) ?? "";
        instanceArgBuffers.set(ev.item_id, prevDelta + ev.delta);
        // Resolve to call_id for the engine (fall back to fc_ id defensively).
        const callIdDelta = instanceCallIdByItemId.get(ev.item_id) ?? ev.item_id;
        a.toolArgsDelta(callIdDelta, ev.delta, { cumulative: false });
        return;
      }
      case "response.function_call_arguments.done": {
        // Seal accumulated buffer → toolArgsAssembled. Prefer the event's full
        // `arguments` string (the engine accumulates the delta path); fall back to
        // the instance buffer when the done event omits it (defensive).
        //
        // `ev.arguments` is typed `string`, but this is the deserialization
        // boundary (audit M46, §2.B): a nonconforming provider (OpenRouter et
        // al.) can hand back an empty string, truncated JSON, or omit the
        // field entirely — `JSON.parse` throws `SyntaxError` on the first two
        // and `.length` throws `TypeError` on the third, all three of which
        // used to escape push() uncaught. Widen the local binding (no cast —
        // the boundary genuinely can hand back less than the type promises)
        // and guard the parse: on any failure, degrade to a best-effort
        // `tool.args.assembled` with `input:{}` (keeps the tool-call block
        // fold-coherent, Tenet 6) and route the untouched raw signal through
        // `ext.openai.unparsed` instead of throwing — an explicit `null`
        // marker distinguishes "field never arrived" from "field arrived
        // empty" (`""`), both preserved losslessly.
        const rawArguments: string | undefined = ev.arguments;
        const buffered = instanceArgBuffers.get(ev.item_id) ?? "";
        const candidate =
          rawArguments !== undefined && rawArguments.length > 0 ? rawArguments : buffered;
        const callIdDone = instanceCallIdByItemId.get(ev.item_id) ?? ev.item_id;
        let input: JsonValue;
        try {
          const parsed = parseVendorJson(candidate);
          input = parsed.value;
          // A capped value keeps the arguments, verbatim, on the ext carry.
          if (parsed.capped) unread("member", "malformed", "arguments", candidate);
        } catch {
          input = {};
          unread("member", "malformed", "arguments", rawArguments);
        }
        a.toolArgsAssembled(callIdDone, input);
        shown.set(callIdDone, input);
        instanceArgBuffers.delete(ev.item_id);
        return;
      }
      case "response.completed":
      case "response.incomplete": {
        // Terminal close — guard close-once (the SDK emits completed TWICE). A
        // `undefined` return means this response is already closed → no-op the dupe.
        if (ensureResponseOpen(ev.response.id) === undefined) return;
        if (turnId === undefined) return; // unreachable post-ensure; satisfies narrowing
        if (msgId === undefined) return; // unreachable post-ensure; satisfies narrowing
        // Fill every reasoning block from THIS output (the replayable blob)
        // FIRST — before any branch below can emit message.end / turn.* (INV-MSG:
        // a reasoning.* event must never target a sealed message; core's reduce()
        // does not check that for reasoning.*, so the order is this facet's job).
        fillReasoningFromTerminalOutput(ev.response.output);
        for (const [i, item] of (Array.isArray(ev.response.output) ? ev.response.output : []).entries()) {
          emitCompaction(item);
          nameUnmapped(item, i);
        }
        // Refusal text (see "Refusal text"): with no refusal event in this
        // round, the terminal output's refusal parts are its source, emitted
        // now while the message is open (the run-item lands after the close).
        // Then any refusal block the stream left open ends here, before every
        // branch below closes the message.
        if (!refusalTextEmitted) {
          for (const part of terminalRefusalParts(ev.response.output)) {
            emitWholeRefusal(freshRefusalBlockId(part.itemId, msgId), msgId, part.text, part.phase, part.itemId);
          }
        }
        endOpenRefusalBlocks(msgId);
        // Snapshot before any deferral: `resetResponseState()` below always
        // clears these, but a deferred close needs them later (Task 4b).
        const currentTurnId = turnId;
        const currentMsgId = msgId;
        noteTerminalCitations(ev.response.output);
        for (const [i, item] of (Array.isArray(ev.response.output) ? ev.response.output : []).entries()) sendUnnamedText(item, i);
        const textStreamIds = Array.from(openTextStreams);
        const reason = ev.response.incomplete_details?.reason;
        const usage = mapUsage(ev.response.usage, carry.carryCost);
        const unmappedDetails = unmappedUsageDetails(ev.response.usage, carry.carryCost);
        const counts = unmappedDetails !== undefined ? onlyKnownCounts(unmappedDetails) : undefined;
        const used: unknown = Reflect.get(ev.response, "tool_usage");
        const toolUsage = isJsonObject(used) && hasCount(used) ? onlyKnown("tool_usage", Object.fromEntries(Object.entries(used).filter(([, one]) => hasCount(one)))) : undefined;
        const hasUsage = isJsonObject(toolUsage) && Object.keys(toolUsage).length > 0;
        if (counts !== undefined || hasUsage) a.emitExt("openai", "usage-details", { raw: { ...(isJsonObject(counts) ? counts : {}), ...(hasUsage ? { tool_usage: toolUsage } : {}) } });
        // The built-in calls (and, with them, the messages) this response
        // lists, whose run-items land after this event (see "Built-in round
        // attach").
        noteSearches(ev.response.output);
        const listing = { builtins: terminalBuiltinItems(ev.response.output), messageIds: terminalMessageIds(ev.response.output) };
        // `status` is OPTIONAL upstream and its enum is OPEN ("clients must
        // accept additional values"), so it is read through `unknown` + a typeof
        // guard rather than trusted through the declared union — this is the
        // deserialization boundary (`push` takes `JsonValue`; the structural
        // guard narrows only the OUTER discriminant). Absent, "completed", a
        // non-terminal member, or an unrecognized server-added string all yield
        // `undefined` here and leave the pre-existing branches byte-identical.
        const rawStatus: unknown = ev.response.status;
        const unsuccessfulStatus =
          typeof rawStatus === "string" && UNSUCCESSFUL_RESPONSE_STATUSES.has(rawStatus) ? rawStatus : undefined;
        // Decision tree (mirrors the canonical model, A1):
        //   content_filter           → closeTurnDone error-outcome + safety signal,
        //     also with a refusal
        //   refusal (in the terminal
        //     output, or recorded)   → closeTurnDone finishReason:"refusal": success, or
        //     error with the API's reason when the reply was also cut (SPEC §4 "A block
        //     is not an outcome": the finish reason says refusal, the outcome says cut)
        //   cut at the length limit  → closeTurnDone finishReason:"token_limit", error-outcome
        //   any other incomplete     → closeTurnDone finishReason:"unknown" with the raw reason, error-outcome
        //   completed, status failed/
        //     cancelled              → closeTurnError{code:status, usage}
        //   plain completed          → closeTurnDone success
        // Task 4b: every closeTurnDone arm below routes through
        // `finishOrDeferRound` — a round with pending tool results stashes its
        // ENTIRE close (message + turn) instead of emitting (INV-MSG).
        // closeTurnError does NOT defer (an errored round's pending results are
        // moot, by design) — it still closes the message immediately here.
        const cut =
          ev.type === "response.incomplete" || unsuccessfulStatus === "incomplete" ? (reason ?? "incomplete") : unsuccessfulStatus;
        /** A reply that did not come whole. One that the length limit cut says so by its finish reason (SPEC §4
         *  "A cut is not an outcome"). With a call in it, the close waits: the app's error can still name why. */
        const closeCutRound = (why: { message: string; code?: string }): void => {
          // An incomplete reply has ended, with a reason or without one that anybody here knows (SPEC §8.0 "Values").
          // One with the status `failed` or `cancelled` has not: that run failed.
          if (waitsForResult(currentTurnId) || ev.type === "response.incomplete" || unsuccessfulStatus === "incomplete") {
            finishOrDeferRound(currentTurnId, currentMsgId, textStreamIds, { outcome: { type: "error", ...why }, ...finishReasonFields(cut ?? "incomplete"), ...(usage !== undefined ? { usage } : {}) }, listing);
            return;
          }
          endOpenStreamsAndCloseMessage(usage);
          a.count(currentTurnId, usage);
          closeRunError(currentTurnId, why);
        };
        refusedAlone = reason !== "content_filter" && !waitsForCall(currentTurnId) && endsInRefusal(ev.response.output, isMappedItem);
        a.note(currentTurnId, hostAsks.length === 0 && !waitsForCall(currentTurnId) && looksLast(ev.response.output, isMappedItem));
        if (reason !== "content_filter" && (pendingRefusal || terminalHasRefusal(ev.response.output))) {
          finishOrDeferRound(currentTurnId, currentMsgId, textStreamIds, {
            outcome: cut !== undefined ? { type: "error", ...failures.request(cut, cut) } : { type: "success" },
            finishReason: "refusal",
            ...(usage !== undefined ? { usage } : {}),
          }, listing);
        } else if (reason === "content_filter") {
          const safety: AgSafety[] = [{ category: "content_filter", blocked: true }];
          finishOrDeferRound(currentTurnId, currentMsgId, textStreamIds, {
            outcome: { type: "error", ...failures.request("content_filter", "content_filter") },
            ...finishReasonFields(reason),
            safety,
            ...(usage !== undefined ? { usage } : {}),
          }, listing);
        } else if (ev.type === "response.incomplete") {
          closeCutRound(reason !== undefined ? failures.request(reason, reason) : { message: "incomplete" });
        } else if (unsuccessfulStatus !== undefined) {
          // A `response.completed` event whose response did NOT complete
          // (`status` failed / cancelled / incomplete — openai 7.15.0
          // responses.d.ts:1652-1656 + :997 + :6186). Closing that round as a
          // success is a WRONG MAPPING, not a drop: the status is the
          // authoritative outcome and nothing else on this event contradicts it.
          // @openai/agents-openai 0.17.1+ now agrees — it rejects unsuccessful
          // terminal states (0.18.0 `dist/openaiResponsesModel.mjs`:851-876) —
          // but it yields the raw `model` carrier for this event BEFORE throwing
          // (:1338+), so by the time the run aborts this facet has already
          // decided the close; it must therefore decide it correctly HERE.
          // Carries the status as the error `code`, the same shape the
          // `response.incomplete` branch above uses for
          // `incomplete_details.reason`; `message` mirrors it because this arm
          // has no free-text message on the wire (unlike `response.failed`'s
          // `error.message`). ONE exception, for code fidelity: a
          // self-contradictory `response.completed` that reports
          // `status:"incomplete"` AND carries `incomplete_details.reason`
          // prefers the reason, so the code matches byte-for-byte what the
          // `response.incomplete` branch above would have emitted for the same
          // payload — a consumer switching on `code` must not see a coarser
          // value merely because the producer mislabelled the event type.
          // Placed LAST among the error branches so content_filter, refusal and
          // `response.incomplete` keep their exact prior precedence and output.
          const unsuccessfulCode =
            unsuccessfulStatus === "incomplete" ? (reason ?? unsuccessfulStatus) : unsuccessfulStatus;
          closeCutRound(failures.request(unsuccessfulCode, unsuccessfulCode));
        } else {
          finishOrDeferRound(currentTurnId, currentMsgId, textStreamIds, {
            outcome: { type: "success" },
            // An unmapped native reason also carries finishReasonRaw.
            ...(finishUnknown ? { finishReason: "unknown" as const } : finishReasonFields(reason)),
            ...(usage !== undefined ? { usage } : {}),
          }, listing);
        }
        resetResponseState();
        return;
      }
      case "response.failed": {
        // The response itself failed (rate limit, server error, …). Close-once guard.
        if (ensureResponseOpen(ev.response.id) === undefined) return;
        if (turnId === undefined) return; // unreachable post-ensure; satisfies narrowing
        endOpenStreamsAndCloseMessage();
        const err = ev.response.error;
        // openai-node ≥7.10.0: `error.misalignment` (classification + public
        // explanation + `steer.message` continuation instruction) is
        // remedy-shaped vendor data (SPEC §13.10) that the framework reports
        // without waiting: the response ends. `turn.error` carries only
        // message/code/usage (§4), so per §8.0 item 33 it rides verbatim in a
        // carrier the §5 table folds, never as remedy data on the terminal: an
        // adapter NOTICE message immediately BEFORE the closing turn.error, in
        // this turn (remedy-shaped vendor data):
        //   message.start {role:"notice", noticeSource:"adapter"} →
        //   one text block, text = `detailed_explanation` (else the text of
        //   the failure, see failures.ts), text.start
        //   `_meta["openai/misalignment"]` = the WHOLE object (wire names, steer,
        //   unknown keys), but for known forms of keys in its texts →
        //   message.end.
        // It folds (a notice row + its block `_meta`), so it is readable and
        // durable. A host treats it as untrusted advisory input (§13.10,
        // §13.6): it acts on the steer text only on an explicit user or
        // operator step. The former live-only
        // ext.openai.misalignment carry is RETIRED (the item-21 one-carrier
        // precedent; no consumer read it).
        // Absent or non-object ⇒ nothing new (byte-identical to the pre-7.10.0
        // output); the isJsonObject guard keeps a malformed wire value away
        // from JsonValue.parse.
        const misalignment = err?.misalignment;
        if (isJsonObject(misalignment)) emitMisalignmentNotice(ev.response.id, turnId, misalignment, err?.message);
        closeRunError(turnId, {
          ...(err?.message === undefined && err?.code === undefined ? { message: "response.failed" } : failures.request(err.message, err.code)),
        });
        resetResponseState();
        return;
      }
      case "error": {
        // Top-level bare `error` (spec §4). Mapping (UNCHANGED): surface it on the
        // lossless vendor channel and do NOT close the turn — this event carries no
        // response id, no usage and no outcome, so synthesizing a terminal close
        // here would fabricate one (Tenet 6).
        //
        // What DID change is the stream around it. Through @openai/agents-openai
        // 0.17.0 a bare `error` was a genuinely non-terminal advisory: the stream
        // continued and the response still closed on its own terminal event. From
        // 0.17.1 it is TERMINAL upstream — `error` is a member of
        // `TERMINAL_RESPONSES_STREAM_EVENT_TYPES` and
        // `getUnsuccessfulResponseTerminalType` returns it unconditionally (0.18.0
        // `dist/openaiResponsesModel.mjs`:840-863), so the run ABORTS: the loop
        // stashes a `ModelBehaviorError` and throws it once the stream ends
        // (:1276-1294, :1344-1345). The raw `model` carrier for this very event is
        // still yielded first (:1338+, unconditional), so this arm still runs.
        //
        // Consequence on 0.17.1+: no `response.completed`/`.failed`/`.incomplete`
        // ever follows, so the round degrades to `ext.openai.error` PLUS the
        // engine's INV-FLUSH close of the dangling turn —
        // `turn.abort{reason:"stream-truncated"}` (audit M21) — and a `turn.error`
        // materializes only once the host feeds the `__host_error__` sentinel for
        // the thrown `ModelBehaviorError` (see `driveHostError`). NOTE: the
        // `response.failed` arm below is UNAFFECTED by 0.17.1 — it was already a
        // terminal event at 0.17.0 and still closes the turn itself.
        a.emitExt("openai", "error", {
          ...failures.request(ev.message, ev.code),
        });
        return;
      }
      // Duplicate raw families IGNORED per the canonical model:
      //   response.output_text.done is its own no-op arm above;
      //   response.output_item.done, response.in_progress, content_part.* are not
      //   authoritative sources.
      default: {
        const other: unknown = ev;
        if (!isLeftOut(other)) unread("event", isJsonObject(other) ? "unknown" : "malformed", isJsonObject(other) ? other.type : undefined, other);
        return;
      }
    }
  }

  /**
   * A `message_output_created` run-item's refusal part (see "Refusal text").
   *  - The round already has its refusal text (the raw events or the terminal
   *    output): no second copy. The item's phase marker, if that block did
   *    not carry it, rides `ext.openai.late-phase` (the block's `text.end` is
   *    out: case (iii) of the output_text arm), once per item: an item that
   *    also carries an output_text part leaves it to that part's arm.
   *  - The round is open (a synthetic order): the part is the source.
   *  - The round closed with no copy: the message is sealed, so the text rides
   *    `ext.openai.late-message` with `partType: "refusal"`, anchored to the
   *    round like the id-less late message.
   */
  function driveRunItemRefusal(item: OpenAIAssistantMessageItem, text: string): void {
    const itemPhase = vendorPhase(item.phase);
    if (refusalTextEmitted) {
      if (
        item.id !== undefined &&
        itemPhase !== undefined &&
        refusalCarriedPhase.get(item.id) !== itemPhase &&
        !item.content.some((p) => p.type === "output_text")
      ) {
        a.emitExt("openai", "late-phase", { itemId: item.id, phase: itemPhase });
      }
      return;
    }
    if (msgId !== undefined) {
      emitWholeRefusal(freshRefusalBlockId(item.id, msgId), msgId, text, itemPhase, item.id);
      return;
    }
    const anchor = turnId ?? lastTopLevelTurnId;
    a.emitExt("openai", "late-message", {
      text,
      partType: "refusal",
      ...(item.id !== undefined ? { itemId: item.id } : {}),
      ...(anchor !== undefined ? { forTurnId: anchor } : {}),
      ...(itemPhase !== undefined ? { phase: itemPhase } : {}),
    });
  }

  /** A server can give a message no id. Its texts are told apart by their place in the reply. */
  const unnamedTextId = (mId: string, item: unknown, part: number): string | undefined => (typeof item === "number" ? `${mId}_text_${item}_${part}` : undefined);

  /** The texts of such a message that have not streamed, from the reply's end. */
  function sendUnnamedText(item: unknown, index: number): void {
    if (msgId === undefined || !isJsonObject(item) || item.type !== "message" || typeof item.id === "string" || !Array.isArray(item.content)) return;
    const phase = vendorPhase(item.phase);
    const providerMetadata = openaiProviderMeta({ phase });
    const interim = interimPhase(phase);
    for (const [place, part] of item.content.entries()) {
      if (!isJsonObject(part) || part.type !== "output_text" || typeof part.text !== "string" || part.text === "") continue;
      const id = unnamedTextId(msgId, index, place);
      if (id === undefined) continue;
      // Its pieces can have an id all the same: then the text is known by its words.
      const hasStreamed = replyTexts.has(id) || [...replyTexts].some(([other, text]) => text === part.text && !other.startsWith(`${msgId}_text_`));
      replyTexts.set(id, part.text); // whole, so that its run item is known again
      if (hasStreamed) continue;
      a.textStart(id, msgId, { role: "assistant", ...(providerMetadata !== undefined ? { providerMetadata } : {}), ...(interim !== undefined ? { phase: interim } : {}) });
      a.textDelta(id, msgId, part.text, { cumulative: false });
      a.textEnd(id, msgId);
    }
  }

  /** End any still-open text streams (defensive), then close the open message. */
  function endOpenStreamsAndCloseMessage(usage?: AgUsage): void {
    if (msgId !== undefined) {
      endStashedTextStreams(msgId, Array.from(openTextStreams));
      endOpenRefusalBlocks(msgId);
      a.closeMessage(msgId, usage);
    }
  }

  /**
   * Map a `message_output_created` run-item: the AUTHORITATIVE text-end +
   * citations source. The text itself already streamed from the raw
   * `response.output_text.delta` path — this MUST NOT re-emit it — but the
   * `output_text` part's annotations are only known here (they are not present on
   * `response.output_text.done`), so THIS is where the matching open text stream
   * actually closes: `a.textEnd(id, msgId, { citations })`, citations attached
   * directly to the streamed block (never a duplicate id-less supplement). A
   * `refusal` part sets `pendingRefusal`, which counts only when the run-item
   * lands before its response's terminal event (a synthetic order). On the
   * live wire it lands after the close, and the terminal arm reads the round's
   * refusal from its own `response.output` (`terminalHasRefusal`). Its text is
   * a single-source fallback (`driveRunItemRefusal`, see "Refusal text").
   *
   * Correlation (id FIRST, FIFO fallback; the narration-phase rule, stage
   * 1): on the direct OpenAI wire the raw delta's `item_id` and the
   * run-item's `rawItem.id` are the SAME id (all 8 openai corpus seeds), so the
   * stream is matched by id — a completion can no longer land on an earlier
   * part's stream when two are open. Only when the id is unknown to
   * `openTextStreams` does the match fall back to positional FIFO (insertion-
   * ordered): the OpenRouter surface (#128 capture) mints `msg_tmp_` run-item
   * ids in a DIFFERENT id space from its raw `item_id`s.
   *
   * On the real wire this run-item can arrive AFTER `response.completed` (verified
   * by the #128 OpenRouter capture — round 2's `message_output_created` lands last,
   * past the terminal close). Never `ensureResponseOpen()` here: doing so would
   * open a PHANTOM new turn once the response has already closed. If `msgId` is
   * `undefined` (already closed) the matching stream was already ended — without
   * citations — by the native-close fallback (`emitRoundClose` et al.); degrade
   * gracefully and skip the `text.end` re-target. If the late part still carries
   * annotations, though, they are NOT yet lost anywhere else — silently dropping
   * them here would violate Tenet 6. Route them losslessly through the facet's
   * existing unparsed/ext convention instead: `ext.openai.late-citations` carrying
   * the run-item id + the raw annotations array verbatim.
   * A part with no annotations has nothing to lose — the plain `continue` stays.
   *
   * A MESSAGE WITHOUT AN ID is not a reply of the model's, or comes from a server that gives none. Three
   * kinds, told apart by their text: a handler's answer (`driveOwnMessage`); the SDK's words for a refused
   * computer call, which the call's result has already, so they ride `ext.openai.late-message` (with the
   * turn as its `forTurnId`); and a text that has streamed, which is not sent a second time. Such a
   * message never enters the FIFO match: it would close another text's stream. Its annotations ride
   * `ext.openai.late-citations`.
   */
  function driveMessageOutputCreated(item: OpenAIAssistantMessageItem, refused: string | undefined): void {
    if (item.id !== undefined) seenBuiltinItemIds.add(item.id);
    driveMessageParts(item, refused);
    // A listed message has landed; its round may now close (see "Built-in
    // round attach"), with any citations stashed above on its text.end.
    drainListedBuiltin(item.id);
  }

  /**
   * A message without an id that no model event streamed: the answer of a handler of the app (a step limit,
   * a refusal, an answer in the wrong form). It becomes a message of the run's turn, without a model, and
   * its texts are marked. When the turn is closed already, it gets one of its own. Returns false for the
   * others: the SDK's words for a refused computer call, and a text that has streamed.
   */
  function driveOwnMessage(item: OpenAIAssistantMessageItem, refused: string | undefined): boolean {
    const texts = item.content.flatMap((part) => (part.type === "output_text" && typeof part.text === "string" && part.text !== "" ? [part.text] : []));
    if (texts.length === 0 || (texts.length === 1 && texts[0] === refused)) return false;
    const streamed = new Set(replyTexts.values());
    if (texts.every((text) => streamed.has(text))) return false;
    if (msgId !== undefined) return false; // a reply is open: the SDK sends such a message only after one
    const own = a.openRun === undefined ? `turn_${invokeStem}_${++turnCounter}` : undefined;
    if (own !== undefined) a.openTurn(own, threadId);
    const tid = a.openRun;
    if (tid === undefined) return false;
    const id = `msg_${invokeStem}_own_${++ownMessages}`;
    const phase = interimPhase(item.phase);
    const providerMetadata = openaiProviderMeta({ type: "synthesized", phase: item.phase });
    a.openMessage({ id, role: "assistant", turnId: tid, threadId });
    texts.forEach((text, i) => {
      a.textStart(`${id}_${i}`, id, { role: "assistant", ...(providerMetadata !== undefined ? { providerMetadata } : {}), ...(phase !== undefined ? { phase } : {}) });
      a.textDelta(`${id}_${i}`, id, text, { cumulative: false });
      a.textEnd(`${id}_${i}`, id);
    });
    a.closeMessage(id);
    if (own !== undefined) a.closeRun({ outcome: { type: "success" }, finishReason: "unknown" });
    const annotations = item.content.flatMap((part) => (part.type === "output_text" ? partAnnotations(part) : []));
    if (annotations.length > 0) a.emitExt("openai", "late-citations", { annotations: onlyKnown("annotations", annotations) });
    return true;
  }

  const named = new Set<string>();
  /** Each source once for each turn: the turn's record keeps it (`sources`). */
  function nameSources(sources: readonly { sourceId: string; source: AgSourcePayload }[], tid = turnId ?? lastTopLevelTurnId): void {
    for (const one of tid === undefined ? [] : sources) {
      const key = JSON.stringify([a.turns, one.sourceId]);
      if (named.has(key)) continue;
      named.add(key);
      a.emit({ type: "source", ...one, turnId: tid });
    }
  }
  /** Each file that a reply cites. */
  const nameFiles = (annotations: readonly JsonValue[]): void => nameSources(annotations.flatMap((part) => citedFile(part) ?? []));

  /** The per-part body of {@link driveMessageOutputCreated} (see its doc). */
  function driveMessageParts(item: OpenAIAssistantMessageItem, refused: string | undefined): void {
    // Words for the model, on a call that may have run: the client has a sentence of its own on the result.
    if (item.id === undefined && forClient(refused) !== undefined && item.content.every((part) => part.type === "output_text" && part.text === refused)) return;
    if (item.id === undefined && driveOwnMessage(item, refused)) return;
    for (const part of item.content) {
      if (part.type === "output_text") nameFiles(partAnnotations(part));
      if (part.type === "refusal") {
        pendingRefusal = true;
        // The typeof guard is load-bearing: rawItem is envelope-only-validated
        // wire data, and push() must never throw.
        const text: unknown = part.refusal;
        if (typeof text === "string") driveRunItemRefusal(item, text);
        continue;
      }
      if (part.type === "output_text") {
        if (item.id === undefined) {
          // Id-less ⇒ synthesized, never streamed — see doc above. The typeof
          // guard is load-bearing: rawItem is envelope-only-validated wire
          // data, and push() must never throw (Tenet 6).
          if (typeof part.text === "string" && part.text.length > 0 && (part.text === refused || ![...replyTexts.values()].includes(part.text))) {
            // `forTurnId`, not `turnId`: the envelope's `turnId` is a RESERVED
            // ext key (engine-owned; a payload `turnId` would relocate under
            // `shadowed` per the M49 anti-clobber).
            const anchor = turnId ?? lastTopLevelTurnId;
            a.emitExt("openai", "late-message", {
              text: part.text === refused ? publicErrorText(part.text) : part.text,
              ...(anchor !== undefined ? { forTurnId: anchor } : {}),
              // phase (0.14.0) has no streamed text.end to ride on this path —
              // it joins the same lossless carry as the text itself.
              ...(item.phase !== undefined ? { phase: item.phase } : {}),
            });
          }
          const idlessAnnotations = partAnnotations(part);
          if (idlessAnnotations.length > 0) {
            a.emitExt("openai", "late-citations", {
              annotations: onlyKnown("annotations", idlessAnnotations),
            });
          }
          continue;
        }
        if (msgId === undefined) {
          // response already closed — see doc above. While the round's close
          // is STASHED (deferred for its tool results or built-in calls), this
          // block's text.end is not out yet, so its url citations ride it (the
          // phase marker's case (ii) below), and any other annotation takes
          // the ext carry; a message that lands after the close was released
          // carries every annotation on the ext.
          const closedAnnotations = partAnnotations(part);
          if (closedAnnotations.length > 0) {
            // The terminal output may have brought the url citations already.
            const cited = citedItems.has(item.id);
            const split = cited || isStashedTextStream(item.id) ? splitAnnotations(closedAnnotations, part.text) : undefined;
            if (!cited && split?.citations !== undefined) {
              stashedEndFields.set(item.id, { ...stashedEndFields.get(item.id), citations: split.citations });
            }
            const carry = split?.citations !== undefined ? split.unmapped : closedAnnotations;
            if (carry.length > 0) {
              a.emitExt("openai", "late-citations", {
                itemId: item.id,
                annotations: onlyKnown("annotations", carry),
              });
            }
          }
          // phase (0.14.0): the live wire delivers the FINAL round's
          // message_output_created AFTER response_done has closed the message
          // (census-caught on the first 0.14.0 gpt-5.6-sol capture), so the
          // text.end carry below is unreachable for it — only tool-round
          // (deferred-close) messages ever reach it. Same post-close degrade
          // convention as late-citations: a dedicated itemId-keyed vendor
          // carry, one per phase-bearing part.
          // RETIRED when this id's SAME phase already rode its text.start
          // (the live case); kept — lossless — when only the run-item knows it,
          // or knows a different value.
          // A null/"" phase is no marker at all (spec ruling (a)) — neither
          // a carry nor a late-phase ext.
          const lateItemPhase = vendorPhase(item.phase);
          if (lateItemPhase !== undefined && carriedPhase.get(item.id) !== lateItemPhase) {
            if (isStashedTextStream(item.id)) {
              // Case (ii): the round close is STASHED (a deferred tool
              // round), so this block's text.end is NOT yet emitted — the §5
              // timing rule makes the end the phase's home (ruled
              // 2026-09-23). The marker has a first-class home, so no late-phase.
              const interim = interimAtStart.has(item.id) ? undefined : interimPhase(lateItemPhase);
              const endMeta = openaiProviderMeta({ phase: lateItemPhase });
              stashedEndFields.set(item.id, {
                ...stashedEndFields.get(item.id),
                ...(endMeta !== undefined ? { providerMetadata: endMeta } : {}),
                ...(interim !== undefined ? { phase: interim } : {}),
              });
            } else {
              // Case (iii): this block's text.end is already out — never a
              // second end; the vendor marker rides the lossless ext.
              a.emitExt("openai", "late-phase", { itemId: item.id, phase: lateItemPhase });
            }
          }
          continue;
        }
        // Id first, FIFO fallback — see "Correlation" in the doc above.
        const streamId =
          item.id !== undefined && openTextStreams.has(item.id) ? item.id : openTextStreams.values().next().value;
        if (streamId === undefined) continue; // defensive: no matching open stream
        openTextStreams.delete(streamId);
        // A url citation rides text.end; any other annotation has no citation
        // target and takes the ext carry, after the text.end (SPEC:965).
        const liveSplit = splitAnnotations(partAnnotations(part), part.text);
        const citations = liveSplit.citations;
        // phase (0.14.0) rides the matching text.end's providerMetadata —
        // PER-PART, not message.metadata: this facet folds a response into ONE
        // message, and a program-driven turn emits multiple message items with
        // DIFFERENT phases (commentary vs final_answer) whose message-level
        // merge would clobber (see OpenAIAssistantMessageItem.phase's doc).
        const itemPhase = vendorPhase(item.phase);
        const phaseMeta = openaiProviderMeta({ phase: itemPhase });
        // Case (i): known before this block's text.end ⇒ the end carries
        // the first-class phase, unless text.start already did.
        const endInterim = interimAtStart.has(streamId) ? undefined : interimPhase(itemPhase);
        a.textEnd(
          streamId,
          msgId,
          citations !== undefined || phaseMeta !== undefined || endInterim !== undefined
            ? {
                ...(citations !== undefined ? { citations } : {}),
                ...(phaseMeta !== undefined ? { providerMetadata: phaseMeta } : {}),
                ...(endInterim !== undefined ? { phase: endInterim } : {}),
              }
            : undefined,
        );
        if (liveSplit.unmapped.length > 0) {
          a.emitExt("openai", "late-citations", { itemId: item.id ?? streamId, annotations: onlyKnown("annotations", liveSplit.unmapped) });
        }
      }
    }
  }

  /**
   * Open the reasoning block for `rsId` in the current message — once per
   * id (a re-announce, or an id already filled, is a no-op). `id` and `itemId`
   * are both the `rs_` id (the run-item path's convention). Called from
   * `output_item.added{reasoning}` so the block takes its WIRE position, and
   * defensively from the terminal fill for an item never announced.
   */
  function openReasoningBlock(rsId: string, mode?: "full"): void {
    if (msgId === undefined || rsId.length === 0) return;
    if (openReasoning.has(rsId) || filledReasoning.has(rsId)) return;
    // `mode` only from a caller that knows the kind now. A minted id is no `itemId`.
    if (translated !== undefined) a.reasoningStart(rsId, msgId, mode !== undefined ? { mode } : {});
    else a.emit({ type: "reasoning.start", id: rsId, messageId: msgId, itemId: rsId });
    openReasoning.set(rsId, msgId);
  }

  /**
   * Fill + seal an OPEN reasoning block: one `reasoning.delta` per
   * non-empty summary part (`partIndex` = the wire `summary_index`), then
   * `reasoning.opaque` (the replayable ciphertext, `itemId` = rs_) BEFORE
   * `reasoning.end`, so "sealed" means complete (the spec's recommendation;
   * the Claude signature-before-stop order). Of a summary part that streamed
   * (`response.reasoning_summary_text.delta`) only what is missing is emitted
   * here, so no text is there twice (INV-DELTA).
   *
   * Full reasoning text is the block's text only when there is no summary, and
   * each of its deltas says so (`providerMetadata.reasoningText: "full"`),
   * so a host can leave it out live and in the stored block. The typed `mode`
   * can't say it: the fold drops it, and the block opens before the kind is
   * known. With a summary the full text is left out and the end event says
   * `"omitted"`. One value per block, never both.
   */
  function fillReasoningBlock(
    rsId: string,
    summary: ReadonlyArray<{ partIndex: number; text: string }>,
    encryptedContent: string | undefined,
    full: ReadonlyArray<{ partIndex: number; text: string }> = [],
    replayId: string | undefined = translated === undefined ? rsId : undefined,
  ): void {
    const mId = openReasoning.get(rsId);
    if (mId === undefined) return;
    const live = liveSummary.get(rsId);
    liveSummary.delete(rsId);
    for (const { partIndex, text } of summary) {
      const sent = live?.get(partIndex) ?? "";
      // A final text that is not the one that streamed: clients keep what they have, and are told.
      if (!text.startsWith(sent)) unread("part", "unplaced", "summary_text", { type: "summary_text", text });
      else if (text.length > sent.length) a.emit({ type: "reasoning.delta", id: rsId, messageId: mId, delta: text.slice(sent.length), partIndex });
    }
    const hasFull = full.some((part) => part.text.length > 0);
    const omitted = hasFull && (live !== undefined || summary.some((part) => part.text.length > 0));
    if (hasFull && !omitted) {
      const mark = openaiProviderMeta({ reasoningText: "full" });
      for (const part of full) {
        if (part.text.length === 0) continue;
        a.emit({ type: "reasoning.delta", id: rsId, messageId: mId, delta: part.text, partIndex: part.partIndex, ...(mark !== undefined ? { providerMetadata: mark } : {}) });
      }
    }
    if (encryptedContent !== undefined) {
      a.emit({
        type: "reasoning.opaque",
        id: rsId,
        messageId: mId,
        kind: "ciphertext",
        value: encryptedContent,
        provider: "openai",
        ...(replayId !== undefined ? { itemId: replayId } : {}),
      });
    }
    const omittedMark = omitted ? openaiProviderMeta({ reasoningText: "omitted" }) : undefined;
    if (omittedMark !== undefined) a.emit({ type: "reasoning.end", id: rsId, messageId: mId, providerMetadata: omittedMark });
    else a.reasoningEnd(rsId, mId);
    openReasoning.delete(rsId);
    filledReasoning.add(rsId);
  }

  /** Fill every reasoning block from a terminal event's `response.output`
   *  (see `terminalReasoningItems` for why this, not `output_item.done`, is the
   *  source). An item never announced by `output_item.added` opens here
   *  (defensive — position is then the terminal event's). */
  // ── Context compaction ──
  // The model's marker that stands for all context before it. A replayed history starts at
  // it, so its block takes the item's own place in the reply, ahead of the text that follows:
  // from the item's `done` event, else from the terminal output, before the reply closes.
  // The run-item comes after that close, when no block can be added any more.
  const sentCompactions = new RecentSet<string>();
  const compactionKey = (item: { readonly [k: string]: JsonValue }): string =>
    typeof item.id === "string" && item.id.length > 0 ? `id ${item.id}` : `content ${String(item.encrypted_content)}`;

  function emitCompaction(item: unknown): void {
    if (!isJsonObject(item) || item.type !== "compaction" || typeof item.encrypted_content !== "string") return;
    if (msgId === undefined || sentCompactions.has(compactionKey(item))) return;
    sentCompactions.add(compactionKey(item));
    // `id` and `created_by` have no place on the block (sdk-surface.json).
    a.contentBlock(msgId, { type: "compaction", opaque: { kind: "ciphertext", value: item.encrypted_content, provider: "openai" }, provider: "openai" });
  }

  // ── Output that this version does not map ──
  // The SDK makes no run-item from an output item it has no type for, and this package maps
  // none from its raw events: so it is named here, once. By its type only: what is in it is
  // not known, and can be private.
  const namedOutput = new RecentMap<string, Set<unknown>>(); // per item: the kinds that were named
  const hostedByName = new WeakSet<object>(); // hosted calls of other models, listed under their tool's name

  const isMappedItem = (item: unknown): boolean => isJsonObject(item) && (hostedByName.has(item) || (typeof item.type === "string" && MAPPED_OUTPUT_ITEM_TYPES.has(item.type)));

  function nameUnmapped(item: JsonValue, index: unknown): void {
    const o = isJsonObject(item) ? item : {};
    if (hostedByName.has(o)) return;
    const lists = o.type === "message" ? [o.content] : o.type === "reasoning" ? [o.content, o.summary] : [];
    const read = o.type === "message" ? MESSAGE_PARTS : REASONING_PARTS;
    const parts = lists.flatMap((list) => (Array.isArray(list) ? list.map((part) => ({ part, kind: isJsonObject(part) ? part.type : undefined })) : [])).filter(({ kind }) => !read.has(kind));
    if (typeof o.type === "string" && MAPPED_OUTPUT_ITEM_TYPES.has(o.type) && parts.length === 0) return;
    // Without an id, its place in the reply: the item's own event and the terminal output agree on it.
    const key = typeof o.id === "string" && o.id.length > 0 ? `id ${o.id}` : `at ${turnId ?? ""} ${String(index)}`;
    const before = new Set(namedOutput.get(key));
    const units = parts.length === 0 ? [{ part: o, kind: o.type }] : parts;
    namedOutput.set(key, new Set([...before, ...units.map(({ kind }) => kind)]));
    for (const { part, kind } of units) if (!before.has(kind)) unread("part", "unknown", kind, part);
  }

  function fillReasoningFromTerminalOutput(output: JsonValue | undefined): void {
    for (const item of terminalReasoningItems(output)) {
      if (filledReasoning.has(item.id)) continue;
      openReasoningBlock(item.id);
      fillReasoningBlock(item.id, item.summary, item.encryptedContent, item.full);
    }
  }

  /**
   * Map a `reasoning_item_created` run-item. Since reasoning is sourced from the terminal output it
   * is the FALLBACK source: on the live wire it lands after `response.completed`,
   * whose output already filled the block, so a run-item whose `rs_` id is in
   * `filledReasoning` is a no-op (single source per id — no duplicate block, no
   * `late-reasoning` ext). If raw `output_item.added` opened the block but no
   * terminal output has filled it yet, the run-item fills that block in place.
   * Only with NO raw reasoning events for the id (run-item-only streams) does the
   * run-item-only mapping below still run, unchanged:
   *
   * The run-item wrapper delivers the reasoning item as ONE completed unit (unlike
   * the incremental text/tool-arg deltas elsewhere in this facet), so
   * start/delta/end/opaque all fire together, in that order, from this single call:
   *  - `reasoning.start`  — opens the block; `itemId` carries the `rs_…` id.
   *  - `reasoning.delta`  — the joined `input_text` parts, only if non-empty.
   *  - `reasoning.end`    — closes the block.
   *  - `reasoning.opaque` — ONLY when `providerData.encrypted_content` is present:
   *    the OpenAI ZDR (`store:false`) stateless-replay blob (spec §8.2/§10.4),
   *    `kind:"ciphertext"`, with `itemId` carrying the `rs_…` id again (REPLAY-
   *    LOAD-BEARING — `reduce()`'s `reasoning.opaque` handler sets `block.itemId`
   *    from it, spec §4 row for `reasoning.opaque`).
   *
   * `id`/`itemId` reuse the `rs_…` item id. An item with no id gets a minted `id`
   * of its own and no `itemId`.
   *
   * `reasoningStart`/`reasoningOpaque` carry `itemId`, which the StreamAssembler
   * sugar methods do not expose a parameter for (only `reasoningDelta`/
   * `reasoningEnd` are used via sugar) — `a.emit()` is the documented base
   * primitive for exactly this case (StreamAssembler docstring: "guarantees no
   * AgClosedEventType is ever unreachable").
   *
   * Mirrors `driveMessageOutputCreated`/`tool_output`: assumes the response is
   * already open (every response always opens via `response.created` before any
   * run-item can arrive) rather than calling `ensureResponseOpen()` — reopening
   * here would risk a phantom turn on a late arrival. If `msgId` is undefined
   * (response already closed) this degrades gracefully — but NOT to a bare no-op
   * when there is something REPLAY-LOAD-BEARING to lose: a plain summary-text-only
   * late arrival has nothing irrecoverable to drop (the reasoning block itself
   * never got opened, so `reasoning.start`/`.delta`/`.end` staying unemitted is the
   * correct degrade), but the `rs_`/`encrypted_content` ZDR blob (spec §8.2/§10.4)
   * is exactly the kind of payload Tenet 6 exists for — silently dropping it here
   * was a genuine loss. Mirrors `ext.openai.late-citations` exactly: route it
   * through the lossless vendor channel instead of the bare
   * return.
   */
  function driveReasoningItemCreated(item: OpenAIReasoningItem): void {
    // Dedupe: already filled from the terminal output (or an earlier run-item).
    if (item.id !== undefined && filledReasoning.has(item.id)) return;
    const { summary, full } = splitReasoning(item.content, "rawContent" in item ? item.rawContent : undefined);
    // Raw `output_item.added` opened this block; no terminal output has
    // filled it yet (synthetic ordering) — fill it in place from the run-item,
    // whose `content[]` IS the raw `summary[]` (one part per index).
    if (msgId !== undefined && item.id !== undefined && openReasoning.has(item.id)) {
      const enc = item.providerData?.encrypted_content;
      fillReasoningBlock(
        item.id,
        summary,
        typeof enc === "string" && enc.length > 0 ? enc : undefined,
        full,
      );
      return;
    }
    if (msgId === undefined) {
      // response already closed — see doc above.
      const lateEncrypted = item.providerData?.encrypted_content;
      if (typeof lateEncrypted === "string" && lateEncrypted.length > 0) {
        a.emitExt("openai", "late-reasoning", {
          ...(item.id !== undefined ? { itemId: item.id } : {}),
          encryptedContent: lateEncrypted,
        });
      }
      const words = joinedText(summary.length > 0 ? summary : full);
      if (words !== "") unread("part", "unplaced", "reasoning", { type: "reasoning", text: words });
      return;
    }
    // An item with no id gets one of its own: two that share an id lose the second.
    // So does an item of a translated reply: its id is not one the provider issued.
    const providerId = item.id !== undefined && item.id.length > 0 && item.id !== "FAKE_ID" ? item.id : undefined;
    const itemId = translated === undefined ? providerId : undefined;
    const id = itemId ?? `reasoning_${invokeStem}_${++idlessReasoning}`;
    const text = joinedText(summary.length > 0 ? summary : full);
    const hasFull = joinedText(full).length > 0;
    const mark = hasFull ? openaiProviderMeta({ reasoningText: joinedText(summary).length > 0 ? "omitted" : "full" }) : undefined;
    a.emit({ type: "reasoning.start", id, messageId: msgId, ...(itemId !== undefined ? { itemId } : {}) });
    const markFull = mark !== undefined && joinedText(summary).length === 0;
    if (text.length > 0) a.reasoningDelta(id, msgId, text, markFull ? { providerMetadata: mark } : {});
    if (mark !== undefined && !markFull) a.emit({ type: "reasoning.end", id, messageId: msgId, providerMetadata: mark });
    else a.reasoningEnd(id, msgId);
    const encrypted = item.providerData?.encrypted_content;
    if (typeof encrypted === "string" && encrypted.length > 0) {
      a.emit({
        type: "reasoning.opaque",
        id,
        messageId: msgId,
        kind: "ciphertext",
        value: encrypted,
        provider: "openai",
        ...(providerId !== undefined ? { itemId: providerId } : {}),
      });
    }
    // A terminal output naming this rs_ later must not open a second block.
    if (itemId !== undefined) filledReasoning.add(itemId);
  }

  /** Resolve the turn a pending tool call started under (Task 4b) — a plain
   *  lookup, no side effects; call BEFORE `a.toolDone` so its `turnId` field
   *  can be set explicitly (the result may land after a later round opened). */
  /** The turn of a call, if the run ended with it: a result has no place there any more (SPEC §8.0 "Ids across
   *  invokes"). A paused turn is none: the run goes on. */
  function overWith(callId: string): string | undefined {
    const tid = turnIdByToolCallId.get(callId);
    return tid !== undefined && !a.takes(tid) && !a.hasPaused ? tid : undefined;
  }
  const landedBuiltins = new RecentSet<string>(); // the calls that OpenAI ran and that have their result
  /** Whether a call has its result. */
  const hasLanded = (callId: string): boolean => usedCallIds.get(callId) === true || landedBuiltins.has(callId);
  /** The one result of a call. It also ends a question that the app has reported about that call. */
  function land(fields: Parameters<typeof a.toolDone>[0]): void {
    if (usedCallIds.has(fields.toolCallId)) usedCallIds.set(fields.toolCallId, true);
    else landedBuiltins.add(fields.toolCallId);
    hostAsks = hostAsks.filter(({ toolCallId }) => toolCallId !== fields.toolCallId);
    shown.delete(fields.toolCallId);
    a.toolDone(fields);
  }

  /** The function calls that the open reply has listed, by their item's id: the same item once more is no new call. */
  let listedCalls: { messageId: string | undefined; ids: Set<string> } = { messageId: undefined, ids: new Set() };
  function isListedAgain(itemId: string, callId: string): boolean {
    if (listedCalls.messageId !== msgId) listedCalls = { messageId: msgId, ids: new Set() };
    const key = JSON.stringify([itemId ?? null, callId]);
    if (listedCalls.ids.has(key)) return true;
    listedCalls.ids.add(key);
    return false;
  }

  /** Calls with an id of their own that no run-item has named, each with the reply that asks for it. The SDK passes over most of them. */
  const notRun = new Map<string, string>();
  /** The provider's id of each call that has one of its own here. */
  const nativeCallIds = new Map<string, string>();
  /** For a provider's id that came again: the call that the run-items with it mean now. */
  const meantBy = new Map<string, string>();
  let ownCallIds = 0;
  /** The id of a call in this run: the provider's own, or one from the reply's message where the run has that already. */
  function ownCallId(native: string): string {
    if (translated !== undefined || !usedCallIds.has(native)) return native;
    const own = unusedCallId(`${msgId ?? invokeStem}_fc${++ownCallIds}`);
    nativeCallIds.set(own, native);
    if (turnId !== undefined) notRun.set(own, turnId);
    return own;
  }

  /** A run-item whose call has an id of its own, with that id. The SDK names a call's id again after the call's result only
   *  where it runs another call. */
  function withOwnCallId(native: { readonly [k: string]: JsonValue }): JsonValue {
    const { item, name: kind } = native;
    if (!isJsonObject(item) || !isJsonObject(item.rawItem)) return { ...native };
    const { rawItem } = item;
    const { callId } = rawItem;
    if (typeof callId !== "string" || callId.length === 0) return { ...native };
    let meant = meantBy.get(callId) ?? callId;
    if (hasLanded(meant)) {
      const next = [...notRun.keys()].find((own) => nativeCallIds.get(own) === callId);
      // A built-in call is known from its run-item alone.
      const isNewBuiltin = next === undefined && kind === "tool_called" && rawItem.type !== "function_call" && !(typeof rawItem.id === "string" && seenBuiltinItemIds.has(rawItem.id));
      if (isNewBuiltin) usedCallIds.set(callId, true);
      meant = next ?? (isNewBuiltin ? ownCallId(callId) : meant);
      meantBy.set(callId, meant);
    }
    notRun.delete(meant);
    return meant === callId ? { ...native } : { ...native, item: { ...item, rawItem: { ...rawItem, callId: meant } } };
  }

  /** The run has gone on: nothing waits any more for a call that the SDK has passed over. */
  function releaseNotRun(): void {
    const calls = [...notRun];
    notRun.clear();
    for (const [callId, tid] of calls) {
      awaitingRunItem.delete(callId);
      drainPendingTool(callId, tid);
    }
  }

  function resolvePendingTurnId(callId: string): string | undefined {
    const tid = turnIdByToolCallId.get(callId);
    return tid !== undefined && a.takes(tid) ? tid : undefined; // a turn that has closed takes no result any more
  }

  /**
   * After `a.toolDone` has fired for `callId` under `doneTurnId`, clear the
   * pending bookkeeping and — if the turn's pending set just drained to empty
   * — replay any stashed deferred round-close (Task 4b, INV-MSG). Shared by
   * the `function_call` `tool_output` arm and the built-in Shell/Apply-Patch
   * `tool_output` arm (the 2026-07-03 SDK-bump adaptation).
   */
  /**
   * The handoff round release (§8.0 item 14). Called at
   * `handoff_occurred`, after the executed transfer's `tool.done` drained, with
   * that transfer's round (the handoff's SOURCE round); and, item 14's second
   * trigger, after the `tool.done` of a transfer's result stamped
   * `executionStatus: "executed"` that arrived where its `handoff_occurred` was
   * due (agents-core 0.22.0: the handoff failed into its `errorFunction`), with
   * `reason` "no-run-item-at-failed-handoff". Each call of that round still
   * without a result that is a `function_call` this invoke started and that no
   * run-item has named stops being pending: it is carried as
   * `ext.openai.dropped-call {toolCallId, name, forTurnId, reason}`, never as
   * a `tool.done`. When nothing of the round is then pending, the deferred
   * close is released here (a `message.end`, then the deferred `turn.done`),
   * after that transfer's `tool.done`, so the carry sits inside the
   * source turn, before its terminal. Otherwise the close stays deferred until
   * the remaining results land, a host-fed error, or flush (INV-FLUSH (2)). A
   * call a run-item named (e.g. `tool_called`, `tool_approval_requested`) and a
   * pending call of any other kind stay pending. agents-core 0.18.0 streams a
   * `tool_called` for every function call it accepts before any tool runs,
   * resolves a handoff only after every function tool of its step returned,
   * and streams no run-item for a transfer call it ignores; a handoff input
   * filter can remove or reorder what streams, and the release follows the
   * stream.
   */
  function releaseDroppedCalls(
    sourceTurnId: string | undefined,
    reason: "no-run-item-at-handoff" | "no-run-item-at-failed-handoff",
  ): void {
    if (sourceTurnId === undefined) return;
    const pending = pendingToolsByTurn.get(sourceTurnId);
    if (pending === undefined || pending.size === 0) return;
    for (const callId of [...pending]) {
      const name = awaitingRunItem.get(callId);
      if (name === undefined) continue;
      a.emitExt("openai", "dropped-call", { toolCallId: callId, name, forTurnId: sourceTurnId, reason });
      awaitingRunItem.delete(callId);
      droppedCalls.set(callId, sourceTurnId);
      pending.delete(callId);
      turnIdByToolCallId.delete(callId);
    }
    if (pending.size > 0) return;
    pendingToolsByTurn.delete(sourceTurnId);
    maybeReleaseRound(sourceTurnId);
  }

  function drainPendingTool(callId: string, doneTurnId: string | undefined): void {
    if (doneTurnId === undefined) return;
    turnIdByToolCallId.delete(callId);
    const pending = pendingToolsByTurn.get(doneTurnId);
    if (pending === undefined) return;
    pending.delete(callId);
    if (pending.size === 0) pendingToolsByTurn.delete(doneTurnId);
    // The pending set just drained — emit the deferred message.end +
    // turn.done immediately after this tool.done, same push() batch
    // (INV-MSG: the message must still be open when tool.done lands, so
    // message.end waits for this too), unless a listed built-in call of the
    // round has yet to land (see "Built-in round attach").
    if (pending.size === 0) maybeReleaseRound(doneTurnId);
  }

  /** True if any shell command in `entries` timed out or exited non-zero. */
  function shellOutputHasError(entries: readonly OpenAIShellCallOutputContent[]): boolean {
    for (const entry of entries) {
      if (entry.outcome.type === "timeout") return true;
      if (entry.outcome.type === "exit" && entry.outcome.exitCode !== 0) return true;
    }
    return false;
  }

  /**
   * Map a `tool_output` run-item whose `rawItem` is a Shell, Apply-Patch, or
   * Computer-Use result (the 2026-07-03 SDK-bump adaptation;
   * `computer_call_result` added by the fixture-drift ratchet finding, same
   * date). These do NOT share `OpenAIFunctionCallResultItem`'s `output` shape
   * (a bare string / content-part union) — `shell_call_output.output` is an
   * ARRAY of per-command `{stdout,stderr,outcome}` records,
   * `apply_patch_call_output.output` is an optional bare string,
   * `computer_call_result.output` is a `{type:"computer_screenshot", data}`
   * base64-PNG record — so they need their OWN mapping, not
   * `toolOutputToAgBlocks` (that was the orphan hazard: calling the generic
   * function_call mapper on these shapes silently produced EMPTY content,
   * since none of these record types has the `.type === "text"` discriminant
   * `toolOutputToAgBlocks` checks for).
   */
  /** The texts of a function's result. One that the SDK marks as cut short loses known forms of keys, and so does one of a call that
   *  did not run: that is the reason of a refusal, the app's or an input guardrail's. */
  const wordsOf = (status: string | undefined, hasRun: boolean): ((text: string) => string) =>
    status === "incomplete" ? publicErrorText : hasRun ? failures.functionText : (text) => publicErrorText(failures.functionText(text));

  function driveBuiltinToolOutput(
    rawItem:
      | OpenAIShellCallResultItem
      | OpenAIApplyPatchCallResultItem
      | OpenAIComputerCallResultItem
      | OpenAIProgramCallResultItem,
    executionStatus: string | undefined,
  ): void {
    const toolCallId = rawItem.callId;
    const reported = hostRefused(toolCallId, executionStatus);
    // As for a function: a call that may have run before the server stopped.
    const serverSays = (text: unknown): string | undefined => (executionStatus === undefined ? forClient(text) : undefined);
    let content: AgBlock[];
    let outcome: ToolOutcome;
    let structuredContent: JsonValue | undefined;
    let providerMetadata: AgProviderMeta | undefined;
    if (rawItem.type === "shell_call_output") {
      content = [];
      const [first] = rawItem.output;
      const output: JsonValue = serverSays(first?.stderr) !== undefined && first !== undefined ? JsonValue.parse([{ ...first, stderr: serverSays(first.stderr) }].map((entry) => onlyKnown("shell_result_entry", JsonValue.parse(entry)))) : failures.shellOutput(JsonValue.parse(rawItem.output), (entry) => onlyKnown("shell_result_entry", entry), executionStatus === "executed", shellOutputHasError(rawItem.output) || rawItem.status === "incomplete");
      for (const entry of Array.isArray(output) ? output : []) {
        const text = isJsonObject(entry) ? [entry.stdout, entry.stderr].filter((s) => typeof s === "string" && s.length > 0).join("\n") : "";
        if (text.length > 0) content.push({ type: "text", text });
      }
      // 0.14.0: the NEW item-level `status` joins the per-command outcome
      // scan — `incomplete` (e.g. a truncated command list) must not fold as
      // success even when every command that DID run exited clean.
      // A refused call has the form of a tool that threw: one entry with no exit code.
      const [only, ...others] = rawItem.output;
      const refused = reported || (others.length === 0 && only?.stdout === "" && only.outcome.type === "exit" && only.outcome.exitCode === null && wasRefused(executionStatus, only.stderr));
      outcome = refused ? "denied" : shellOutputHasError(rawItem.output) || rawItem.status === "incomplete" ? "error" : "ok";
      // The full per-command record (stdout/stderr/exit code) is lossy to
      // collapse into text-only content — carry it verbatim as structuredContent
      // too (mirrors the function_call path's cache-marker precedent).
      structuredContent = output;
      // The outcome mapping alone cannot recover `status` ('in_progress' vs
      // 'completed' vs absent all map ok) — carry it verbatim, with caller.
      providerMetadata = openaiProviderMeta({
        caller: callerOf(rawItem.caller),
        status: rawItem.status,
        executionStatus,
      });
    } else if (rawItem.type === "computer_call_result") {
      // spec §8 item 20's extended discriminant: the screenshot is image data,
      // not text — land it as an AgBlock `image` block (AgSource's `base64` arm)
      // rather than dropping it via the text-only path. The SDK sends a
      // `data:<media type>;base64,<payload>` URL; AgSource's `base64` arm holds
      // the base64 text alone with its media type (SPEC.md:140, "must match
      // bytes"), so the header is split off. A value with no `data:` header
      // lands verbatim as image/png.
      const outputPd = rawItem.output?.providerData;
      const message: JsonValue | undefined = typeof outputPd?.message === "string" ? publicErrorText(outputPd.message) : outputPd?.message;
      const data: unknown = rawItem.output?.data;
      const screenshot: AgBlock[] = typeof data === "string" ? [{ type: "image", source: screenshotSource(data) }] : [];
      // A refused action (a declined approval, or an `onSafetyCheck` that
      // returns false) is the SDK's rejection result: its
      // `output.providerData.approvalStatus` is "rejected" and its screenshot is
      // the SDK's 1×1 placeholder. It closes `denied` (§8.0 item 20), with the
      // SDK's message as a text block before the image block. Every other
      // computer result closes `ok`.
      if (outputPd?.approvalStatus === "rejected") {
        if (typeof outputPd.message === "string") refusalWords = outputPd.message;
        const said = serverSays(outputPd.message);
        content = said !== undefined ? [{ type: "text", text: said }] : typeof message === "string" && message.length > 0 ? [{ type: "text", text: message }, ...screenshot] : screenshot;
        outcome = said !== undefined ? "error" : "denied";
      } else {
        content = screenshot;
        outcome = "ok";
      }
      // The SDK's own markers, verbatim: the run-item's `executionStatus`
      // (present only when the action ran), the refusal's
      // `output.providerData.approvalStatus` and `message`, and the item's
      // `providerData.acknowledgedSafetyChecks`.
      providerMetadata = openaiProviderMeta({
        executionStatus,
        approvalStatus: serverSays(outputPd?.message) !== undefined ? undefined : outputPd?.approvalStatus,
        message: serverSays(outputPd?.message) !== undefined ? undefined : message,
        acknowledgedSafetyChecks: rawItem.providerData?.acknowledgedSafetyChecks === undefined ? undefined : withCleanMessages(onlyKnown("acknowledgedSafetyChecks", carriedToolConfig(rawItem.providerData.acknowledgedSafetyChecks))),
      });
    } else if (rawItem.type === "program_output") {
      // 0.14.0 programmatic tool calling: bare-string output (mirrors the
      // apply_patch arm); the CLOSED status enum's `incomplete` -> error
      // (same rule as function_call_result — never success).
      outcome = rawItem.status === "incomplete" ? "error" : "ok";
      content = rawItem.output !== undefined && rawItem.output.length > 0 ? [{ type: "text", text: outcome === "error" ? publicErrorText(rawItem.output) : rawItem.output }] : [];
      providerMetadata = openaiProviderMeta({ executionStatus });
    } else {
      content = rawItem.output !== undefined && rawItem.output.length > 0 ? [{ type: "text", text: serverSays(rawItem.output) ?? failures.patchText(rawItem.status, rawItem.output, executionStatus === "executed") }] : [];
      outcome = reported ? "denied" : rawItem.status !== "failed" ? "ok" : wasRefused(executionStatus, rawItem.output) ? "denied" : "error";
      providerMetadata = openaiProviderMeta({ caller: callerOf(rawItem.caller), executionStatus });
    }
    const doneTurnId = resolvePendingTurnId(toolCallId);
    land({
      toolCallId,
      content: outcome === "ok" ? content : ofFailure(content),
      outcome,
      // A denied close carries no isError (§6 Pattern 4).
      ...(outcome === "denied" ? {} : { isError: outcome === "error" }),
      ...(structuredContent !== undefined ? { structuredContent } : {}),
      ...(providerMetadata !== undefined ? { providerMetadata } : {}),
      ...(doneTurnId !== undefined ? { turnId: doneTurnId } : (unmatchedResultOwner(toolCallId) ?? {})),
    });
    drainPendingTool(toolCallId, doneTurnId);
  }

  /** Synthesize `name` for the built-in discriminants that carry none on the
   *  wire (§8 quirk) — `shell_call`/`apply_patch_call`/`computer_call`/
   *  `program` have no `name` field at all; `hosted_tool_call` already
   *  carries a real one. (`program`'s wrapper-layer `RunToolCallItem.toolName`
   *  synthetic `'programmatic_tool_calling'` is deliberately NOT adopted —
   *  this facet derives names from the rawItem only; see
   *  {@link OpenAIProgramCallItem}.) */
  function builtinToolName(
    rawItem:
      | OpenAIShellCallItem
      | OpenAIApplyPatchCallItem
      | OpenAIComputerCallItem
      | OpenAIHostedToolCallItem
      | OpenAIProgramCallItem,
  ): string {
    return rawItem.type === "hosted_tool_call" ? rawItem.name : (BUILTIN_NAMES.get(rawItem.type) ?? rawItem.type);
  }

  /** Parse a JSON-string tool argument at the deserialization boundary,
   *  degrading gracefully (Tenet 6) rather than throwing on malformed input —
   *  mirrors `response.function_call_arguments.done`'s established degrade
   *  path (audit M46). */
  function parseJsonArguments(itemId: string | undefined, raw: string | undefined): JsonValue {
    if (raw === undefined || raw.length === 0) return {};
    try {
      const parsed = parseVendorJson(raw);
      // A capped value keeps the arguments, verbatim, on the ext carry.
      if (parsed.capped) unread("member", "malformed", "arguments", raw);
      return parsed.value;
    } catch {
      unread("member", "malformed", "arguments", raw);
      return {};
    }
  }

  /**
   * Map a `tool_called` run-item whose `rawItem` is one of OpenAI's native
   * built-in tool call shapes (Shell / Apply-Patch / Computer-Use / Hosted-tool
   * — the 2026-07-03 SDK-bump adaptation; `computer_call`
   * added by the fixture-drift ratchet finding, same date). Unlike
   * `function_call` (whose tool-start rides the raw `response.output_item.
   * added` stream — the authoritative source, canonical model A1), this
   * run-item wrapper is the SOLE source for these four: `shell_call`/
   * `apply_patch_call`/`computer_call` carry no per-fragment argument-delta
   * stream on this seam (no equivalent of
   * `response.function_call_arguments.delta` exists for them — the whole
   * action/operation arrives complete on this one wrapper), and
   * `hosted_tool_call` has no raw-wire literal AT ALL (see its own doc — it is
   * an agents-core-internal umbrella normalized only at this run-item layer).
   * Like every run-item, this wrapper lands AFTER its response's
   * `response.completed` (agents-core 0.18.0 streams a response's step items
   * after the raw loop, run.mjs:1935), so it attaches to the round its
   * terminal listed, whose close is deferred for it (see "Built-in round
   * attach"); it opens a response only when none has been seen for it (a
   * run-item that lands while its response is open joins that response).
   *
   * `shell_call`/`apply_patch_call`/`computer_call` are PENDING calls (their
   * result arrives via a LATER `tool_output` run-item, same Task-4b
   * deferred-round-close discipline as `function_call`) — registered via
   * `registerPendingTool`. `hosted_tool_call` is different: OpenAI's hosted
   * tools execute server-side within the SAME model turn, so the item is
   * already resolved (`output` present) by the time this wrapper streams —
   * `tool.start` + `tool.done` fire together from this ONE event (see its own
   * doc) — no pending registration.
   */
  /**
   * Did OpenAI (the provider) already execute this built-in call? →
   * `tool.start.providerExecuted` (SPEC:632; SPEC:496 "client MUST NOT
   * execute"). Per the installed runtime (agents-core 0.18.0
   * `dist/runner/modelOutputs.mjs`): `hosted_tool_call` always (resolved
   * server-side, :443); `program` always (programmatic tool calling is a hosted
   * tool, :23-28, whose `program_output` arrives in the MODEL output, :435-441);
   * `shell_call` only for a hosted-container shell ("Hosted container shell is
   * executed by the API provider", :511-517), which the item shows as
   * `providerData.environment.type` ≠ `"local"` (openai-node 7.22.0
   * `ResponseLocalEnvironment | ResponseContainerReference | null`, spread into
   * providerData by agents-openai's converter :1318). `computer_call` /
   * `apply_patch_call` run client-side → false (the key is then omitted).
   */
  function builtinProviderExecuted(
    rawItem:
      | OpenAIShellCallItem
      | OpenAIApplyPatchCallItem
      | OpenAIComputerCallItem
      | OpenAIHostedToolCallItem
      | OpenAIProgramCallItem,
  ): boolean {
    if (rawItem.type === "hosted_tool_call" || rawItem.type === "program") return true;
    if (rawItem.type === "shell_call") {
      const env = rawItem.providerData?.environment;
      return isJsonObject(env) && typeof env.type === "string" && env.type !== "local";
    }
    return false;
  }

  /**
   * The toolCallId of a `hosted_tool_call`: its item id when it has one. An
   * id-less item gets a derived id, `<name>_<invoke stem>_<n>` (INV-BLOCK,
   * SPEC:767: "Normalizers MUST mint collision-free **derived** ids when the
   * framework omits one"), never its `name`, which two items of one invoke
   * can share. An `mcp_approval_response` (which agents-core 0.18.0 builds
   * with no id, runner/mcpApprovals.mjs:39-49) is no call of its own: it
   * closes the request it answers (`driveApprovalAnswer`).
   */
  function hostedToolCallId(rawItem: OpenAIHostedToolCallItem): string {
    if (rawItem.id !== undefined && rawItem.id.length > 0) return rawItem.id;
    return `${rawItem.name}_${invokeStem}_${++derivedOrdinal}`;
  }

  /** The hosted-MCP kind of a `hosted_tool_call`, by its `name` or its
   *  `providerData.type` (agents-openai's converter matches either,
   *  openaiResponsesConverter.mjs:1066-1115). */
  function hostedMcpKind(
    rawItem: OpenAIHostedToolCallItem,
  ): "mcp_call" | "mcp_approval_request" | "mcp_approval_response" | undefined {
    const type: unknown = rawItem.providerData?.type;
    for (const kind of ["mcp_call", "mcp_approval_request", "mcp_approval_response"] as const) {
      if (rawItem.name === kind || type === kind) return kind;
    }
    return undefined;
  }

  /**
   * An `mcp_approval_response` run-item closes the request it answers
   * (`providerData.approval_request_id`) with exactly one `tool.done`:
   * outcome "ok" when `providerData.approve` is true, which records the
   * approval and not the result of the call it gates, and "denied" when it is
   * not. It creates no block of its own, and the `mcp_call` it gates is a
   * separate call under its own id. The request is a pending call of its
   * round in the same invoke (the onApproval flow); in a resuming invoke it
   * is unknown, and the answer lands as a leading result does
   * (`openTurnForLeadingResult`, INV-XINV). An answer's `reason` rides
   * tool.done providerMetadata. Three answers have nothing to close, and each
   * is carried on ext.openai.unparsed, less what `carriedToolConfig` omits:
   * one that names no request; a
   * second answer to a request this invoke already closed (agents-core
   * answers each request once, runner/mcpApprovals.mjs), which would close it
   * twice; and one naming a request this invoke does not hold while a
   * response is open, which no leading turn can take.
   */
  function driveApprovalAnswer(rawItem: OpenAIHostedToolCallItem): void {
    const requestId: unknown = rawItem.providerData?.approval_request_id;
    if (typeof requestId !== "string" || requestId.length === 0 || answeredRequests.has(requestId)) {
      unread("part", "unplaced", "mcp_approval_response", rawItem);
      return;
    }
    const reason: unknown = rawItem.providerData?.reason;
    const said = forClient(reason);
    const meta = openaiProviderMeta({
      reason: said === undefined && typeof reason === "string" && reason.length > 0 ? publicErrorText(reason) : undefined,
      caller: callerOf(rawItem.caller),
    });
    const doneTurnId = resolvePendingTurnId(requestId);
    const leading = doneTurnId === undefined ? openTurnForLeadingResult(requestId) : undefined;
    if (doneTurnId === undefined && leading === undefined) {
      unread("part", "unplaced", "mcp_approval_response", rawItem);
      return;
    }
    answeredRequests.add(requestId);
    land({
      toolCallId: requestId,
      content: said !== undefined ? [{ type: "text", text: said }] : [],
      outcome: said !== undefined ? "error" : rawItem.providerData?.approve === true ? "ok" : "denied",
      ...(said !== undefined ? { isError: true } : {}),
      ...(meta !== undefined ? { providerMetadata: meta } : {}),
      ...(doneTurnId !== undefined ? { turnId: doneTurnId } : leading),
    });
    drainPendingTool(requestId, doneTurnId);
  }

  /**
   * A hosted call's input. agents-openai's converter keeps a hosted item's
   * fields in `providerData` (SPEC:965: a native value is never dropped
   * silently):
   *  - its `arguments` (top-level when present, else in providerData — the
   *    MCP kinds);
   *  - else a web_search's `action` without its `sources`, which are the
   *    call's result, not its input;
   *  - else a file_search's `queries`;
   *  - else a code_interpreter's `code` and `container_id` (its call payload
   *    without its `outputs`, the program precedent).
   */
  function hostedInput(rawItem: OpenAIHostedToolCallItem): JsonValue {
    const pd = rawItem.providerData;
    const args: unknown = rawItem.arguments ?? pd?.arguments;
    if (typeof args === "string") return parseJsonArguments(rawItem.id, args);
    const action = pd?.action;
    if (isJsonObject(action)) {
      // `fromEntries` defines each member; an assignment could set the copy's prototype.
      return onlyKnown("web_search_action", carriedToolConfig(withCleanLink(Object.fromEntries(Object.entries(action).filter(([k]) => k !== "sources" && k !== "__proto__")))));
    }
    if (rawItem.name === "file_search_call" && pd?.queries !== undefined) return JsonValue.parse({ queries: pd.queries });
    if (rawItem.name === "code_interpreter_call" && (pd?.code !== undefined || pd?.container_id !== undefined)) {
      return JsonValue.parse({
        ...(pd?.code !== undefined ? { code: pd.code } : {}),
        ...(pd?.container_id !== undefined ? { container_id: pd.container_id } : {}),
      });
    }
    return {};
  }

  /** What a program gave: a text that it printed (of one that failed without known forms of keys), or a picture. Nothing for an
   *  empty text, and for an output that can't be read, which a notice names. */
  function programOutput(output: JsonValue, hasFailed: boolean): AgBlock | undefined {
    const read = isJsonObject(output) ? onlyKnown("code_interpreter_outputs", [output]) : undefined;
    const known = Array.isArray(read) ? read[0] : undefined;
    if (!isJsonObject(known)) {
      unread("part", "malformed", undefined, output);
      return undefined;
    }
    const { type, logs, url, ...more } = known; // more: what the app asked for with `carryOriginal`
    const unused = type === "logs" ? { url } : type === "image" ? { logs } : {};
    for (const [name, value] of Object.entries(unused)) if (value !== undefined) unread("member", "unplaced", name, value);
    const beside = Object.keys(more).length > 0 ? { _meta: AgMeta.parse({ "openai/output": more }) } : {};
    if (type === "logs" && typeof logs === "string") return logs !== "" ? { type: "text", text: hasFailed ? publicErrorText(logs) : logs, ...beside } : undefined;
    const source = type === "image" && typeof url === "string" && /^(?:https?|data):/i.test(url) ? mediaSource(/^data:/i.test(url) ? dataOf(url) : publicLink(url)) : undefined; // a client opens it
    if (source !== undefined) return { type: "image", source, ...beside };
    const isNamed = isJsonObject(output) && ((type === undefined && output.type !== undefined) || (url === undefined && output.url !== undefined));
    if (!isNamed) unread("part", type === "logs" || type === "image" || type === undefined ? "malformed" : "unknown", type, output);
    return undefined;
  }

  /**
   * A hosted call's result: its `output` (an image_generation result, which
   * is base64 image data, as a file block; any other as text), a
   * web_search's `sources`, an mcp_list_tools listing and a file_search's
   * `results` as data blocks, a code_interpreter's `outputs` as text and image
   * blocks, and its outcome. The outcome is "error" when the native status is `failed` or
   * `incomplete`, as a shell, program or function result's `incomplete` is
   * (and an apply-patch result's `failed`); for an mcp_call, whose top-level
   * status the converter always sets to "completed", the status in
   * providerData. It is also "error" when the item carries a non-null
   * `error`, an empty string included, even with a `completed` status. Any
   * other status (`in_progress`,
   * `searching`, `interpreting`, …) closes "ok"; a status other than
   * `completed` rides tool.done providerMetadata.status verbatim.
   */
  function hostedResult(rawItem: OpenAIHostedToolCallItem): {
    content: AgBlock[];
    outcome: ToolOutcome;
    isError?: true;
    errorText?: string;
    errorCode?: string;
    providerMetadata?: AgProviderMeta;
  } {
    const pd = rawItem.providerData;
    const status: unknown = hostedMcpKind(rawItem) === "mcp_call" ? (pd?.status ?? rawItem.status) : rawItem.status;
    // An mcp_call's `error` is an object on the wire (openai-node 7.22.0
    // McpToolCallError: a protocol or HTTP error {code, message, type}, or a
    // tool execution error {content, type}). failures.ts says what of it goes out.
    // An empty string is an error too, and rides providerMetadata.
    const error: unknown = pd?.error;
    const hasFailed = status === "failed" || status === "incomplete" || (error !== undefined && error !== null);
    const content: AgBlock[] = [];
    const isImage = rawItem.name === "image_generation_call" && (!hasFailed || isBase64(String(rawItem.output)));
    const output: unknown = typeof rawItem.output === "string" && hasFailed && !isImage ? failures.failedOutput(rawItem.output) : rawItem.output;
    if (typeof output === "string" && output.length > 0) {
      const mediaType = isImage ? imageResultMediaType(pd, output) : "";
      content.push(
        isImage
          ? // Bytes that nothing names as a picture stay a file: a client couldn't show them.
            { type: mediaType.startsWith("image/") ? "image" : "file", source: { type: "base64", mediaType, data: output } }
          : { type: "text", text: output },
      );
    }
    const action = pd?.action;
    if (isJsonObject(action) && Array.isArray(action.sources)) {
      const sources = action.sources.map((part) => (hasFailed ? cleanPart(withCleanLink(part)) : withCleanLink(part)));
      content.push({ type: "data", name: "web_search_sources", data: onlyKnown("web_search_sources", sources) });
      nameSources((hasFailed ? sources : action.sources).flatMap((part) => searchedPage(part) ?? []));
    }
    const tools = pd?.tools;
    if (carry.carryToolList && rawItem.name === "mcp_list_tools" && Array.isArray(tools)) {
      content.push({ type: "data", name: "mcp_list_tools", data: JsonValue.parse(tools) });
    }
    const results = pd?.results;
    // What a web search found, if the app asked the API for it: only the sources have a place here.
    if (rawItem.name === "web_search_call" && results !== undefined && results !== null) unread("member", "unknown", "results", results);
    if (rawItem.name === "file_search_call" && Array.isArray(results)) {
      content.push({ type: "data", name: "file_search_results", data: onlyKnown("file_search_results", results.map(withCleanLink)) });
    }
    const outputs = pd?.outputs;
    if (rawItem.name === "code_interpreter_call" && Array.isArray(outputs)) {
      content.push(...outputs.flatMap((output) => programOutput(output, hasFailed) ?? []));
    }
    const { text: errorText, code: errorCode, object: errorObject } = failures.hostedError(error);
    // An image_generation result's own fields (revised prompt, size, quality,
    // background, action, format) ride tool.done providerMetadata verbatim.
    const image = rawItem.name === "image_generation_call" ? pd : undefined;
    const imageField = (k: string): JsonValue | undefined => {
      const v = image?.[k];
      return v === null || v === undefined ? undefined : hasFailed ? cleanPart(v) : v;
    };
    const providerMetadata = openaiProviderMeta({
      status: typeof status === "string" && status.length > 0 && status !== "completed" ? status : undefined,
      error: errorObject ?? (error === "" ? "" : undefined),
      revised_prompt: imageField("revised_prompt"),
      size: imageField("size"),
      quality: imageField("quality"),
      background: imageField("background"),
      action: imageField("action"),
      output_format: imageField("output_format"),
      svg_usage: image?.svg_usage !== undefined && hasCount(image.svg_usage) ? onlyKnown("svg_usage", image.svg_usage) : undefined,
    });
    const meta = providerMetadata !== undefined ? { providerMetadata } : {};
    if (hasFailed) {
      return {
        content: ofFailure(content),
        outcome: "error",
        isError: true,
        ...(errorText !== undefined ? { errorText } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...meta,
      };
    }
    return { content, outcome: "ok", ...meta };
  }

  /** A notice for each part of a function result that can't be read, right after that call's tool.done. */
  function carryUnmappedParts(toolCallId: string, parts: JsonValue[]): void {
    for (const part of parts) {
      unread("part", "malformed", isJsonObject(part) ? part.type : undefined, part);
    }
  }

  // ── A hosted call while the reply streams (SPEC §8.0 item 20) ──
  // Its card opens where the stream announces it, before the text that uses its result, and is whole with its item. The
  // run-item, which comes after the reply, then adds nothing. Without either raw event it brings the card, as for a call
  // whose raw item has no id.
  const announced = new RecentSet<string>(); // has its card
  const finished = new RecentSet<string>(); // has its result, too
  /** The API's item as the SDK's converter makes it (agents-openai 0.25.0, openaiResponsesConverter.mjs). */
  function asHosted(item: unknown): OpenAIHostedToolCallItem | undefined {
    if (!isJsonObject(item) || typeof item.id !== "string" || item.id === "" || typeof item.type !== "string" || !LIVE_HOSTED.has(item.type)) return undefined;
    const { status, output, result, caller, ...own } = item;
    const isMcp = item.type === "mcp_call" || item.type === "mcp_list_tools";
    const said: unknown = item.type === "mcp_call" ? output : result;
    const from: OpenAIToolCaller | undefined = isJsonObject(caller) ? (caller.type === "program" && typeof caller.caller_id === "string" ? { type: "program", callerId: caller.caller_id } : { type: "direct" }) : undefined;
    return {
      type: "hosted_tool_call",
      id: item.id,
      name: item.type,
      status: isMcp ? "completed" : typeof status === "string" ? status : "completed",
      ...(typeof said === "string" ? { output: said } : {}),
      ...(from !== undefined ? { caller: from } : {}),
      providerData: { ...own, ...(isMcp && status !== undefined ? { status } : {}) },
    };
  }
  /** Why a hosted call failed stands in the API's items before the call's result is made of one: a copy can come in between. */
  function noteHostedFailure(item: unknown): void {
    if (!isJsonObject(item) || typeof item.type !== "string" || !LIVE_HOSTED.has(item.type)) return;
    const { error, status, output } = item;
    failures.hostedError(error);
    if (typeof output === "string" && (status === "failed" || status === "incomplete" || (error !== undefined && error !== null))) failures.failedOutput(output);
  }
  /** Whether an announcement has all that the card shows, since a card can't be amended. A call to a hosted MCP server needs
   *  the names of tool and server, and the word on its approval, also when that says that there was none. */
  function isWholeAnnouncement({ name, providerData }: OpenAIHostedToolCallItem): boolean {
    const has = (member: string): boolean => typeof providerData?.[member] === "string" && providerData[member] !== "";
    const saysApproval = providerData?.["approval_request_id"] !== undefined;
    return (name !== "mcp_call" || (has("name") && saysApproval)) && ((name !== "mcp_call" && name !== "mcp_list_tools") || has("server_label"));
  }
  function openHosted(call: OpenAIHostedToolCallItem): string | undefined {
    const { id } = call;
    if (id === undefined || announced.has(id)) return id;
    ensureResponseOpen();
    if (msgId === undefined) return undefined;
    announced.add(id);
    startHosted(call, hostedMcpKind(call), id, msgId);
    return id;
  }
  function announceHosted(item: unknown): void {
    const call = asHosted(item);
    if (call !== undefined && isWholeAnnouncement(call)) openHosted(call);
  }
  function finishHosted(item: unknown): void {
    const call = asHosted(item);
    if (call?.id === undefined || finished.has(call.id) || turnId === undefined) return;
    const id = openHosted(call);
    if (id === undefined) return;
    finished.add(id);
    const input = hostedInput(call);
    a.toolArgsDelta(id, JSON.stringify(input));
    a.toolArgsAssembled(id, input);
    land({ toolCallId: id, ...hostedResult(call), turnId });
  }

  function startHosted(
    rawItem: OpenAIShellCallItem | OpenAIApplyPatchCallItem | OpenAIComputerCallItem | OpenAIHostedToolCallItem | OpenAIProgramCallItem,
    mcpKind: ReturnType<typeof hostedMcpKind>,
    toolCallId: string,
    messageId: string,
  ): void {
    // An MCP call or approval request is named by the MCP tool it calls
    // (`providerData.name`); the item's own name is the umbrella (`mcp_call` /
    // `mcp_approval_request`), which rides providerMetadata.type.
    const mcpToolName: unknown = mcpKind !== undefined ? rawItem.providerData?.name : undefined;
    const name = typeof mcpToolName === "string" && mcpToolName.length > 0 ? mcpToolName : builtinToolName(rawItem);
    // Caller provenance (0.14.0): typed only on the shapes the wire declares
    // it for — computer_call and program carry none (protocol.d.ts).
    const caller =
      rawItem.type === "shell_call" || rawItem.type === "apply_patch_call" || rawItem.type === "hosted_tool_call"
        ? rawItem.caller
        : undefined;
    // An mcp_call that an approval gated names that request (verbatim).
    const approvalRequestId: unknown = mcpKind === "mcp_call" ? rawItem.providerData?.approval_request_id : undefined;
    const approvedBy = typeof approvalRequestId === "string" && approvalRequestId.length > 0 ? approvalRequestId : undefined;
    // What OpenAI warns of before a computer action: the person who is asked should read it.
    noteWarning(toolCallId, rawItem);
    const warned = rawItem.type === "computer_call" ? warnings.get(toolCallId) : undefined;
    const checks = Array.isArray(warned) ? carriedToolConfig(warned.filter(isJsonObject)) : [];
    const pendingSafetyChecks = Array.isArray(checks) && checks.length > 0 ? withCleanMessages(onlyKnown("acknowledgedSafetyChecks", checks)) : undefined;
    if (warned !== undefined && !(Array.isArray(warned) && warned.every(isJsonObject))) unread("part", "malformed", "pending_safety_checks", null);
    const startMeta = openaiProviderMeta({ caller: callerOf(caller), type: mcpKind, approval_request_id: approvedBy, pendingSafetyChecks });
    // An MCP item's server label (SPEC tool.start.serverName).
    const serverLabel: unknown = rawItem.type === "hosted_tool_call" ? rawItem.providerData?.server_label : undefined;
    a.toolStart({
      toolCallId,
      name,
      ...(typeof serverLabel === "string" && serverLabel.length > 0 ? { serverName: serverLabel } : {}),
      ...(approvedBy !== undefined ? { approvalCallId: approvedBy } : {}),
      ...(rawItem.id !== undefined ? { itemId: rawItem.id } : {}),
      ...(startMeta !== undefined ? { providerMetadata: startMeta } : {}),
      // See builtinProviderExecuted().
      ...(builtinProviderExecuted(rawItem) ? { providerExecuted: true } : {}),
      messageId,
    });
  }

  function driveBuiltinToolCalled(
    rawItem:
      | OpenAIShellCallItem
      | OpenAIApplyPatchCallItem
      | OpenAIComputerCallItem
      | OpenAIHostedToolCallItem
      | OpenAIProgramCallItem,
  ): void {
    const mcpKind = rawItem.type === "hosted_tool_call" ? hostedMcpKind(rawItem) : undefined;
    if (rawItem.type === "hosted_tool_call" && mcpKind === "mcp_approval_response") {
      driveApprovalAnswer(rawItem);
      return;
    }
    // The listed item this run-item is (see "Built-in round attach").
    const key = rawItem.id;
    if (rawItem.id !== undefined) seenBuiltinItemIds.add(rawItem.id);
    const toolCallId = rawItem.type === "hosted_tool_call" ? hostedToolCallId(rawItem) : rawItem.callId;
    // A run-item that lands after its round's terminal attaches to that round;
    // one that lands while a response is open belongs to it. A hosted call
    // that no round claims while no response is open (not a 0.18.0 shape: a
    // resuming invoke leads with a tool result or an approval's answer) opens
    // its turn as a leading tool result does (`openTurnForLeadingResult`), in
    // an assistant message of its own, `<toolCallId>:call`, closed after the
    // call: the response that follows then opens its own message in that
    // turn, with its model. A leading client-executed or tool-search call
    // keeps the response open.
    const late = lateBuiltinRound(key);
    // openTurnForLeadingResult returns undefined while a response is open.
    const leading = late === undefined && rawItem.type === "hosted_tool_call" ? openTurnForLeadingResult(toolCallId) : undefined;
    const callMsgId = leading !== undefined ? `${toolCallId}:call` : undefined;
    if (leading !== undefined && callMsgId !== undefined) {
      a.openMessage({ id: callMsgId, role: "assistant", turnId: leading.turnId, threadId });
    } else if (late === undefined) {
      ensureResponseOpen();
    }
    const ownerMsgId = late !== undefined ? late.mId : (callMsgId ?? msgId);
    const ownerTurnId = late !== undefined ? late.tid : (leading?.turnId ?? turnId);
    if (ownerMsgId === undefined) return; // unreachable post-ensure; satisfies narrowing
    if (!announced.has(toolCallId)) startHosted(rawItem, mcpKind, toolCallId, ownerMsgId);
    if (finished.has(toolCallId)) return drainListedBuiltin(key);
    const action = actionOf(rawItem);
    const input: JsonValue =
      action !== undefined
        ? onlyKnown(action.kind, action.value)
        : rawItem.type === "program"
          ? // The call's whole wire payload, verbatim (the shell/apply-patch
            // precedent): `code` is the model-authored program source.
            {
              ...(rawItem.code !== undefined ? { code: rawItem.code } : {}),
              ...(rawItem.fingerprint !== undefined ? { fingerprint: rawItem.fingerprint } : {}),
            }
          : rawItem.type === "hosted_tool_call" ? hostedInput(rawItem) : {};
    a.toolArgsDelta(toolCallId, JSON.stringify(input));
    a.toolArgsAssembled(toolCallId, input);
    shown.set(toolCallId, givenTo(rawItem));
    if (rawItem.type === "hosted_tool_call" && mcpKind === "mcp_approval_request") {
      // Not resolved: the request stays a pending call of its round until its
      // answer closes it; with no answer, the round flushes paused naming its
      // ask (§8.0 items 14 and 20, INV-FLUSH (2)).
      if (callMsgId !== undefined) a.closeMessage(callMsgId);
      registerPendingToolFor(ownerTurnId, toolCallId);
      drainListedBuiltin(key);
      return;
    }
    if (rawItem.type === "hosted_tool_call") {
      const doneTurnId = late?.tid ?? leading?.turnId;
      land({ toolCallId, ...hostedResult(rawItem), ...(doneTurnId !== undefined ? { turnId: doneTurnId } : {}) });
      if (callMsgId !== undefined) a.closeMessage(callMsgId);
      drainListedBuiltin(key);
      return;
    }
    registerPendingToolFor(ownerTurnId, toolCallId);
    // Its run-item has landed; the round now waits on its result.
    drainListedBuiltin(key);
  }

  /**
   * Resolve the correlation id for a `tool_search_call`/`tool_search_output`
   * pair — matches agents-core 0.12.0's own id-fallback chain exactly
   * (`dist/tooling.mjs`'s `getToolSearchProviderCallId`/`getToolSearchMatchKey`:
   * `providerData.call_id ?? providerData.callId ?? call_id ?? callId ?? id`),
   * with providerData fields checked FIRST. Stops short of the SDK's blind FIFO
   * positional fallback (used by the real runtime only when NEITHER a field NOR
   * `id` resolves on EITHER side of a pairing — not something this per-event
   * facet can safely replicate: blindly popping the oldest pending call would
   * risk silently correlating two UNRELATED tool_search calls with no supporting
   * id at all). Returns undefined when genuinely unresolvable — the caller
   * degrades to `ext.openai.unparsed` rather than fabricating a correlation id
   * (Tenet 6).
   */
  function resolveToolSearchCallId(
    rawItem: OpenAIToolSearchCallItem | OpenAIToolSearchOutputItem,
  ): string | undefined {
    const providerData = rawItem.providerData;
    if (isJsonObject(providerData)) {
      if (typeof providerData.call_id === "string" && providerData.call_id.length > 0) return providerData.call_id;
      if (typeof providerData.callId === "string" && providerData.callId.length > 0) return providerData.callId;
    }
    if (typeof rawItem.call_id === "string" && rawItem.call_id.length > 0) return rawItem.call_id;
    if (typeof rawItem.callId === "string" && rawItem.callId.length > 0) return rawItem.callId;
    if (typeof rawItem.id === "string" && rawItem.id.length > 0) return rawItem.id;
    return undefined;
  }

  type SearchItem = OpenAIToolSearchCallItem | OpenAIToolSearchOutputItem;
  const hasSearchCallId = (item: SearchItem): boolean => resolveToolSearchCallId({ ...item, id: undefined }) !== undefined;
  /** The SDK keeps where a search ran in `providerData`. */
  const ranAtOpenai = (item: SearchItem): boolean => (item.execution ?? item.providerData?.execution) === "server";

  /** The result's item id -> the search's, and those searches. See {@link noteSearches}. */
  const searchByResult = new Map<string, string>();
  const pairedSearches = new Set<string>();
  const unclearResults = new Set<string>();

  /**
   * OpenAI's own search has no call id (`call_id: null`). Its call and its result have an `id` each, the two differ, and the
   * SDK pairs them nowhere. The finished reply lists a result after its search. So a result belongs to the search before it, if
   * only one is there that has none yet. With two, nothing says which, also not for the results after it, and none is guessed.
   * One with no search before it is no search's.
   */
  function noteSearches(output: unknown): void {
    let open: string[] = [];
    let isUnclear = false;
    for (const item of Array.isArray(output) ? output : []) {
      if (!isJsonObject(item) || (item.type !== "tool_search_call" && item.type !== "tool_search_output")) continue;
      const { id, call_id: callId } = item;
      if (typeof id !== "string" || id === "" || (typeof callId === "string" && callId !== "")) continue;
      if (item.type === "tool_search_call") {
        open.push(id);
        continue;
      }
      isUnclear ||= open.length > 1;
      const [search] = open;
      if (isUnclear || search === undefined) unclearResults.add(id);
      else {
        searchByResult.set(id, search);
        pairedSearches.add(search);
      }
      open = [];
    }
  }

  /**
   * Map a `tool_search_called` run-item (fixture-drift ratchet disposition,
   * 2026-07-03 — the manifest's four `tool_search_*` entries flip from
   * `carried` to `handled`). A DEDICATED event name, not a `tool_called`
   * reuse (see `OpenAIToolSearchCalledEvent`'s doc) — this run-item wrapper
   * is the SOLE tool-start source (no raw-stream literal exists for it, same
   * rationale as `hosted_tool_call`/shell/apply-patch/computer). `arguments`
   * (`z.ZodUnknown`) is carried through verbatim like `computer_call`'s
   * `action`/`actions` (never JSON.parsed — it is not a JSON STRING like
   * `FunctionCallItem.arguments`). Registers as a PENDING tool (Task 4b
   * discipline) — the paired `tool_search_output_created` typically lands in
   * the SAME step (server-hosted execution, or synchronously-resolved client
   * execution — see the file header's wire-truth citations), but if the
   * call's execution can't be resolved this turn (no client `toolSearchTool`
   * configured and no immediate hosted-server output), it may never arrive —
   * the existing INV-FLUSH stream-truncation handling degrades that exactly
   * like any other unresolved pending tool call, no special-casing needed.
   */
  function driveToolSearchCalled(rawItem: OpenAIToolSearchCallItem): void {
    if (rawItem.id !== undefined) seenBuiltinItemIds.add(rawItem.id);
    const toolCallId = resolveToolSearchCallId(rawItem);
    if (toolCallId === undefined) {
      // Genuinely unresolvable correlation id — never fabricate one (Tenet 6),
      // and open no turn for it: the carry is not block content.
      unread("part", "malformed", "tool_search_call", rawItem);
      drainListedBuiltin(rawItem.id);
      return;
    }
    // A run-item that lands after its round's terminal attaches to that round
    // (see "Built-in round attach").
    const late = lateBuiltinRound(rawItem.id);
    if (late === undefined) ensureResponseOpen();
    const ownerMsgId = late !== undefined ? late.mId : msgId;
    const ownerTurnId = late !== undefined ? late.tid : turnId;
    if (ownerMsgId === undefined) return; // unreachable post-ensure; satisfies narrowing
    a.toolStart({
      toolCallId,
      name: "builtin:tool_search",
      ...(rawItem.id !== undefined ? { itemId: rawItem.id } : {}),
      // The item says where it ran — only `execution:"server"` is the
      // provider's (SPEC:496); "client" (the SDK's own loader / a custom
      // execute()) and absent leave the key off.
      ...(ranAtOpenai(rawItem) ? { providerExecuted: true } : {}),
      messageId: ownerMsgId,
    });
    const input: JsonValue = JsonValue.parse(rawItem.arguments ?? {});
    a.toolArgsDelta(toolCallId, JSON.stringify(input));
    a.toolArgsAssembled(toolCallId, input);
    // No turn waits for a result that couldn't be told to be this search's.
    if (hasSearchCallId(rawItem) || !ranAtOpenai(rawItem) || pairedSearches.has(toolCallId)) registerPendingToolFor(ownerTurnId, toolCallId);
    else if (ownerTurnId !== undefined) turnIdByToolCallId.set(toolCallId, ownerTurnId);
    drainListedBuiltin(rawItem.id);
  }

  /** The search that a result belongs to, if anything says it. */
  function searchOf(rawItem: OpenAIToolSearchOutputItem): string | undefined {
    if (hasSearchCallId(rawItem)) return resolveToolSearchCallId(rawItem);
    const { id } = rawItem;
    if (id !== undefined && unclearResults.has(id)) return undefined;
    return (id !== undefined ? searchByResult.get(id) : undefined) ?? resolveToolSearchCallId(rawItem);
  }

  /**
   * Without the app's `carryToolList` the block holds only the names ({@link foundNames}).
   *
   * Map a `tool_search_output_created` run-item — the paired completion (see
   * `OpenAIToolSearchOutputItem`'s doc). `tools` is a structured retrieval
   * listing (tool references/definitions), never natural-language text —
   * carried as a single AgBlock `data` block, a hosted MCP entry by its listing
   * members (see `MCP_ENTRY_MEMBERS`), the other entries with the omissions
   * `carriedToolConfig` names (the spec's escape
   * hatch for structured non-text tool content) rather than inventing a text
   * rendering with no wire precedent; the block keeps the listing's structure
   * (unlike `shell_call_output`'s lossy stdout/stderr join), so no
   * separate `structuredContent` duplicate is needed. No error discriminant
   * exists on this wire's free-form `status` string — mirrors
   * `computer_call_result`'s identical precedent: every occurrence maps to
   * `outcome:"ok"`.
   */
  function driveToolSearchOutput(rawItem: OpenAIToolSearchOutputItem): void {
    const toolCallId = searchOf(rawItem);
    if (toolCallId === undefined) {
      unread("part", "unplaced", "tool_search_output", rawItem);
      return;
    }
    const content: AgBlock[] = [{ type: "data", name: "tool_search_results", data: carry.carryToolList ? carriedToolConfig(rawItem.tools) : foundNames(rawItem.tools) }];
    const doneTurnId = resolvePendingTurnId(toolCallId);
    // agents-core 0.18.0 discovery attribution (`toolSearchAgentName`) — the
    // ONE protocol delta in the 0.17.0→0.18.0 span. Carried verbatim on the
    // tool lifecycle that already surfaces this search's attribution, following
    // the `executionStatus` precedent (`tool.done` providerMetadata, dropped
    // entirely when absent — `openaiProviderMeta` returns `undefined` for an
    // all-undefined bag, so an output without it is byte-identical to the
    // pre-0.18.0 emission). Read through `unknown` + a typeof guard: this is
    // the deserialization boundary, where a non-string would otherwise reach
    // `AgProviderMeta.parse`.
    const rawAgentName: unknown = rawItem.toolSearchAgentName;
    // agents-core 0.20.0 adds the hosted MCP names this search established
    // (`toolSearchMcpToolNames`), carried the same way: an array of strings,
    // verbatim; anything else at this boundary is no carry.
    const rawMcpNames: unknown = rawItem.toolSearchMcpToolNames;
    const mcpNames =
      Array.isArray(rawMcpNames) && rawMcpNames.every((v) => typeof v === "string") ? JsonValue.parse(rawMcpNames) : undefined;
    const searchMeta = openaiProviderMeta({
      toolSearchAgentName: typeof rawAgentName === "string" ? rawAgentName : undefined,
      toolSearchMcpToolNames: carry.carryToolList ? mcpNames : undefined,
    });
    land({
      toolCallId,
      content,
      outcome: "ok",
      ...(searchMeta !== undefined ? { providerMetadata: searchMeta } : {}),
      ...(doneTurnId !== undefined ? { turnId: doneTurnId } : (unmatchedResultOwner(toolCallId) ?? {})),
    });
    drainPendingTool(toolCallId, doneTurnId);
  }

  /**
   * Map the synthetic `__host_error__` sentinel (host feeds it on
   * `MaxTurnsExceededError`) to a terminal `turn.error{code, message, usage}`.
   *  - The run's turn is open: it closes as this error, with the usage of its replies.
   *  - The same, and it holds the close of a cut or blocked reply: that `turn.done`, with this error in its outcome.
   *  - A question is open: the turn closes as paused first, and the error gets a turn of its own.
   *  - No turn is open (none began, or the last one has closed, also with an error of the API's): a turn of its own too.
   */
  function driveHostError(event: OpenAIHostError): void {
    const guardrail = trippedGuardrail(event);
    // The app's own second word on the same end: the first one decides.
    if (a.hasHostError) {
      if (guardrail !== undefined && lastReplyTurnId !== undefined) recordTrippedGuardrail(guardrail, lastReplyTurnId);
      unread("event", "unplaced", event.type, { ...event });
      return;
    }
    // What the app has reported in the run's turn closes with the run's error; one that is still open stands in the app's own paused turn.
    hostAsks = [];
    isOwnTurn = false;
    const held = releaseReplies(); // an approval that is open closes the turn as paused
    // How the model ended the run stays in the close, with the app's error in it (SPEC §8.0 host obligation 1).
    const refusal = refusedAlone && turnId === undefined && a.openRun !== undefined && a.lastDone?.finishReason === "refusal" ? a.lastDone : undefined;
    if (turnId !== undefined) closeResponse();
    // Before a turn is opened for the error, so it follows the blocked reply.
    if (guardrail !== undefined && lastReplyTurnId !== undefined) recordTrippedGuardrail(guardrail, lastReplyTurnId);
    // No turn yet, or the run's turn is closed: the error gets one of its own.
    if (a.openRun === undefined) a.openTurn(`turn_${invokeStem}_${++turnCounter}`, threadId);
    if (guardrail !== undefined && a.openRun !== undefined) recordTrippedGuardrail(guardrail, a.openRun);
    const usage = hostErrorUsage(event.usage);
    a.closeHostError({
      // The app's own text: it always goes out.
      message: said.clean(event.message),
      code: publicErrorCode(event.code),
      ...(usage !== undefined ? { usage } : {}),
    }, held ?? refusal);
    pendingToolsByTurn.clear();
  }

  /** Closes a turn as an error that ends the run, unless another round follows. */
  function closeRunError(tid: string, fields: Parameters<typeof a.closeTurnError>[1]): void {
    sealReplies();
    a.closeTurnError(tid, fields);
    pendingToolsByTurn.delete(tid); // nothing waits for its calls any more
  }

  /** The guardrail a host error names. A member of another shape is not carried:
   *  it is the host's own data and can be private, so the ext event only names it. */
  function trippedGuardrail(event: OpenAIHostError): { target: "input" | "output"; name?: string } | undefined {
    const member: unknown = event.guardrail;
    if (member === undefined) return undefined;
    if (isJsonObject(member) && (member.type === "input" || member.type === "output")) {
      const { type: target, name } = member;
      return { target, ...(typeof name === "string" && name.length > 0 ? { name } : {}) };
    }
    unread("member", "malformed", "guardrail", event.guardrail);
    return undefined;
  }

  /** Once for each guardrail: a host can pass the same error twice. */
  function recordTrippedGuardrail(guardrail: { target: "input" | "output"; name?: string }, tid: string): void {
    const key = JSON.stringify([guardrail.target, guardrail.name ?? null]);
    if (recordedGuardrails.has(key)) return;
    recordedGuardrails.add(key);
    a.emit({
      type: "guardrail.result",
      turnId: tid,
      target: guardrail.target,
      passed: false,
      // The run ended. Not "block": the text was already sent.
      action: "terminate",
      ...(guardrail.name !== undefined ? { guardrailName: guardrail.name } : {}),
    });
  }

  /**
   * The sentinel's `usage` is host-built, and nothing checks it on the way in.
   * It reaches turn.error as the host built it, every key in its order, except
   * that no own `__proto__` key survives at any depth (SPEC §13.7):
   * `JsonValue.parse` drops that key and keeps the rest. A usage that is not an
   * AgUsage once that key is dropped is not put on turn.error; it rides
   * ext.openai.unparsed.
   */
  function hostErrorUsage(usage: AgUsage | undefined): AgUsage | undefined {
    if (usage === undefined) return undefined;
    const carried = JsonValue.parse(usage);
    if (isAgUsage(carried)) return carried;
    unread("member", "malformed", "usage", carried);
    return undefined;
  }

  /** Drive the engine from one (already-narrowed) OpenAIStreamEvent. */
  function drive(event: OpenAIStreamEvent): void {
    if (event.type === OPENAI_HOST_DENIED) {
      refusedCalls.add(event.toolCallId);
      return;
    }
    if (event.type === OPENAI_HOST_ASK) {
      driveHostAsk(event);
      return;
    }
    if (event.type === "agent_updated_stream_event") {
      speaker = event.agent.name;
      return;
    }
    if (event.type === "__host_error__") {
      driveHostError(event);
      return;
    }
    if (event.type === "__host_cancelled__") return; // `push` handles it
    if (event.type === "run_item_stream_event") {
      // Widened reference for the switch's `default` arm — see OpenAIRunItemEvent's
      // docstring (Task 3, audit M48).
      const runItemEvent: OpenAIRunItemEvent = event;
      // The SDK names the agent that begins only on its items, which come after its first message has opened. A name
      // that is known stays: an item of the earlier agent can come after a handoff.
      if (speaker === undefined) {
        const own: unknown = Reflect.get(event.item, "agent");
        const name: unknown = typeof own === "object" && own !== null ? Reflect.get(own, "name") : undefined;
        if (typeof name === "string" && name !== "") speaker = name;
      }
      // The SDK repeats the words of a refused computer call in the very next run item.
      const refused = refusalWords;
      refusalWords = undefined;
      // ANY run-item whose rawItem carries an awaited call's callId names
      // that call, whatever its name (a mapped arm or the unparsed default).
      // Only an awaited function call's id clears anything.
      const namedCallId = runItemCallId(runItemEvent.item);
      if (namedCallId !== undefined) awaitingRunItem.delete(namedCallId);
      // An item of a kind that its event doesn't have: nothing of it can be read.
      const rawItem: unknown = isJsonObject(runItemEvent.item) ? runItemEvent.item.rawItem : undefined;
      const kind = isJsonObject(rawItem) ? rawItem.type : undefined;
      if (typeof kind === "string" && RUN_ITEM_KINDS.get(event.name)?.has(kind) === false) {
        unread("part", "unknown", kind, rawItem);
        return;
      }
      switch (event.name) {
        case "tool_output": {
          const rawItem = event.item.rawItem;
          // The 2026-07-03 SDK-bump adaptation + the fixture-drift ratchet's
          // computer_call_result finding + the 0.14.0 program_output carry:
          // Shell/Apply-Patch/Computer-Use/Program results do NOT share
          // `OpenAIFunctionCallResultItem.output`'s shape — see
          // `driveBuiltinToolOutput`'s doc for why the generic path below is
          // wrong for them (the orphan-hazard this adaptation fixes).
          if (hasLanded(rawItem.callId)) return unread("part", "unplaced", rawItem.type, rawItem); // the first one stands
          if (
            rawItem.type === "shell_call_output" ||
            rawItem.type === "apply_patch_call_output" ||
            rawItem.type === "computer_call_result" ||
            rawItem.type === "program_output"
          ) {
            if (overWith(rawItem.callId) !== undefined) return unread("part", "unplaced", rawItem.type, rawItem);
            driveBuiltinToolOutput(rawItem, event.item.executionStatus);
            return;
          }
          const releasedFrom = droppedCalls.get(rawItem.callId) ?? overWith(rawItem.callId);
          if (releasedFrom !== undefined) {
            // A result for a call released at a handoff never becomes a
            // tool.done (its round is closed); it rides the same ext carry,
            // after the round's terminal (an ext event, not a block event).
            a.emitExt("openai", "dropped-call", {
              toolCallId: rawItem.callId,
              forTurnId: releasedFrom,
              reason: droppedCalls.has(rawItem.callId) ? "result-after-release" : "result-after-turn",
              result: onlyKnown("function_call_result", failures.lateResult(carriedToolConfig(rawItem), event.item.executionStatus !== undefined)),
            });
            return;
          }
          // Authoritative tool-result source (canonical model, A1). Drives toolDone
          // with content + structuredContent (a reference client's cache marker — see
          // `extractStructuredContent`'s doc for the two peer-supported homes and
          // the playbook 2026-07-03 wire-truth findings behind them).
          // The SDK marks no failure of a local MCP tool. The app says it: `isError: true` from the server's
          // `customDataExtractor`, and nothing else counts (SPEC §8.0 item 41).
          const custom: unknown = event.item.customData;
          const saidFailed = isJsonObject(custom) && custom.isError === true;
          const hasRun = event.item.executionStatus !== undefined;
          const { content: said, unmapped } = toolOutputToAgBlocks(rawItem.output, saidFailed ? publicErrorText : wordsOf(rawItem.status, hasRun), saidFailed || rawItem.status === "incomplete" ? newKindOfFailed : newKind);
          const [only, ...others] = said;
          const refused = hostRefused(rawItem.callId, event.item.executionStatus) || (rawItem.status === "completed" && others.length === 0 && unmapped.length === 0 && only?.type === "text" && wasRefused(event.item.executionStatus, only.text));
          // A call that may have run before the server stopped (`answers()` of the input converter).
          const words = event.item.executionStatus === undefined && others.length === 0 && only?.type === "text" ? forClient(only.text) : undefined;
          const failed = words !== undefined || rawItem.status === "incomplete" || saidFailed;
          const outcome: ToolOutcome = refused ? "denied" : failed ? "error" : "ok";
          // All that it has goes out like its text: without known forms of keys.
          const clean = (failed || !hasRun) && words === undefined;
          // A client reads the sentence that all packages share, not the one for the model.
          const content: AgBlock[] = words !== undefined ? [{ type: "text", text: words }] : clean ? ofFailure(said) : said;
          const data = extractStructuredContent(event.item.output, event.item.customData);
          const structuredContent = clean && data !== undefined ? cleanData(data) : data;
          // workspace#21: `customData._meta` → block `_meta`; with `_meta.ui` the
          // payload is MCP-Apps view data → ALSO `uiData` (SPEC.md:332), leaving
          // `structuredContent` as it was (the :340 mapping; a reference client's cache marker
          // rides it). §2.1's "exactly one consumer" is per channel (ruled
          // option A). Mirrors claude-agent-sdk/src/index.ts:1926-1946.
          const meta = extractResultMeta(event.item.customData);
          const resultMeta = clean && meta !== undefined ? AgMeta.parse(cleanData(JsonValue.parse(meta))) : meta;
          // A CLONE, not an alias: the two channels reach different consumers, and
          // one mutating its copy must not reach the other.
          const uiData =
            resultMeta !== undefined && resultMeta["ui"] !== undefined && structuredContent !== undefined
              ? JsonValue.parse(structuredContent)
              : undefined;
          // Task 4b: resolve the OWNING turn explicitly (this result may land
          // after a later round has opened, so the engine's #lastTurn backfill
          // could misattribute it) and pass it through so toolDone binds to the
          // correct — possibly already-closed-pending-this-result — turn.
          const doneTurnId = resolvePendingTurnId(rawItem.callId);
          // A result for a transfer call whose bracket is still open means
          // the handoff did not complete. Two producers stream one:
          // - agents-core 0.22.0 runs the handoff and its invocation fails
          //   (`onHandoff` throws, or the model's handoff input is empty or
          //   does not parse, handoff.mjs:171-199); when the handoff has an
          //   `errorFunction`, that function builds the result, stamped
          //   `executionStatus: "executed"` (0.22.0
          //   runner/toolExecution.mjs:1818-1834; the span records "Handoff
          //   invocation failed", :1829). With no `errorFunction` the runner
          //   rethrows (:1821) and no result streams. The sub-run failed, so
          //   its nested turn closes with turn.error (§8.0 item 29: failed ⇒
          //   error), always with that fixed message, never the result's text.
          // - agents-core <=0.8.0 ignores every transfer after the first and
          //   streams "Multiple handoffs detected, ignoring this one." for it
          //   (0.8.0 toolExecution.mjs:750-755), with no `executionStatus`
          //   (the marker arrived in 0.14.3). That sub-run was stopped, so its
          //   nested turn closes with turn.abort (§8.0 item 29: stopped ⇒
          //   aborted), carrying no reason (no existing value names it).
          //   From 0.8.1 an ignored transfer gets no streamed result.
          // (agents-core 0.18.0 also builds an `aborted` result per handoff call
          // when the run's signal aborts, turnResolution.mjs:1039-1044, with no
          // `executionStatus`, but the aborted stream is cancelled first and
          // drops every later item, result.mjs #cancelStream / _addItem, so on
          // a stream that shape is defensive only; it takes turn.abort.)
          // Either close is followed by subagent.done; the result itself lands
          // as the call's tool.done, and a failed handoff's result then
          // releases the source round as handoff_occurred does (below). Both
          // are read from the item's SHAPE — a
          // tool result arrived where this transfer's handoff output was due,
          // and its `executionStatus` — never from the result's text: no
          // string is matched.
          const unrun = takeOpenHandoff(rawItem.callId);
          const failedTransfer = unrun !== undefined && event.item.executionStatus === "executed";
          if (unrun !== undefined) {
            if (failedTransfer) {
              a.closeTurnError(unrun.turnId, { message: HANDOFF_FAILED_MESSAGE });
            } else {
              a.emit({ type: "turn.abort", turnId: unrun.turnId });
            }
            a.subagentDone(unrun.turnId, unrun.parentTurnId);
          }
          // Caller provenance (0.14.0) — the result item's own optional field,
          // distinct from the call-side carry on tool.start — and the 0.14.3
          // wrapper-level `executionStatus` marker (see the projection's doc):
          // both verbatim, both dropped when absent.
          const doneMeta = openaiProviderMeta({
            caller: callerOf(rawItem.caller),
            executionStatus: event.item.executionStatus,
          });
          land({
            toolCallId: rawItem.callId,
            content,
            outcome,
            // A denied close carries no isError (§6 Pattern 4).
            ...(refused ? {} : { isError: failed }),
            ...(structuredContent !== undefined ? { structuredContent } : {}),
            ...(uiData !== undefined ? { uiData } : {}),
            ...(resultMeta !== undefined ? { _meta: resultMeta } : {}),
            ...(doneMeta !== undefined ? { providerMetadata: doneMeta } : {}),
            ...(doneTurnId !== undefined ? { turnId: doneTurnId } : (unmatchedResultOwner(rawItem.callId) ?? {})),
          });
          carryUnmappedParts(rawItem.callId, clean ? unmapped.map((part) => cleanPart(part)) : unmapped);
          drainPendingTool(rawItem.callId, doneTurnId);
          // The failed transfer releases its round as handoff_occurred does
          // (§8.0 item 14's second trigger): the round's function calls with no
          // run-item stop being pending, and the close is released here if
          // nothing else of the round is pending.
          if (failedTransfer) releaseDroppedCalls(doneTurnId, "no-run-item-at-failed-handoff");
          return;
        }
        case "message_output_created":
          // CITATIONS SUPPLEMENT only — the text already streamed from the raw delta
          // (canonical model, A1). Records refusal + emits citation blocks; no text.
          driveMessageOutputCreated(event.item.rawItem, refused);
          nameUnmapped(JsonValue.parse(event.item.rawItem), undefined);
          return;
        case "tool_called": {
          const rawItem = event.item.rawItem;
          if (rawItem.type === "function_call") {
            // IGNORED — superseded by model:response.output_item.added, which is
            // the authoritative tool-start source (canonical model, A1
            // §"Spike Findings"). Caller provenance (0.14.0) rides that same
            // authoritative raw item (verbatim openai-node ≥6.46 wire), so
            // ignoring the wrapper copy here loses nothing.
            // A question that the app asks before the SDK does has to say it too.
            if (typeof rawItem.callId === "string") noteWarning(rawItem.callId, rawItem);
            return;
          }
          // The 2026-07-03 SDK-bump adaptation: Shell / Apply-Patch / Hosted-tool /
          // Program built-ins — this run-item wrapper (not the raw stream) is
          // the SOLE tool-start source for these (see `driveBuiltinToolCalled`'s
          // doc).
          driveBuiltinToolCalled(rawItem);
          return;
        }
        case "tool_search_called":
          // Fixture-drift ratchet disposition (2026-07-03) — a DEDICATED
          // event name (not a `tool_called` reuse). See
          // `driveToolSearchCalled`'s doc for the full lifecycle rationale.
          driveToolSearchCalled(event.item.rawItem);
          return;
        case "tool_search_output_created":
          driveToolSearchOutput(event.item.rawItem);
          return;
        case "reasoning_item_created":
          // FALLBACK source (the raw terminal output fills first; an
          // already-filled rs_ is a no-op) — see driveReasoningItemCreated's docstring.
          driveReasoningItemCreated(event.item.rawItem);
          nameUnmapped(JsonValue.parse(event.item.rawItem), undefined);
          return;
        case "handoff_requested": {
          // Task 3 (audit M48 review, Finding 1) handoff mapping — FALSE-PREMISE
          // FIX. The original mapping (a standalone `handoff` event) assumed the
          // wire carried no completion signal for a handoff, so a `subagentStart`
          // that MUST be matched by `subagentDone` couldn't be used safely (an
          // unmatched one gets INV-FLUSH-aborted as `turn.abort{reason:"stream-
          // truncated"}`, audit M21 — misrepresenting a genuinely-completed
          // handoff). That premise was FALSE: `handoff_occurred` IS the
          // completion signal (verified against the installed `@openai/agents`
          // 0.2.1 peer dep's `events.d.ts` — `RunItemStreamEventName` includes
          // `'handoff_occurred'`). So the nested-turn lifecycle IS determinable:
          // bracket the transfer with `subagentStart` now / `subagentDone` at the
          // matching `handoff_occurred` below (by callId via `openHandoffs`; or at
          // the call's `tool_output` when the handoff did not complete).
          //
          // `item.agent` (real d.ts naming) is the SOURCE agent — the one whose
          // LLM call produced this handoff call — NOT the transfer target (see
          // `OpenAIHandoffRequestedEvent`'s doc: the target isn't resolved until
          // the handoff actually executes). There is therefore no target identity
          // to carry at this point — an earlier draft of this fix assumed there
          // was; corrected. `StreamAssembler.subagentStart`'s SUGAR signature also
          // carries neither `agentId` nor `agentName` params (only the
          // `subagent.start` AgEvent SCHEMA arm does, agjson.ts — a live-only
          // field the fold doesn't land on `AgTurnRecord` either, reduce.ts) and
          // this fix's commit scope excludes core/stream-assembler.ts, so identity
          // rides the follow-up bare `handoff` event instead (spec §4 bare-noun
          // EVENT carve-out), emitted once it's actually known — paired with
          // `subagentDone` in the `handoff_occurred` case below.
          const ordinal = ++handoffOrdinal;
          const handoffTurnId = `turn_${invokeStem}_handoff_${ordinal}`;
          // A handoff_requested before any turn of this invoke opened: a resumed
          // invoke streams step items without the raw model stream
          // (resumeAcceptedModelResponse), so the transfer can be the first thing
          // seen. Open the resumed invoke's own turn here, the same
          // `turn_<stem>_c<mark of callId>` its transfer result would otherwise open at
          // handoff_occurred, so the bracket's parent is a real turn carrying the
          // host thread (SPEC §1.2: a nested turn's parentTurnId points at the
          // enclosing turn; Partition root: nested turns included). The label is
          // an unreachable fallback: with no turn open the helper always opens one.
          const callId = event.item.rawItem.callId;
          const parentTurnId =
            lastTopLevelTurnId ?? openTurnForLeadingResult(callId)?.turnId ?? `turn_${invokeStem}_handoff_parent`;
          openHandoffs.push({ turnId: handoffTurnId, parentTurnId, callId });
          // The call that started it, if this run has shown it.
          a.subagentStart(handoffTurnId, parentTurnId, turnIdByToolCallId.has(callId) ? { toolCallId: callId } : {});
          return;
        }
        case "handoff_occurred": {
          // Task 3 (audit M48 review, Finding 1) — the REAL completion signal.
          // Both agent identities are finally known here (`RunHandoffOutputItem.
          // sourceAgent`/`targetAgent`), so this is where the identity-carrying
          // `handoff` event fires (mirrors the ORIGINAL mapping's shape —
          // `kind:"transfer"` + `toAgentName` — just correctly timed to when the
          // data actually exists on the wire). `fromAgentId`/`toAgentId` are still
          // never fabricated from a name (no agent-id concept exists anywhere on
          // this seam).
          const item = event.item;
          const open = takeOpenHandoff(item.rawItem.callId); // by callId — see openHandoffs' doc.
          if (open !== undefined) {
            // draft.4 nested-run closure (§8.0 item 29, §10 item 36; the
            // nested-turn package A.6): the bracket closes with its own terminal,
            // immediately followed by `subagent.done`. `handoff_occurred` IS the
            // SDK's report that the transfer ran (the handoff span closed and the
            // new agent resolved), so success; the SDK reports no finish reason
            // for it ("unknown") and no usage (the top-level round carries the spend).
            a.closeTurnDone(open.turnId, { outcome: { type: "success" }, finishReason: "unknown" });
            a.subagentDone(open.turnId, open.parentTurnId);
          }
          // HO (0.7.0 regression, the live handoff-gpt6sol capture): the transfer is
          // an ordinary function_call the model emitted (tool.start from
          // `response.output_item.added`, registered pending), and THIS item's
          // rawItem is its result — the SDK never sends a `tool_output` for it.
          // Land it as that call's tool.done, routed exactly as the tool_output
          // arm routes a function result, so the pending set drains and the
          // source round's deferred close (§8.0 item 14) emits here as its real
          // turn.done, not as the flush-time turn.abort. A resumed invoke can
          // deliver this for a call started in the interrupted invoke
          // (agents-core 0.18.0 `resolveInterruptedTurn` runs the response's
          // pending handoffs): that leading result opens its resume turn FIRST,
          // so the `handoff` event below lands in the same turn as the result.
          const result = item.rawItem;
          const { content: gave, unmapped } = toolOutputToAgBlocks(result.output, wordsOf(result.status, true), result.status === "incomplete" ? newKindOfFailed : newKind);
          const content = result.status === "incomplete" ? ofFailure(gave) : gave;
          const doneTurnId = resolvePendingTurnId(result.callId);
          const leading = doneTurnId === undefined ? openTurnForLeadingResult(result.callId) : undefined;
          const owner = doneTurnId !== undefined ? { turnId: doneTurnId } : (leading ?? unmatchedResultOwner(result.callId) ?? {});
          // Defensive orphan (no open bracket — e.g. a resumed/truncated stream):
          // still emit the `handoff` event losslessly rather than dropping the
          // now-known identity (Tenet 6) — it just doesn't close anything. It
          // precedes the tool.done, which may close the source round.
          // The handoff is owned by the SOURCE turn, explicitly. With two
          // brackets open (agents-core <=0.8.0) the engine's backfill would pick
          // the last-restored nested turn; on every single-bracket stream this is
          // the value the backfill gave.
          const handoffOwner = doneTurnId ?? leading?.turnId ?? open?.parentTurnId;
          a.emit({
            type: "handoff",
            kind: "transfer",
            toAgentName: item.targetAgent.name,
            ...(handoffOwner !== undefined ? { turnId: handoffOwner } : {}),
          });
          land({
            toolCallId: result.callId,
            content,
            outcome: result.status === "incomplete" ? "error" : "ok",
            isError: result.status === "incomplete",
            ...owner,
          });
          carryUnmappedParts(result.callId, result.status === "incomplete" ? unmapped.map((part) => cleanPart(part)) : unmapped);
          drainPendingTool(result.callId, doneTurnId);
          releaseDroppedCalls(doneTurnId, "no-run-item-at-handoff");
          return;
        }
        case "compaction_item_created": {
          // Its raw events have sent it already. A stream without them brings it only here:
          // it belongs to the open reply, and after that has closed an event carries it whole.
          const item: unknown = event.item.rawItem;
          if (turnId !== undefined) emitCompaction(item);
          else if (isJsonObject(item) && !sentCompactions.has(compactionKey(item))) unread("part", "unplaced", "compaction", item);
          return;
        }
        case "tool_approval_requested": {
          // A human-in-the-loop approval gate on a pending tool call. Its `askId`
          // is the converter's, too ({@link askIdFor}). The gated call stays pending, so a
          // round the stream leaves waiting on it flushes paused naming this
          // ask (INV-FLUSH (2)).
          const item = event.item.rawItem;
          // The call the ask gates: a function, shell, apply-patch or computer
          // call's callId, else the item's id. A hosted-MCP approval request
          // has no callId, and its id is the request id its tool.start uses.
          // callId comes first, so a function approval's ask is unchanged.
          // A saved and restored run has it only in the item's providerData.
          const nativeId: unknown = item.providerData?.id;
          const gatedId = item.callId ?? item.id ?? (typeof nativeId === "string" && nativeId.length > 0 ? nativeId : undefined);
          if (gatedId === undefined) {
            // No id to key on: a collision-free derived askId (INV-BLOCK) and
            // no toolCallId, rather than naming a call the facet cannot find.
            a.emit({ type: "hitl.ask", askId: `approval_${invokeStem}_${++derivedOrdinal}`, kind: "approval", ...withWarning(undefined, warningText(warningsOn(item))) });
            return;
          }
          noteWarning(gatedId, item);
          compareWithCard(gatedId, item);
          // One that the app has reported already, under an id that it made by hand, stays as it is.
          // The converter knows a call by the provider's id only.
          const nativeCallId = nativeCallIds.get(gatedId) ?? gatedId;
          const byHand = `approval_${nativeCallId}`;
          const askId = askIds.has(byHand) ? byHand : askIdFor(nativeCallId, item, replyId);
          const own = JsonValue.parse(item);
          const wants = isJsonObject(own) ? JSON.stringify(["type", "name", "arguments", "action", "actions", "operation", "providerData"].map((k) => own[k])) : "";
          const place = JSON.stringify([gatedId, replyId ?? null]);
          const before = askedFor.get(place);
          // A second, different request under one call's id in one pause: nobody can answer it by itself, so nobody is asked.
          if (before !== undefined && before !== wants) return unread("event", "unplaced", event.name, event);
          askedFor.set(place, wants);
          const asked = toolOfRequest(item);
          if (asked !== undefined) askedTools.set(gatedId, asked);
          const waits = [...pendingToolsByTurn.values()].some((calls) => calls.has(gatedId));
          // The app's client runs this call, and has all of it: it waits for the client's result, and nobody is asked.
          // A call that this run hasn't shown stays a question: no turn of it could name the call.
          const isClients = item.type === "function_call" && clientCalls.has(gatedId);
          if (isClients && waits && warningFor(gatedId) === undefined && !askIds.has(askId)) return void leftToClient.add(gatedId);
          askedApprovals.set(gatedId, askId);
          if (askIds.has(askId)) return; // the same request again
          askIds.add(askId);
          // Who is asked reads OpenAI's warning in the question itself.
          const said = withWarning(undefined, warningFor(gatedId));
          // A request whose call the stream never showed: no round waits for it, so the run's turn does.
          if (!waits) {
            if (a.openRun === undefined) a.openTurn(`turn_${invokeStem}_${++turnCounter}`, threadId);
            hostAsks.push({ askId, kind: "approval", toolCallId: gatedId, ...said });
            a.waitsForPerson();
          }
          a.emit({ type: "hitl.ask", askId, kind: "approval", toolCallId: gatedId, ...said });
          return;
        }
        default:
          // A genuinely-unknown run-item name (a real-wire RunItemStreamEventName
          // this fixture-contract union does not declare — e.g.
          // `mcp_approval_requested`, `mcp_list_tools`). The OUTER guard
          // (`isOpenAIStreamEvent`) validates only `typeof name === "string"` (file
          // header), so an unrecognised name reaches here at runtime despite
          // `event`'s TS-narrowed `never` type (every literal this union declares
          // is handled by a case above). Carry it, less what `carriedToolConfig`
          // omits, per Tenet 6 — this is the
          // file's stated ext.openai.unparsed convention for genuinely-unknown
          // run-items (audit M48; previously a silent no-op here).
          unread("event", "unknown", runItemEvent.name, runItemEvent);
          return;
      }
    }

    // raw_model_stream_event — `data` is the Agents SDK ResponseStreamEvent union.
    const data = event.data;
    switch (data.type) {
      case "model": {
        // The verbatim openai-node Responses event rides in `event` (snake_case).
        driveRawResponsesEvent(data.event);
        return;
      }
      // IGNORE the SDK-flattened duplicates (canonical model). On a model that is
      // not on the Responses API they are the only copy: `routeModelRound` maps them.
      //   response_started   — duplicate of model:response.created
      //   output_text_delta  — flattened duplicate of model:response.output_text.delta
      //   response_done      — duplicate of model:response.completed
      case "response_started":
      case "output_text_delta":
      case "response_done":
        return;
      default:
        unread("event", "unknown", Reflect.get(data, "type"), data);
        return;
    }
  }

  // ── Replies from a model that is not on the Responses API ──
  // A Chat Completions model, the AI SDK adapter and a host's own Model send no
  // `response.*` event. Their reply is in the SDK's own events: the text in
  // `output_text_delta`, and everything in `response_done`. On the Responses path
  // both are copies. So each reply is one or the other, decided once by whether a
  // `response.*` event came first, and never mapped from both.
  //
  // Such a reply is TRANSLATED into the Responses events it would have been and
  // driven through `driveRawResponsesEvent`, so its turn, tool calls, approvals and
  // handoffs take the same path. Its turn opens at the first event that shows a
  // reply (a chat chunk, an AI SDK content part, a text delta, `response_done`), so
  // a cut one closes as `turn.abort`, and `response_done` is mapped in its own push:
  // nothing is held for `flush()`, which lands no content (INV-FLUSH).
  //
  // Its ids are minted: the SDK gives a message and a function call of one reply the
  // same id, and "FAKE_ID" to every reply when the provider sends none. A minted id
  // is never put in an `itemId`, which a host sends back to the provider.
  let roundIsResponses = false; // a `response.*` event was seen this round
  let responsesCut = false; // that round had no terminal when the next one started
  let aiSdkRound = false; // `stream-start` was seen this round
  let lateResponses = false; // inside the late `response.*` events of a translated reply
  let justClosed = false; // the native before this one was a Responses terminal
  let lastDone: string | undefined; // the `response_done` just mapped, if the native before this one
  let translated: { id: string; text: string } | undefined; // the open translated reply
  let translatedReplies = 0;
  /** The thinking of the open translated reply that has streamed: one block for each that the provider names. */
  let liveThinking: { native: string; id: string; text: string }[] = [];
  /** Thinking that the AI SDK's stream has started and that holds nothing yet, by the provider's name for it. */
  let begunThinking: string[] = [];
  const translatedNativeIds = new RecentSet<string>(); // the provider's ids of translated replies
  // From the provider's own chunks, where the shape is known (`noteProviderChunk`).
  let nativeFinish: string | undefined;
  let nativeModel: string | undefined;
  // Set while a translated reply with no known finish reason closes: the SDK's
  // `response_done` says "completed" also for a reply cut at the token limit, so
  // "stop" would be a guess.
  let finishUnknown = false;
  // The minted ids of the last translated reply, for the run-items that follow it.
  let runItemIds: { message: string[]; reasoning: string[] } = { message: [], reasoning: [] };
  // The function calls of translated replies, for the run-items that name them.
  // Kept until the run ends: a call that gets the id of an earlier one would get its question's id too.
  const usedCallIds = new Map<string, boolean>(); // and whether each has its result
  const translatedCalls: { native: string; id: string; name: string; args: string; reply: number; seen: Set<string> }[] = [];
  let resumedCalls = 0; // results with no call id that no call of this run matches

  function resetRound(): void {
    roundIsResponses = false;
    aiSdkRound = false;
    nativeFinish = undefined;
    nativeModel = undefined;
  }

  /** The finish reason and model id, from a Chat Completions chunk or an AI SDK part. */
  function noteProviderChunk(event: { readonly [k: string]: JsonValue }): void {
    if (event.type === undefined) {
      if (typeof event.model === "string" && event.model.length > 0) nativeModel = event.model;
      const choice: unknown = Array.isArray(event.choices) ? event.choices[0] : undefined;
      if (isJsonObject(choice) && typeof choice.finish_reason === "string") nativeFinish = choice.finish_reason;
    } else if (event.type === "response-metadata") {
      if (typeof event.modelId === "string" && event.modelId.length > 0) nativeModel = event.modelId;
    } else if (event.type === "finish") {
      const reason: unknown = isJsonObject(event.finishReason) ? event.finishReason.unified : event.finishReason;
      if (typeof reason === "string") nativeFinish = reason;
    }
  }

  function openTranslated(): { id: string; text: string } {
    if (translated !== undefined) return translated;
    // A Responses reply that was cut before this one keeps a turn of its own.
    if (responsesCut && msgId !== undefined) closeResponse();
    responsesCut = false;
    translated = { id: `${invokeStem}_r${++translatedReplies}`, text: "" };
    replyId = undefined;
    liveThinking = [];
    begunThinking = [];
    runItemIds = { message: [], reasoning: [] };
    driveRawResponsesEvent({ type: "response.created", response: { id: translated.id, ...(nativeModel !== undefined ? { model: nativeModel } : {}) } });
    return translated;
  }

  function translateText(itemId: string, delta: string): void {
    if (delta.length > 0) driveRawResponsesEvent({ type: "response.output_text.delta", item_id: itemId, delta });
  }

  /** Thinking as the model writes it, from a Chat Completions chunk (`delta.reasoning`) or an AI SDK `reasoning-delta`:
   *  the two that the SDK makes its reasoning items of. The item itself comes with the reply's end. */
  function streamThinking(event: { readonly [k: string]: JsonValue }): void {
    const choice: unknown = event.type === undefined && Array.isArray(event.choices) ? event.choices[0] : undefined;
    const isChat = isJsonObject(choice) && isJsonObject(choice.delta);
    const isPart = !isChat && aiSdkRound && (event.type === "reasoning-start" || event.type === "reasoning-delta" || event.type === "reasoning-end");
    if (!isChat && !isPart) return;
    const delta: unknown = isChat && isJsonObject(choice.delta) ? choice.delta.reasoning : event.delta;
    const native = typeof event.id === "string" && !isChat ? event.id : "";
    if (typeof delta !== "string" || delta.length === 0) {
      // Thinking whose words the provider keeps back: the SDK makes an item of it if the provider says anything about it.
      if (!isPart || liveThinking.some((one) => one.native === native)) return;
      if (event.providerMetadata !== undefined) openThinking(native, undefined);
      else if (event.type === "reasoning-end") begunThinking = begunThinking.filter((one) => one !== native);
      else if (!begunThinking.includes(native)) begunThinking.push(native);
      return;
    }
    const block = liveThinking.find((one) => one.native === native) ?? openThinking(native, isChat ? "full" : undefined);
    const mId = openReasoning.get(block.id);
    if (mId === undefined) return;
    block.text += delta;
    const mark = openaiProviderMeta({ reasoningText: "full" });
    a.emit({ type: "reasoning.delta", id: block.id, messageId: mId, delta, partIndex: 0, ...(mark !== undefined ? { providerMetadata: mark } : {}) });
  }

  function openThinking(native: string, mode: "full" | undefined): { native: string; id: string; text: string } {
    // What began before it stands before it.
    const at = begunThinking.indexOf(native);
    const [before, after] = at < 0 ? [begunThinking, []] : [begunThinking.slice(0, at), begunThinking.slice(at + 1)];
    begunThinking = [];
    for (const one of before) openThinking(one, undefined);
    begunThinking = after;
    const block = { native, id: `${openTranslated().id}_rs${liveThinking.length + 1}`, text: "" };
    liveThinking.push(block);
    openReasoningBlock(block.id, mode);
    return block;
  }

  /** Map a `response_done`: what did not stream, then the close. */
  function settleTranslated(done: { readonly [k: string]: JsonValue }): void {
    const reply = openTranslated();
    const output: JsonValue[] = [];
    let streamed = reply.text; // streamed text not yet found in a message
    let other = 0;
    const live = [...liveThinking];
    for (const item of Array.isArray(done.output) ? done.output : []) {
      if (!isJsonObject(item)) continue;
      if (item.type === "reasoning") {
        const { full } = splitReasoning(item.content, item.rawContent);
        // Its live block is the first one left whose text it begins with, or one without words if it has none itself.
        // An item without one has not streamed.
        const whole = joinedText(full);
        const at = live.findIndex(({ text }) => (text === "" ? whole === "" : whole.startsWith(text)));
        const [block] = at < 0 ? [] : live.splice(at, 1);
        let id = block?.id ?? `${reply.id}_rs${++other}`;
        while (block === undefined && liveThinking.some((one) => one.id === id)) id = `${reply.id}_rs${++other}`;
        if (block !== undefined) other++;
        runItemIds.reasoning.push(id);
        translateReasoning(id, item, block?.text);
      } else if (item.type === "message") {
        const id = `${reply.id}_m${runItemIds.message.length + 1}`;
        runItemIds.message.push(id);
        const parts = Array.isArray(item.content) ? item.content : [];
        namedOutput.set(`id ${id}`, new Set(parts.map((part) => (isJsonObject(part) ? part.type : undefined)))); // named here, not again at its run item
        for (const part of parts) {
          if (isJsonObject(part) && part.type === "output_text" && typeof part.text === "string") streamed = translateRestOfText(id, part.text, streamed);
          else if (!isJsonObject(part) || part.type !== "refusal") unread("part", "unknown", isJsonObject(part) ? part.type : undefined, part);
        }
        // A part of another kind has been carried just above.
        output.push({ type: "message", id, content: parts.filter((part) => isJsonObject(part) && (part.type === "output_text" || part.type === "refusal")) });
      } else if (item.type === "function_call" && typeof item.callId === "string" && typeof item.name === "string") {
        const id = `${reply.id}_fc${++other}`;
        const args = typeof item.arguments === "string" ? item.arguments : "";
        // A provider can send no call id (the SDK then has "") or repeat one. Two
        // calls with one id break the fold, so the second gets an id of its own.
        const callId = item.callId.length === 0 || usedCallIds.has(item.callId) ? unusedCallId(id) : item.callId;
        if (item.callId.length > 0 && callId !== item.callId) {
          nativeCallIds.set(callId, item.callId);
          if (turnId !== undefined) notRun.set(callId, turnId);
        }
        translatedCalls.push({ native: item.callId, id: callId, name: item.name, args, reply: translatedReplies, seen: new Set() });
        driveRawResponsesEvent({ type: "response.output_item.added", item: { id, type: "function_call", call_id: callId, name: item.name } });
        driveRawResponsesEvent({ type: "response.function_call_arguments.done", item_id: id, arguments: args });
      } else if (item.type === "compaction") {
        output.push(item);
      } else {
        // Any other item (a hosted tool call) is mapped from its run-item. Listed
        // here, so the round waits for it as a Responses one does.
        const type = item.type === "hosted_tool_call" ? item.name : item.type;
        const listed = { type: typeof type === "string" ? type : null, id: item.id ?? null };
        if (item.type === "hosted_tool_call") hostedByName.add(listed); // any name: its run-item maps it
        output.push(listed);
      }
    }
    // Thinking that streamed and that the SDK's own items don't have stays: it is ended with the message.
    for (const { id, text } of live) {
      fillReasoningBlock(id, [], undefined);
      if (text !== "") unread("part", "unplaced", "reasoning_text", { type: "reasoning_text", text });
    }
    const reason = translatedFinishReason(nativeFinish);
    const usage = translatedUsage(done.usage);
    finishUnknown = nativeFinish === undefined;
    driveRawResponsesEvent({
      type: "response.completed",
      response: {
        id: reply.id,
        output,
        ...(usage !== undefined ? { usage } : {}),
        ...(reason !== undefined ? { incomplete_details: { reason } } : {}),
      },
    });
    finishUnknown = false;
    translated = undefined;
    if (typeof done.id === "string") translatedNativeIds.add(done.id);
    replyId = done.id;
    resetRound();
  }

  /** Emit what of `text` has not streamed; returns the streamed text still to place. */
  function translateRestOfText(itemId: string, text: string, streamed: string): string {
    if (streamed.startsWith(text)) return streamed.slice(text.length);
    if (text.startsWith(streamed)) translateText(itemId, text.slice(streamed.length));
    // The final text is not the one that streamed: keep what clients have, and say so.
    else unread("part", "unplaced", "output_text", { type: "output_text", text });
    return "";
  }

  /** `streamed`: what clients have of it already. */
  function translateReasoning(id: string, item: { readonly [k: string]: JsonValue }, streamed = ""): void {
    const { summary, full: whole } = splitReasoning(item.content, item.rawContent);
    const full = streamed === "" ? whole : [{ partIndex: 0, text: joinedText(whole).slice(streamed.length) }];
    // The AI SDK adapter puts a summary in `rawContent` too, so only an item with no
    // `content` is known to be full reasoning.
    const known = joinedText(whole).length > 0 && (!Array.isArray(item.content) || item.content.length === 0);
    openReasoningBlock(id, known ? "full" : undefined);
    const encrypted = isJsonObject(item.providerData) ? item.providerData.encrypted_content : undefined;
    const nativeId = typeof item.id === "string" && item.id.length > 0 && item.id !== "FAKE_ID" ? item.id : undefined;
    fillReasoningBlock(id, streamed === "" ? summary : [], typeof encrypted === "string" && encrypted.length > 0 ? encrypted : undefined, full, nativeId);
  }

  function unusedCallId(id: string): string {
    return usedCallIds.has(id) ? unusedCallId(`${id}_`) : id;
  }

  /** The run-item of a translated reply, with the id its block or its call was given. */
  function withMintedId(native: { readonly [k: string]: JsonValue }): JsonValue {
    const { item, name: kind } = native;
    if (!isJsonObject(item) || !isJsonObject(item.rawItem) || typeof kind !== "string") return { ...native };
    const { rawItem } = item;
    const ids = kind === "message_output_created" ? runItemIds.message : kind === "reasoning_item_created" ? runItemIds.reasoning : [];
    const id = ids.shift();
    if (id !== undefined) return { ...native, item: { ...item, rawItem: { ...rawItem, id } } };
    if (typeof rawItem.callId !== "string") return { ...native };
    // The SDK streams a reply's run-items before the next reply, so a call of the
    // latest reply is tried first, and a call that has its result never: an approval
    // must not name a call that already ran. Calls of one reply that share this id
    // are told apart by the tool's name, the arguments when the run-item has them,
    // and their order. A result is never that of a call still waiting for approval.
    const done = (call: { seen: Set<string> }): boolean => call.seen.has("tool_output") || call.seen.has("handoff_occurred");
    const open = translatedCalls
      .filter((call) => call.native === rawItem.callId && call.name === rawItem.name && !call.seen.has(kind) && !done(call))
      .sort((x, y) => y.reply - x.reply);
    // Of several transfers in one reply the SDK takes the first. Older versions send
    // the others' result ("ignoring this one") before it, as a plain `tool_output`; a
    // transfer that failed has a `tool_output` marked as executed.
    const free = open.filter((c) => !c.seen.has("tool_approval_requested"));
    const ignored = kind === "tool_output" && item.executionStatus !== "executed" && free[0]?.seen.has("handoff_requested") === true;
    const call =
      typeof rawItem.arguments === "string"
        ? (open.find((c) => c.args === rawItem.arguments) ?? open[0])
        : ((ignored ? free[1] : undefined) ?? free[0] ?? open[0]);
    if (call === undefined) {
      // A result of an earlier invoke's call. With no id of its own, it gets one of
      // this invoke's: the resume turn and message take theirs from it, and two with
      // the same would break the fold.
      // An empty id that a Responses call of this run has is that call's.
      const resumed = rawItem.callId.length === 0 && !usedCallIds.has("") && (kind === "tool_output" || kind === "handoff_occurred");
      const callId = resumed ? unusedCallId(`${invokeStem}_resumed_fc${++resumedCalls}`) : rawItem.callId;
      if (!usedCallIds.has(callId)) usedCallIds.set(callId, false);
      return resumed ? { ...native, item: { ...item, rawItem: { ...rawItem, callId } } } : { ...native };
    }
    call.seen.add(kind);
    notRun.delete(call.id);
    if (done(call)) translatedCalls.splice(translatedCalls.indexOf(call), 1); // never looked for again
    return { ...native, item: { ...item, rawItem: { ...rawItem, callId: call.id } } };
  }

  /**
   * Follows the model rounds of the stream and translates a reply that is not on
   * the Responses API. Returns the native to drive, or `undefined` when it is used
   * up here. Runs before `drive`, so a reply's events precede its run-items.
   */
  function routeModelRound(native: JsonValue): JsonValue | undefined {
    const afterTerminal = justClosed;
    const doneBefore = lastDone;
    justClosed = false;
    lastDone = undefined;
    if (!isJsonObject(native)) return native;
    const data = native.type === "raw_model_stream_event" && isJsonObject(native.data) ? native.data : undefined;
    if (data?.type === "model" && isJsonObject(data.event)) {
      const { type, response } = data.event;
      if (typeof type === "string" && type.startsWith("response.")) {
        const terminal = type === "response.completed" || type === "response.incomplete" || type === "response.failed";
        const id = isJsonObject(response) && typeof response.id === "string" ? response.id : undefined;
        const ofTranslated = id !== undefined && translatedNativeIds.has(id);
        if (type === "response.created" && translated === undefined && !ofTranslated) lateResponses = false;
        // The first decision holds: a reply already mapped from the SDK's events is
        // not mapped again from its late Responses events. They are only named: such an
        // event repeats what the request held (instructions, tools, settings).
        if (translated !== undefined || ofTranslated || lateResponses || (terminal && !roundIsResponses && doneBefore !== undefined)) {
          lateResponses = !terminal;
          unread("event", "unplaced", type, data.event);
          return undefined;
        }
        resetRound();
        runItemIds = { message: [], reasoning: [] };
        responsesCut = false;
        roundIsResponses = !terminal;
        justClosed = terminal;
        return native;
      }
      if (roundIsResponses) return native;
      noteProviderChunk(data.event);
      if (type === "stream-start") aiSdkRound = true;
      if (type === "error" && aiSdkRound) {
        // The adapter throws this error to the host next. It can hold the request and
        // its headers, so it is only named here.
        unread("event", "other", "error", { type: "error" });
        return undefined;
      }
      // A chat chunk has no `type`; one with no choice (usage, a content-filter
      // preface) shows no reply yet. Nor do the AI SDK parts named here.
      const shows =
        type === undefined
          ? Array.isArray(data.event.choices) && data.event.choices.length > 0
          : aiSdkRound && !["stream-start", "response-metadata", "raw", "finish", "error"].includes(String(type));
      if (shows) openTranslated();
      streamThinking(data.event);
      return native;
    }
    if (native.type === "__host_error__") {
      translated = undefined; // the error closes the open turn
      resetRound();
    }
    if (native.type === "run_item_stream_event") {
      const named = withMintedId(native);
      return isJsonObject(named) ? withOwnCallId(named) : named;
    }
    if (data?.type === "response_started") {
      lateResponses = false;
      responsesCut = roundIsResponses;
      if (translated !== undefined) {
        closeResponse(); // cut: its turn is aborted at flush, as a cut Responses one is
        translated = undefined;
      }
      resetRound();
    }
    // Among the late Responses events of a reply that is already closed, this is a copy.
    const lateCopy = lateResponses && translated === undefined;
    if (data?.type === "output_text_delta" && !roundIsResponses && !lateCopy && typeof data.delta === "string") {
      const reply = openTranslated();
      reply.text += data.delta;
      // Thinking that began before this text stands before it, also if what it holds comes later.
      if (data.delta !== "") for (const native of begunThinking.splice(0)) openThinking(native, undefined);
      translateText(`${reply.id}_m1`, data.delta);
    }
    if (data?.type === "response_done") {
      const done = isJsonObject(data.response) ? data.response : {};
      const key = JSON.stringify(done);
      // On the Responses path this is a copy: the SDK sends it just before the
      // terminal, and a reordered stream anywhere after it.
      const copy = roundIsResponses || afterTerminal || (typeof done.id === "string" && (done.id === responseId || closedResponses.has(done.id)));
      if (copy) resetRound();
      else {
        if (doneBefore !== key) settleTranslated(done);
        else unread("event", "unplaced", "response_done", data); // the same event twice
        lastDone = key;
      }
    }
    return native;
  }

  // ── A run the host stopped ──
  let stopped = false;
  let flushed = false; // the app has said that the stream is over
  let failedByApp = false; // the app has said that the run failed: what the stream still brings opens nothing
  let ended = false; // a turn closed for the stop, so the run's ending is decided

  let returned: { result: JsonValue | undefined } | undefined;

  /** The app says that the run has returned. A call or a question that is still open says otherwise. */
  function completeRun(result: JsonValue | undefined): void {
    // No more run items come: a listed built-in call that has streamed none is waited for no longer.
    releaseListedAtNextResponse(true);
    // Said too early: the word counts as soon as nothing is open any more.
    returned = { result };
    if (closeForClient()) return void (returned = undefined);
    if (stashedCloseByTurn.size > 0 || openHandoffs.length > 0 || hostAsks.length > 0 || msgId !== undefined) return;
    returned = undefined;
    if (turnId !== undefined) closeResponse(); // a turn that only a result has opened
    a.completeRun(result);
  }

  /** Everything a flush closes, and nothing it would not. */
  function closeAll(): AgEvent[] {
    isOwnTurn = false;
    if (returned !== undefined) {
      // The app said that the run has returned, and nothing more comes. A request that a reply listed and the stream never
      // brought (the app can keep an event back) leaves a notice, and the app's word stands.
      for (const listed of listedBuiltinsByTurn.values()) {
        for (const id of listed) if (listedRequests.has(id)) unread("event", "other", "mcp_approval_request", { type: "mcp_approval_request", id });
      }
      const { result } = returned;
      releaseListedAtNextResponse();
      completeRun(result);
    }
    releaseAll(); // never as a success (INV-FLUSH)
    // Then close any dangling open response (a stream that ended before
    // response.completed): its message ends here and the engine's flush
    // aborts its turn as stream-truncated.
    if (turnId !== undefined) closeResponse();
    returned = undefined; // a word on the end of this run is none on the next one
    // Flush the engine's dangling open messages / turns (I7).
    return a.flush();
  }

  return {
    push(native: JsonValue): AgEvent[] {
      limit = readLimit();
      // What became of an input (SPEC §8.0 host obligation 13): core reads it, and it counts for nothing else here.
      if (a.inputReport(native, { vendor: "openai", threadId, closeQuestion: closeOwnTurn })) return a.drain();
      const report = readHostReport(native);
      if (report === "malformed" && isJsonObject(native) && (native.type === HOST_ASK || native.type === HOST_ASK_END)) {
        notAsked("malformed", native.type);
        return a.drain();
      }
      if (report === "malformed") {
        unread("event", "malformed", isJsonObject(native) ? native.type : undefined, native);
        a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "malformed_host_report" });
        return a.drain();
      }
      // A report without the members that nobody defined, and without one that core couldn't read (it is `undefined` there).
      const pushed: JsonValue = report !== undefined ? JsonValue.parse(Object.fromEntries(Object.entries(report).filter(([, value]) => value !== undefined))) : native;
      if (isJsonObject(native) && native.type === OPENAI_HOST_CLIENT_CALL) {
        const id = native.toolCallId;
        if (typeof id !== "string" || id === "") a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "malformed_host_report" });
        // Too late: somebody was asked already, or the call has its result.
        else if (stopped || askedApprovals.has(id) || hasLanded(id)) notAsked("unplaced", OPENAI_HOST_CLIENT_CALL);
        else clientCalls.add(id);
        return a.drain();
      }
      // The call's result, in the stream, says by itself that nobody knows whether it ran.
      if (report?.type === "__host_started__") return [];
      // A question that the SDK shows ends with its call's result; one that only the app has reported, with the app's word.
      if (report?.type === "__host_ask_end__") {
        hostAsks = hostAsks.filter(({ askId }) => askId !== report.askId);
        if (returned !== undefined) completeRun(returned.result);
        return a.drain();
      }
      if (report?.type === HOST_ASK && stopped && isOpenAIStreamEvent(pushed)) {
        drive(pushed);
        return a.drain();
      }
      if (report !== undefined && report.type !== "__host_cancelled__" && stopped) return [];
      if (report?.type === HOST_COMPLETE) {
        releaseNotRun();
        completeRun(report.result);
        return a.drain();
      }
      const hostEvent = isJsonObject(pushed) && (pushed.type === "__host_cancelled__" || pushed.type === "__host_error__");
      if (stopped) {
        // The run is over: a native that still arrives opens and closes nothing. A host's
        // second word on how it ended adds nothing either, but for an error after a stop
        // that found every turn closed: that stop decided nothing.
        if (hostEvent && (ended || pushed.type === "__host_cancelled__")) return [];
        if (hostEvent && isOpenAIStreamEvent(pushed)) {
          ended = true;
          drive(pushed);
          return a.drain();
        }
        // Named only: an event of the API repeats what the request held (instructions, tools, settings).
        unread("event", "unplaced", isJsonObject(pushed) ? pushed.type : undefined, pushed);
        return a.drain();
      }
      if (hostEvent && pushed.type === "__host_cancelled__") {
        // The same closes as at the end of the stream, with the reason only the host
        // knows. So a turn that waits for an approval still closes as paused: the
        // saved run can be resumed with an answer.
        stopped = true;
        hostAsks = []; // the stop ends what the app itself has asked
        // Nothing of the run has come yet, for example while approved calls work: who waits for it is told all the same.
        // After the end of the stream there is nobody to tell: a late press of a button is no news.
        if (a.turns === 0 && !flushed) a.openTurn(`turn_${invokeStem}_${++turnCounter}`, threadId);
        const closed = closeAll();
        ended = closed.some((ev) => ev.type === "turn.abort" || ev.type === "turn.done");
        return closed.map((ev) => (ev.type === "turn.abort" ? { ...ev, reason: "cancelled" } : ev));
      }
      // A report that can't be read says nothing about the run: it leaves its notice, and the run goes on.
      // What comes is of a run, or its error: neither is of a question that stands in a turn of its own.
      if (report === undefined && (!hostEvent || isOpenAIStreamEvent(pushed))) closeOwnTurn();
      if (hostEvent) failedByApp ||= isOpenAIStreamEvent(pushed);
      else if (failedByApp && report === undefined) {
        unread("event", "unplaced", isJsonObject(pushed) ? pushed.type : undefined, pushed);
        return a.drain();
      }
      const routed = routeModelRound(pushed);
      if (routed === undefined) return a.drain();
      // LV: a host may push the SDK's LIVE stream objects (undefined members,
      // Dates, class instances, cycles), not the JSON round-tripped shape the
      // corpus records, and the carried-member `JsonValue.parse` sites threw a
      // ZodError on them (a no-throw check, 2026-09-24: 6 of 9 live
      // shapes). The native arrives already normalized: `withAtomicPush` ran core's
      // `toJsonValueSafe` on it (JSON semantics per node: toJSON honoured,
      // undefined dropped, Date → ISO string), and it owns the no-throw
      // guarantee too. This inner push MUST NOT catch; a throw here is the
      // wrapper's signal to discard the batch and rebuild.
      if (!isJsonObject(routed) || !isOpenAIStreamEvent(routed)) {
        // Graceful guard (Tenet 6): route a genuinely unrecognisable payload through
        // the vendor channel, less what `carriedToolConfig` omits, rather than
        // throwing. Nest under `native` so a
        // payload carrying its own `type` key does NOT clobber the event type.
        // A COPY (`carriedToolConfig` parses), like every other carry path: plain input
        // arrives by reference, so carrying it as-is would alias the host's
        // object into an emitted event, and would forward an own `__proto__`
        // key (review checks, 2026-09-24).
        unread("event", isJsonObject(routed) && NATIVE_KINDS.has(routed.type) ? "malformed" : "unknown", isJsonObject(routed) ? routed.type : undefined, routed);
        return a.drain();
      }
      const checked = readable(routed);
      // Said even when the rest is mapped, so nothing is left out without a sign.
      if (!checked.whole) a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "TypeError" });
      if (checked.native !== undefined && isOpenAIStreamEvent(checked.native)) drive(checked.native);
      if (returned !== undefined) completeRun(returned.result);
      return a.drain();
    },
    flush(): AgEvent[] {
      failedByApp = false;
      flushed = true;
      return closeAll();
    },
  };
}

export * from "./input.js";
export { clientTool, editable, type OpenaiFunctionTool } from "./input-tools.js";
export { markFailures, markServerFailures } from "./mark-failures.js";
export { OPENAI_CARRIED, OPENAI_NOT_CARRIED } from "./unread.js";
export { PACKAGE } from "./version.js";
