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
  publicLink,
  publicTitle,
  type AgEvent,
  type AgFinishReason,
  AgMeta,
  AgProviderMeta,
  AgUsage,
  type AgSafety,
  type AgSource,
  type AgPausedAsk,
  type AgCitation,
  JsonValue,
  type Normalizer,
  StreamAssembler,
  NORMALIZER_ERROR_MESSAGE,
  readLimit,
  publicErrorText,
  withAtomicPush,
  toJsonValueSafeWithIssues,
  type ToolOutcome,
  type TurnDoneFields,
} from "@silverprotocol/core";
import { CleanedTexts, failureText, withoutCopies } from "./failure-copies.js";
import { carried, cleanData, cleanPart, cleanTexts, codeOf, functionText, hostedErrorText, lateResult, patchText, shellOutput } from "./failures.js";
import { cleanNew, keepSealed, KNOWN } from "./new-members.js";
import { hidesArguments, warningsOn, warningText, withWarning } from "./warnings.js";
import { readable } from "./readable.js";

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
  /** url_citation and file_citation annotations on the text part. */
  annotations?: OpenAIAnnotation[];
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

// ── OpenAI native BUILT-IN tool call shapes (playbook 2026-07-03 SDK-bump
// adaptation, Finding #1 — @openai/agents-core 0.2.1 → 0.12.0). Shell /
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
// `tool_output` event names Finding #1 already fixed for shell/apply-patch,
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
 *  for a completed Computer-Use call). `output` is ALWAYS the
 *  `computer_screenshot` shape (a `data:image/png;base64,…` URL) — NO
 *  `status`/error discriminant exists on this wire arm (unlike shell/apply-
 *  patch results), so the facet maps every occurrence to `outcome:"ok"`.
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
  // Widened (playbook 2026-07-03 SDK-bump adaptation, Finding #1 + the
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
  // — OR, widened (Finding #1 + the fixture-drift ratchet's computer_call_result
  // finding), a Shell/Apply-Patch/Computer-Use result (DIFFERENT `output`
  // shape per discriminant; `hosted_tool_call` never reaches this event, see its
  // own doc).
  //
  // structuredContent (the ggui cache marker, spec §2.1/§4) has TWO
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
     * agents-core 0.15.0+ (`RunToolCallOutputItem.executionStatus`, a single
     * literal): present ONLY when the runner actually invoked the function
     * tool (`toolExecution.mjs` sets it right after `invokeFunctionTool`
     * returns). Absent when the result item was synthesized instead — an
     * input-guardrail rejection, a sibling cancellation, an approval refusal —
     * so a consumer can tell a tool's own result from a runner-substituted
     * one. Wrapper-level (not a protocol item field), so the fixture-drift
     * inventory cannot see it; census-caught on the first live capture after
     * 0.14.2 (echo-gpt56 @ 0.17.0). Carried verbatim on `tool.done`
     * providerMetadata alongside `caller`. Built-in tool results (shell /
     * apply_patch / computer / program) never carry it on the SDK side.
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

/** A tool approval request item (RunToolApprovalItem) — the function call that
 *  needs human approval rides in rawItem. */
interface OpenAIToolApprovalItem {
  type: "function_call";
  name: string;
  /** A hosted MCP request has none, only its `id`. */
  callId?: string;
  arguments: string;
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
  /** `model` (OA-12): openai-node `Response.model` — the model id the API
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
  item_id: string;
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
/** openai-node `ResponseRefusalDeltaEvent` — a streamed fragment of a
 *  `refusal` content part's text (snake_case `item_id`/`delta`). Carried via the
 *  `model` carrier. */
interface OpenAIResponsesRefusalDelta {
  type: "response.refusal.delta";
  item_id: string;
  delta: string;
}
/** openai-node `ResponseRefusalDoneEvent` — the `refusal` part of `item_id` is
 *  complete; `refusal` carries its whole text. Carried via the `model` carrier. */
interface OpenAIResponsesRefusalDone {
  type: "response.refusal.done";
  item_id: string;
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
     *  `type:"reasoning"` members (OA-11; see `terminalReasoningItems`). Typed as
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
 * it losslessly). Absent/empty output ⇒ `[]` ⇒ byte-identical to pre-OA-11.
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
    // OA-14: openai-node `ResponseOutputMessage.phase` (`'commentary' |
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
  | OpenAIRawModelStreamEvent
  | OpenAIHostError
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
 * OA-15 (draft.4 — SPEC.md §8.0 graceful degradation, §10 item 23; spec
 * 89c57db): the `turn.done` finish fields for a native reason. `finishReason`
 * is `mapFinishReason(reason)`; `finishReasonRaw` — the native value byte for
 * byte — rides along ONLY when that mapping fell back ("other"/"unknown") AND a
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
  return isFallback && typeof reason === "string" ? { finishReason, finishReasonRaw: failureText(reason) } : { finishReason };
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

/** What a tool result says about a part it leaves out: its kind, media type and
 *  size, never its content, name, URL or file id. */
type OmittedToolPart = { kind: "image" | "file" | "other"; mediaType?: string; bytes?: number };

/** `_meta` key on a `tool.done` whose result left image or file parts out. */
const OMITTED_PARTS_META_KEY = "openai/omittedParts";

function describeOmittedPart(part: JsonValue, block: AgBlock | undefined): OmittedToolPart {
  const type = isJsonObject(part) ? part.type : undefined;
  const kind = type === "image" || type === "input_image" ? "image" : type === "file" || type === "input_file" ? "file" : "other";
  if ((block?.type !== "image" && block?.type !== "file") || block.source.type !== "base64") return { kind };
  const { mediaType, data } = block.source;
  // The bare type only: a media type's parameters can hold a file name.
  // Each side is at most 127 characters (RFC 6838); a longer one is left out.
  const bare = /^[a-z0-9][a-z0-9.+-]{0,126}\/[a-z0-9][a-z0-9.+-]{0,126}(?=$|;)/i.exec(mediaType)?.[0];
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { kind, ...(bare !== undefined ? { mediaType: bare.toLowerCase() } : {}), bytes: (data.length / 4) * 3 - padding };
}

/**
 * A function result's output as blocks. Text always. With `carryMedia`, images
 * and files too, in their order: inline data whole, whatever its size, and a
 * file id as the id; `unmapped` holds each part no block fits, for the caller
 * to carry on `ext.openai.unparsed`. Without it, `omitted` describes each part
 * left out, in order (see `OpenaiNormalizerOptions.carryToolImagesAndFiles`).
 * `failed`: the SDK marks the result as cut short, so its texts lose known forms of keys.
 */
function toolOutputToAgBlocks(output: OpenAIFunctionCallResultItem["output"], carryMedia: boolean, failed: boolean): {
  content: AgBlock[];
  unmapped: JsonValue[];
  omitted: OmittedToolPart[];
} {
  const said = failed ? failureText : functionText;
  if (typeof output === "string") {
    return { content: output.length > 0 ? [{ type: "text", text: said(output) }] : [], unmapped: [], omitted: [] };
  }
  // A malformed item with no output at all: the push guard reports it.
  if (output === undefined || output === null) throw new TypeError("function result without an output");
  // Read as JSON: the declared arms are the text ones, the wire has more.
  const raw: JsonValue = JsonValue.parse(output);
  const content: AgBlock[] = [];
  const unmapped: JsonValue[] = [];
  const omitted: OmittedToolPart[] = [];
  for (const part of Array.isArray(raw) ? raw : [raw]) {
    const block = toolOutputPartToAgBlock(part);
    if (block?.type === "text" || (block !== undefined && carryMedia)) content.push(block.type === "text" ? { ...block, text: said(block.text) } : failed ? AgBlock.parse(cleanPart(JsonValue.parse(block))) : block);
    else if (carryMedia) unmapped.push(failed ? cleanPart(part) : part);
    else omitted.push(describeOmittedPart(part, block));
  }
  return { content, unmapped, omitted };
}

/** A tool result's `_meta` with the description of its omitted parts, when it
 *  has any. The key is the facet's own: one the tool supplies is not carried. */
function withOmittedParts(meta: AgMeta | undefined, omitted: OmittedToolPart[]): AgMeta | undefined {
  if (omitted.length > 0) return AgMeta.parse({ ...meta, [OMITTED_PARTS_META_KEY]: omitted });
  if (meta === undefined || !Object.hasOwn(meta, OMITTED_PARTS_META_KEY)) return meta;
  const { [OMITTED_PARTS_META_KEY]: _supplied, ...rest } = meta;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// ─── usage mapping: OpenAI response usage → AgUsage ──────────────────────────
// cumulative:false — OpenAI usage is FINAL (not cumulative like Anthropic).
// Spec §4 (draft.3): `output_tokens` is already reasoning-INCLUSIVE upstream
// ("billed as output tokens"), so it is carried verbatim and
// `output_tokens_details.reasoning_tokens` lands on `reasoningTokens` as the
// breakdown — never added to outputTokens.
function mapUsage(usage: OpenAIResponseUsage | undefined): AgUsage | undefined {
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
  // Provider-reported cost (e.g. OpenRouter `cost`) maps verbatim to costUsd.
  if (typeof usage.cost === "number") u.costUsd = usage.cost;
  return u;
}

/** The detail keys `mapUsage` maps, per detail object (number values only). */
const MAPPED_USAGE_DETAILS: ReadonlyArray<readonly [field: "input_tokens_details" | "output_tokens_details", mapped: ReadonlySet<string>]> = [
  ["input_tokens_details", new Set(["cached_tokens", "cache_write_tokens"])],
  ["output_tokens_details", new Set(["reasoning_tokens"])],
];

/**
 * The usage-detail entries `mapUsage` leaves unmapped, as received: per detail
 * object, every key but the mapped ones (a mapped key whose value is not a
 * number is not mapped, so it rides here), nested values verbatim. openai 7.43.0
 * types no other detail keys; an OpenAI-compatible provider can send more on
 * the same wire (a flat `audio_tokens`, a nested `by_modality`). AgUsage has no
 * field for them, so they ride `ext.openai.unparsed {name:"usage-details", raw}`
 * beside the mapped usage (SPEC §8.0 graceful degradation), never inside it.
 * A detail value that is not an object rides whole. `undefined` when nothing
 * is unmapped, so no empty carry is emitted. A copy via `JsonValue.parse`:
 * no own `__proto__` key survives (SPEC §13.7).
 */
function unmappedUsageDetails(usage: unknown): { [k: string]: JsonValue } | undefined {
  if (!isJsonObject(usage)) return undefined;
  const out: { [k: string]: JsonValue } = {};
  for (const [field, mapped] of MAPPED_USAGE_DETAILS) {
    const details = usage[field];
    if (details === undefined || details === null) continue;
    const copy = carriedToolConfig(details);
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

/** Whether a count in it is not 0: OpenAI sends the zeros with every reply. */
const hasCount = (v: JsonValue): boolean => (typeof v === "number" ? v !== 0 : typeof v === "object" && v !== null && Object.values(v).some(hasCount));

/** What tools of OpenAI used beside the reply's own tokens: billed searches, tokens of pictures. Only of a tool that used something. */
function usedByTools(usage: unknown): JsonValue | undefined {
  const copy = isJsonObject(usage) ? carriedToolConfig(usage) : undefined;
  const used = copy !== undefined && isJsonObject(copy) ? Object.entries(copy).filter(([, one]) => hasCount(one)) : [];
  return used.length > 0 ? Object.fromEntries(used) : undefined;
}

// ─── output_text annotations → AgCitation ──────────────────────────────────
/**
 * A part's annotations as received. A terminal event has them at the top level of the
 * part; the SDK's converter moves them to `providerData.annotations` on the run-item
 * (and on a `response_done` item). Anything but an array is no annotations.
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

/** What names one page, without a login or a known key in its address. A title that is the address itself reads the same. Chat Completions
 *  nests it in a citation. */
function withCleanLink(v: JsonValue): JsonValue {
  if (!isJsonObject(v)) return v;
  const out = { ...v };
  for (const name of ["url", "title", "filename"]) {
    const one = v[name];
    if (typeof one === "string") out[name] = one === v.url ? publicLink(one) : publicTitle(one);
  }
  if (out.url_citation !== undefined) out.url_citation = withCleanLink(out.url_citation);
  return out;
}

/**
 * Split a part's raw annotations. A `url_citation` with a string `url` maps
 * to an AgCitation; every other annotation (file_citation,
 * container_file_citation, file_path, …) has no citation target and stays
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
/** PH-2 / OA-14: an OpenAI message `phase` as a vendor MARKER — a non-empty
 *  string, verbatim — or `undefined`. openai-node types it
 *  `'commentary' | 'final_answer' | null`; null and "" carry no marker, so they
 *  yield neither a `providerMetadata.phase` carry nor an ext.openai.late-phase
 *  (spec ruling (a), SPEC §10 item 26). Read through `unknown`: the
 *  run-item field is envelope-only-validated wire data (JsonValue boundary). */
function vendorPhase(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// ─── hosted MCP tool entries ─────────────────────────────────────────────────
/** A `{tool_names, read_only}` filter, by its two known members. */
function mcpToolFilter(v: JsonValue | undefined): JsonValue | undefined {
  if (!isJsonObject(v)) return undefined;
  const out: { [k: string]: JsonValue } = {};
  if (isStringArray(v.tool_names)) out.tool_names = v.tool_names;
  if (typeof v.read_only === "boolean") out.read_only = v.read_only;
  return out;
}

function isStringArray(v: JsonValue | undefined): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === "string");
}

/**
 * The members of a hosted MCP tool entry (`type: "mcp"`) this facet carries.
 * The entry is the host's own tool configuration, so it also holds connection
 * settings; those are not part of the listing. A member absent from this table,
 * one a later SDK adds included, is not carried, and neither is a listed member
 * whose value does not have the shape its reader checks.
 */
const MCP_ENTRY_MEMBERS: ReadonlyMap<string, (v: JsonValue) => JsonValue | undefined> = new Map([
  ["type", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["server_label", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["server_description", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["connector_id", (v: JsonValue) => (typeof v === "string" ? v : undefined)],
  ["allowed_tools", (v: JsonValue) => (isStringArray(v) ? v : mcpToolFilter(v))],
  ["allowed_callers", (v: JsonValue) => (isStringArray(v) ? v : undefined)],
  [
    "require_approval",
    (v: JsonValue) => {
      if (typeof v === "string") return v;
      if (!isJsonObject(v)) return undefined;
      const always = mcpToolFilter(v.always);
      const never = mcpToolFilter(v.never);
      return { ...(always !== undefined ? { always } : {}), ...(never !== undefined ? { never } : {}) };
    },
  ],
  ["defer_loading", (v: JsonValue) => (typeof v === "boolean" ? v : undefined)],
]);

/** The connection settings of a hosted MCP server, in the wire and the SDK
 *  option spellings, as they appear beside a server label on an object that is
 *  not itself an `mcp` entry (whose other members are carried). */
const MCP_CONNECTION_MEMBERS: ReadonlySet<string> = new Set([
  "server_url",
  "serverUrl",
  "authorization",
  "headers",
  "tunnel_id",
  "tunnelId",
]);

/** Members that hold a credential wherever they stand, by their name without case, `-` and `_`:
 *  the names that core's `publicNative` has. */
const CREDENTIAL_MEMBERS: ReadonlySet<string> = new Set([
  "authorization", "proxyauthorization", "apikey", "xapikey", "xgoogapikey", "accesstoken", "refreshtoken", "idtoken", "authtoken", "xauthtoken", "bearertoken",
  "sessiontoken", "xamzsecuritytoken", "clientsecret", "secretkey", "secretaccesskey", "awssecretaccesskey", "privatekey", "password", "passwd", "passphrase", "cookie", "setcookie",
]);

/** A text, or a list of texts, under such a name. A property of a schema with that name is an object, and stays. */
function isCredentialMember(name: string, v: JsonValue): boolean {
  return (typeof v === "string" || (isStringArray(v) && v.length > 0)) && CREDENTIAL_MEMBERS.has(name.toLowerCase().replace(/[-_]/g, ""));
}

/**
 * A copy of `value` in which every hosted MCP tool entry, at any depth, is
 * reduced to {@link MCP_ENTRY_MEMBERS}. An object of another type that names a
 * server label loses {@link MCP_CONNECTION_MEMBERS}, a container network
 * policy its `domain_secrets` (`domainSecrets`), and any object the
 * {@link CREDENTIAL_MEMBERS}. Everything else is carried as `JsonValue.parse`
 * gives it. A function tool's `parameters` are a schema, whose properties map
 * names to objects, so a parameter called `headers` or `server_url` is kept.
 * The match is by shape alone: a schema `default` or `examples` value that is
 * itself an object of type `mcp` is reduced too, and so is a Responses
 * `tool_choice` of that type, which loses its `name`.
 */
function carriedToolConfig(value: unknown): JsonValue {
  return reduceToolConfig(JsonValue.parse(value));
}

function reduceToolConfig(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(reduceToolConfig);
  if (!isJsonObject(value)) return value;
  const out: { [k: string]: JsonValue } = {};
  if (value.type === "mcp") {
    for (const [k, v] of Object.entries(value)) {
      const kept = MCP_ENTRY_MEMBERS.get(k)?.(v);
      if (kept !== undefined) out[k] = kept;
    }
    return out;
  }
  const labelled = typeof value.server_label === "string" || typeof value.serverLabel === "string";
  for (const [k, v] of Object.entries(value)) {
    // Assigning this key would set the copy's prototype (§13.7).
    if (k === "__proto__") continue;
    if (labelled && MCP_CONNECTION_MEMBERS.has(k)) continue;
    if ((k === "domain_secrets" || k === "domainSecrets") && Array.isArray(v)) continue;
    if (isCredentialMember(k, v)) continue;
    out[k] = reduceToolConfig(v);
  }
  return out;
}

/** PH-2 (draft.4, SPEC §8.0 item 27): the first-class `phase` for an OpenAI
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
 * Extract `structuredContent` (the ggui cache-marker channel, spec §2.1/§4)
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
/**
 * Parse a JSON string the vendor hands over (tool arguments, a tool's string
 * output) into a JsonValue nested no deeper than core's JSON_SAFE_MAX_DEPTH,
 * the bound every carried native value already has. A node at or below that
 * depth becomes core's max-depth mark, so the emitted event stays inside the depth a
 * consumer folds (AG_EVENT_MAX_DEPTH). `capped` says whether any node was cut.
 * Throws on a string that is not JSON, as `JSON.parse` does.
 */
function parseVendorJson(raw: string): { value: JsonValue; capped: boolean } {
  const { value, issues } = toJsonValueSafeWithIssues(JSON.parse(raw));
  return { value: JsonValue.parse(value), capped: issues.some((i) => i.kind === "max-depth") };
}

/** What a call gives to its tool, by value: of its item, or of the SDK's request for an approval. An item can have it in OpenAI's own only. */
function givenTo(rawItem: unknown): JsonValue {
  const read = (from: unknown, name: string): unknown => (typeof from === "object" && from !== null ? Reflect.get(from, name) : undefined);
  const action = read(rawItem, "action") ?? read(rawItem, "operation");
  const actions = read(rawItem, "actions") ?? action;
  if (actions !== undefined) return carriedToolConfig(actions);
  const text = read(rawItem, "arguments") ?? read(read(rawItem, "providerData"), "arguments");
  if (typeof text !== "string") return null;
  if (text === "") return {};
  try {
    return parseVendorJson(text).value;
  } catch {
    return text;
  }
}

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
 * workspace#21 (guuey#981): the MCP tool result's `_meta`, riding the same
 * host-convention `customData` channel as `structuredContent` (SPEC.md:340) —
 * agents-core 0.18.0 hands it to `MCPServer.customDataExtractor` as
 * `context.resultMeta` (`dist/mcpUtil.d.ts`:41, `result._meta ?? content._meta`
 * at `dist/mcp.mjs`:700); guuey's worker and this repo's capture agent return it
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

function isOpenAIStreamEvent(v: unknown): v is OpenAIStreamEvent {
  if (!isJsonObject(v)) return false;
  if (v.type === "run_item_stream_event") return typeof v.name === "string";
  if (v.type === "raw_model_stream_event") return isJsonObject(v.data);
  if (v.type === "__host_cancelled__") return true;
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
 *                 citations carrier, audit M22 — `response.output_text.done` is a
 *                 no-op; text streams left open by it fall to the defensive
 *                 close-any-dangling-stream fallback in `closeResponse()` /
 *                 `endOpenStreamsAndCloseMessage()` / `emitRoundClose()`)
 *  - reasoning  ← opens at `model:response.output_item.added{reasoning}` (wire
 *                 position), filled from the `model:response.completed` /
 *                 `.incomplete` `response.output` (OA-11 — the final, replayable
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
/** Options for {@link createOpenaiNormalizer}. */
export interface OpenaiNormalizerOptions {
  /**
   * The stem for the ids this facet mints on its own: a fallback turn (a
   * response with no `response.created`, or a host-error sentinel with no turn
   * open) is `turn_<invokeId>_<n>`, and a handoff's subagent turn is
   * `turn_<invokeId>_handoff_<n>`.
   *
   * These ids must be unique across every invoke folded into one reducer. The
   * rnd-14 ruling and INV-BLOCK's collision-free derived ids require it: guuey
   * folds a whole conversation into ONE Reducer, and a repeated turn id
   * re-opens a closed turn, which parks INV-TURN / INV-MSG consumers.
   * The D3 review (finding DC-10) found the old per-normalizer
   * counters (`turn_openai_<n>`, `turn_handoff_<n>`) repeating across invokes.
   *
   * By default each normalizer draws a fresh `openai_<16 hex>` stem from
   * `crypto.getRandomValues`. It's drawn ONCE, outside the atomic inner
   * factory, so a `withAtomicPush` rebuild mints the SAME ids. Pass one to make
   * the output deterministic (replay, tests). A host that passes one MUST keep
   * it unique per invoke within a fold. Ids taken from the wire
   * (`turn_<response.id>`, `turn_resume_<callId>`) are unaffected. This mirrors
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
   * Carry the image and file parts of a function tool's result to clients, as
   * `image` and `file` blocks in the tool result. Default `false`: the result then only says that
   * something was left out, on `tool.done._meta["openai/omittedParts"]`, as
   * `{kind, mediaType?, bytes?}` for each part. Earlier 0.12 versions dropped
   * these parts and said nothing; the default keeps an upgrade from starting to
   * send content your clients never received.
   *
   * It covers those parts only. Whatever it is set to, text is carried, and the
   * SDK turns some returned files into text; so are a computer tool's
   * screenshots, generated images, and a result that arrives after a handoff
   * released its call (`ext.openai.dropped-call`). See the README.
   *
   * The option exists on 0.12 only: on 1.0, versions up to 1.0.0-rc.16 drop
   * these parts, later ones always carry them, and passing it is a type error.
   */
  carryToolImagesAndFiles?: boolean;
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
 * and its guardrail are taken here.
 */
function plainHostError(native: unknown): unknown {
  try {
    if (!(native instanceof Error) || Reflect.get(native, "type") !== "__host_error__") return native;
    const read = (member: string): object => {
      const value: unknown = Reflect.get(native, member);
      return value === undefined ? {} : { [member]: value };
    };
    return { type: "__host_error__", ...read("code"), message: native.message, ...read("usage"), ...read("guardrail") };
  } catch {
    return native;
  }
}

export function createOpenaiNormalizer(options: OpenaiNormalizerOptions = {}): Normalizer {
  const invokeStem = options.invokeId ?? `openai_${mintInvokeNonce()}`;
  const threadId = options.threadId ?? "openai";
  const carryMedia = options.carryToolImagesAndFiles === true;
  const inner = withAtomicPush(() => createInnerOpenaiNormalizer(invokeStem, threadId, carryMedia));
  // The failures of this run whose text lost a key: a copy of one, in what is only passed on, loses it too.
  const cleaned = new CleanedTexts();
  const pass = (events: () => AgEvent[]): AgEvent[] => {
    const made = cleaned.during(events);
    return cleaned.size === 0 ? made : made.map((event) => withoutCopies(event, cleaned));
  };
  return { push: (native) => pass(() => inner.push(plainHostError(native))), flush: () => pass(() => inner.flush()) };
}

/** The output items that the SDK's converter turns into a `hosted_tool_call`. */
const HOSTED_CALL_TYPES: ReadonlySet<string> = new Set(["web_search_call", "file_search_call", "code_interpreter_call", "image_generation_call", "mcp_call", "mcp_list_tools", "mcp_approval_request"]);

/** The output item types that reach the stream: the raw events map the first four, and the
 *  SDK streams a run-item for the others. (It has no run-item for the output of a patch, a
 *  computer or a function call that the API itself lists.) */
const MAPPED_OUTPUT_ITEM_TYPES: ReadonlySet<string> = new Set([
  "message",
  "reasoning",
  "function_call",
  "compaction",
  ...HOSTED_CALL_TYPES,
  "computer_call",
  "shell_call",
  "apply_patch_call",
  "program",
  "tool_search_call",
  "shell_call_output",
  "program_output",
  "tool_search_output",
]);

function createInnerOpenaiNormalizer(invokeStem: string, threadId: string, carryMedia: boolean): Normalizer {
  /** How much of long texts may still be read in this native: one limit for all that is carried of it. */
  let limit = readLimit();
  /** An object of the API or the SDK, passed on: a member that nobody here knows goes out without known forms of keys. */
  const withoutNew = (kind: keyof typeof KNOWN, value: JsonValue): JsonValue => cleanNew(value, KNOWN[kind], (v) => keepSealed(v, carried(v, limit)));
  /** Who called a tool: `callerId` links to the program item's own `callId`. */
  const callerOf = (caller: OpenAIToolCaller | undefined): JsonValue | undefined => (caller === undefined ? undefined : withoutNew("caller", carriedToolConfig(caller)));
  const a = new StreamAssembler();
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
  const recordedGuardrails = new Set<string>();
  let idlessReasoning = 0; // reasoning run-items with no id, for a minted one
  // Open text streams keyed by Responses item_id (textStart once per id).
  const openTextStreams = new Set<string>();
  // OA-11 reasoning-block state. `openReasoning`: rs_ id → the message id its
  // block opened in (at `output_item.added{reasoning}`), awaiting its fill from
  // the terminal output; per-response (cleared by `resetResponseState`).
  // `filledReasoning`: every rs_ id whose block has been filled — normalizer-
  // lifetime, because the SDK's `reasoning_item_created` for it lands AFTER the
  // response closed and must dedupe against it (single source per rs_ id).
  const openReasoning = new Map<string, string>();
  const filledReasoning = new Set<string>();
  // OA-14 phase state. `pendingPhase`: message item id → the phase its raw
  // `output_item.added` announced, awaiting that item's `text.start`
  // (per-response). `carriedPhase`: item id → the phase that rode its
  // `text.start` — normalizer-lifetime, because the run-item it retires
  // `ext.openai.late-phase` against lands AFTER the response closed.
  const pendingPhase = new Map<string, string>();
  const carriedPhase = new Map<string, string>();
  // PH-2 (draft.4 stage 2): text stream ids whose `text.start` already set the
  // first-class `phase:"interim"` (so no `*.end` repeats it), and per-stream
  // `text.end` fields learned for a round close that is STASHED (deferred until
  // its tool results land) — consumed by `emitRoundClose`.
  const interimAtStart = new Set<string>();
  const stashedEndFields = new Map<string, { phase?: string; providerMetadata?: AgProviderMeta; citations?: AgCitation[] }>();
  // Message items whose url citations came with the terminal output, so the run-item,
  // which lands after the close, does not carry them again.
  const citedItems = new Set<string>();
  // O1 (fold/flush option 1): callId → the askId of the `hitl.ask{approval}`
  // emitted for it. A deferred round whose still-pending call has one flushes
  // as `paused` naming that ask (INV-FLUSH (2)).
  const askedApprovals = new Map<string, string>();
  /** What the card of a call was made of, by the call's id. */
  const shown = new Map<string, unknown>();
  /** The calls that the SDK asks about with other arguments than their card has. */
  const askedOtherwise = new Set<string>();
  /** What a question about the call says after the app's own words. */
  function warningFor(callId: string): string | undefined {
    const own = warningText(warnings.get(callId));
    if (!askedOtherwise.has(callId)) return own;
    const other = warningText(hidesArguments);
    return own === undefined || own === other ? other : `${own}\n${other}`;
  }
  const warnings = new Map<string, unknown>(); // by the id of a call: what OpenAI warned of
  /** Whichever item of a call has the warning, the call and its question get it, the newest one if there are several.
   *  A question that went out before has it in the turn's close. */
  function noteWarning(callId: string, rawItem: unknown): void {
    const found = warningsOn(rawItem);
    if (found !== undefined) warnings.set(callId, found);
  }
  // HO-P, the handoff round release (§8.0 item 14, draft.5): function calls
  // started from the raw stream (`tool.start` this invoke) that no run-item has
  // yet named, with their names. A run-item names a call when its `rawItem`
  // carries that call's `callId`, whatever the run-item's name. Also the calls
  // released at a handoff, mapped to the round they were released from.
  const awaitingRunItem = new Map<string, string>();
  const droppedCalls = new Map<string, string>();

  /** HO-P: the `callId` a run-item's `rawItem` carries, if any. */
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
  const closedResponses = new Set<string>();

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
  // Open handoff brackets, keyed by the transfer call's callId (paired turnId
  // + the SAME parentTurnId `subagentStart` used — `subagentDone` must replay
  // it verbatim, mirroring the claude-agent-sdk facet's paired start/done
  // convention). HO-2 (the handoff-drop review, PS-4): matched by callId,
  // not FIFO, because agents-core <=0.8.0 opens a bracket for EVERY transfer
  // the model calls but runs only the first: a bracket closes at
  // `handoff_occurred` for its own call, or at that call's `tool_output` (the
  // handoff never ran).
  const openHandoffs: { turnId: string; parentTurnId: string; callId: string }[] = [];

  /** HO-2: remove and return the open bracket for `callId`, if any. */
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
  const instanceCallIdByItemId = new Map<string, string>();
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
  const refusalCarriedPhase = new Map<string, string>();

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
   * (playbook 2026-07-03 SDK-bump adaptation, Finding #1) — both start a call
   * whose result arrives via a LATER `tool_output` run-item. No-ops if no turn
   * is open (defensive; every caller already calls `ensureResponseOpen()` first).
   */
  function registerPendingTool(callId: string): void {
    if (turnId === undefined) return;
    let pending = pendingToolsByTurn.get(turnId);
    if (pending === undefined) {
      pending = new Set<string>();
      pendingToolsByTurn.set(turnId, pending);
    }
    pending.add(callId);
    turnIdByToolCallId.set(callId, turnId);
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
  /** PH-2: is `streamId`'s text.end still pending in a STASHED round close
   *  (a deferred tool round), i.e. not yet emitted? */
  function isStashedTextStream(streamId: string): boolean {
    for (const stashed of stashedCloseByTurn.values()) {
      if (stashed.openTextStreamIds.includes(streamId)) return true;
    }
    return false;
  }

  function endStashedTextStreams(mId: string, textStreamIds: readonly string[]): void {
    for (const streamId of textStreamIds) {
      // PH-2: a phase learned while this close sat stashed rides its text.end.
      const endFields = stashedEndFields.get(streamId);
      stashedEndFields.delete(streamId);
      a.textEnd(streamId, mId, endFields);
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
    a.closeMessage(mId);
    a.closeTurnDone(tid, fields);
  }

  /**
   * O1 — release a close deferred under §8.0 item 14 at END OF STREAM (flush) or
   * ahead of a host-fed error, per INV-FLUSH (2) as the fold/flush ruling
   * words it (A.5; ruled option 1, "honest flush"). A flush never
   * emits a success turn.done:
   *  - an approval `hitl.ask` was emitted for a still-pending call of this
   *    round ⇒ `turn.done{outcome:{type:"paused", asks}}`, with the deferred
   *    finishReason and usage (the OpenAI approval interruption — the run ends
   *    with no tool_output; the live leg-1 capture, approval-tool-gpt6sol);
   *  - else a non-success deferred outcome (the content_filter arm) ⇒ released
   *    verbatim;
   *  - else ⇒ `message.end` carrying the round's usage (a per-message usage
   *    carrier, so it isn't lost), then `turn.abort{stream-truncated}`.
   */
  function releaseDeferredClose(tid: string, stashed: StashedRoundClose): void {
    const asks: AgPausedAsk[] = [];
    for (const callId of pendingToolsByTurn.get(tid) ?? []) {
      const askId = askedApprovals.get(callId);
      if (askId !== undefined) asks.push({ askId, kind: "approval", toolCallId: callId, ...withWarning(undefined, warningFor(callId)) });
    }
    if (asks.length > 0) {
      emitRoundClose(tid, stashed.msgId, stashed.openTextStreamIds, { ...stashed.fields, outcome: { type: "paused", asks } });
      return;
    }
    if (stashed.fields.outcome.type !== "success") {
      emitRoundClose(tid, stashed.msgId, stashed.openTextStreamIds, stashed.fields);
      return;
    }
    endStashedTextStreams(stashed.msgId, stashed.openTextStreamIds);
    a.closeMessage(stashed.msgId, stashed.fields.usage);
    a.emit({ type: "turn.abort", turnId: tid, reason: "stream-truncated" });
  }

  /** O1: release every deferred close (insertion order: older rounds first). A
   *  handoff still in progress closes before its parent does (INV-FLUSH (2):
   *  innermost nested turn first). */
  function releaseAllDeferredCloses(): void {
    for (const open of openHandoffs.splice(0).reverse()) a.emit({ type: "turn.abort", turnId: open.turnId, reason: "stream-truncated" });
    for (const [tid, stashed] of stashedCloseByTurn) releaseDeferredClose(tid, stashed);
    stashedCloseByTurn.clear();
  }

  /**
   * Close the round now, unless `tid`'s pending-tool set is non-empty — in
   * which case stash everything the close needs (message id, dangling text
   * stream ids, turn.done fields) for the `tool_output` handler (or `flush()`)
   * to replay later. `closeTurnError` paths never call this (they close
   * immediately via `endOpenStreamsAndCloseMessage` — an errored round's
   * pending results are moot, by design).
   */
  function finishOrDeferRound(tid: string, mId: string, textStreamIds: readonly string[], fields: TurnDoneFields): void {
    const pending = pendingToolsByTurn.get(tid);
    if (pending !== undefined && pending.size > 0) {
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
   * `model` (OA-12) rides `message.start.model` — only the authoritative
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
        a.openMessage({ id: msgId, role: "assistant", turnId, threadId, ...(model !== undefined ? { model } : {}) });
      }
      return responseId ?? turnId;
    }
    responseId = respId;
    turnId = respId !== undefined ? `turn_${respId}` : `turn_${invokeStem}_${++turnCounter}`;
    msgId = `msg_${turnId}`;
    // Task 3 (audit M48 review, Finding 1): survives resetResponseState() —
    // see the closure-state doc above.
    lastTopLevelTurnId = turnId;
    a.openTurn(turnId, threadId);
    a.openMessage({ id: msgId, role: "assistant", turnId, threadId, ...(model !== undefined ? { model } : {}) });
    return responseId ?? turnId;
  }

  /**
   * INV-TURN (SPEC:743) for a RESUMED invoke — the c20 ruling, A.6
   * (openai): when a tool result's round is unknown to this invoke
   * (`resolvePendingTurnId` misses) and no response is open, the result is the
   * resumed stream's LEADING event (the live approval-resume capture,
   * 2026-09-24: after `RunState.fromString` + approve/reject, the approved or
   * rejected call's `tool_output` arrives before any `response.created`). Open a
   * turn for it — `turn_resume_<callId>`: deterministic, and never a leg-1
   * `turn_resp_*` id (INV-XINV) — and land the result as its OWN role:"tool"
   * message (`messageId: "<callId>:result"`). The resumed model response then
   * opens its assistant message in this same turn (`ensureResponseOpen`) and its
   * response.completed closes it. Returns the toolDone fields, or `undefined`
   * when the result joins a known round or an open response (unchanged).
   */
  function openTurnForLeadingResult(callId: string): { turnId: string; messageId: string } | undefined {
    if (turnId === undefined) {
      const opened = `turn_resume_${callId}`;
      turnId = opened;
      lastTopLevelTurnId = opened;
      a.openTurn(opened, threadId);
      return { turnId: opened, messageId: `${callId}:result` };
    }
    // Approve-all (the D3 pin, 2026-09-24): the resuming invoke can
    // replay SEVERAL results before its response. While the resume turn is
    // open with no assistant message yet (turnId set, msgId unset — a state
    // only this helper creates), each further result joins THAT turn as its
    // own role:"tool" message; no second turn opens.
    if (msgId === undefined) return { turnId, messageId: `${callId}:result` };
    return undefined;
  }

  /**
   * The owner of a tool result whose call has no `tool.start` in this invoke
   * (SPEC §5.0 INV-XINV): the leading-result turn when no response is open
   * (`openTurnForLeadingResult`), else the open turn, with the result in its
   * own role:"tool" message, `"<callId>:result"`, the id the leading arm
   * derives. A result carrying no `messageId` would land inside the open
   * assistant message. Undefined only while no turn is open, which
   * `openTurnForLeadingResult` never leaves.
   */
  function unmatchedResultOwner(callId: string): { turnId: string; messageId: string } | undefined {
    const leading = openTurnForLeadingResult(callId);
    if (leading !== undefined) return leading;
    return turnId !== undefined ? { turnId, messageId: `${callId}:result` } : undefined;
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
    const text = typeof explanation === "string" && explanation.length > 0 ? failureText(explanation) : failureText(errorMessage ?? "");
    a.openMessage({ id: noticeId, role: "notice", noticeSource: "adapter", turnId: tid, threadId });
    a.emit({
      type: "text.start",
      id: textId,
      messageId: noticeId,
      // The whole object: it is a notice for the user, and SPEC §10 item 53 (d) asks for it as
      // OpenAI gave it. Only known forms of keys leave its texts.
      _meta: AgMeta.parse({ "openai/misalignment": cleanTexts(carriedToolConfig(misalignment)) }),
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
    // OA-11: an rs_ block opened but never filled (e.g. `response.failed`) stays
    // as the spec's own unsealed-block outcome (INV-FLUSH (3)); forget it so a
    // late run-item for it takes the existing `late-reasoning` degrade.
    openReasoning.clear();
    pendingPhase.clear();
    openRefusalBlocks.clear();
    refusalBlocks.clear();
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
    switch (ev.type) {
      case "response.created": {
        if (!approvalWaits) closeHostedTurn(); // a call that never came does not hold the turn
        hostedTurn = undefined;
        hostedAsks = [];
        // A new response: a refusal recorded by a late run-item belongs to the
        // response before it, never to this one; so does its refusal text.
        pendingRefusal = false;
        refusalTextEmitted = false;
        // Authoritative turn open — the real response.id is present at start.
        // OA-12: so is the resolved model id (JsonValue boundary: string-guarded).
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
        if (!openTextStreams.has(ev.item_id)) {
          openTextStreams.add(ev.item_id);
          // OA-14: the phase announced at output_item.added rides text.start
          // (R&D items 13+17, stage 1, ruled 2026-09-23; vercel parity c4f5981).
          const phase = pendingPhase.get(ev.item_id);
          const startMeta = openaiProviderMeta({ phase });
          // PH-2 (draft.4, SPEC §8.0 item 27 + §5 "phase timing"): known before
          // the first delta ⇒ the first-class `phase` goes on text.start.
          const interim = interimPhase(phase);
          a.textStart(ev.item_id, msgId, {
            role: "assistant",
            ...(startMeta !== undefined ? { providerMetadata: startMeta } : {}),
            ...(interim !== undefined ? { phase: interim } : {}),
          });
          if (phase !== undefined) {
            pendingPhase.delete(ev.item_id);
            carriedPhase.set(ev.item_id, phase);
          }
          if (interim !== undefined) interimAtStart.add(ev.item_id);
        }
        // OpenAI text deltas are suffix-only fragments (cumulative:false, the default).
        a.textDelta(ev.item_id, msgId, ev.delta, { cumulative: false });
        return;
      }
      case "response.output_text.done": {
        // NO-OP (audit M22): the citations carrier — `message_output_created` — is
        // the authoritative text-end source (it also reports refusal parts and
        // arrives with the annotated part, so closing here would emit `text.end`
        // BEFORE citations are known). The stream stays in `openTextStreams`;
        // `driveMessageOutputCreated` closes it (with citations if present), or —
        // defensively, if that run-item never arrives — `closeResponse()` /
        // `endOpenStreamsAndCloseMessage()` / `emitRoundClose()` do at native close.
        return;
      }
      case "response.refusal.delta": {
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
      case "response.output_item.done": {
        if (turnId !== undefined) nameUnmapped(ev.item, ev.output_index); // else the terminal output brings it
        if (!isJsonObject(ev.item) || ev.item.type !== "compaction") return; // superseded by the terminal output
        ensureResponseOpen();
        emitCompaction(ev.item);
        return;
      }
      case "response.output_item.added": {
        // OA-11: a reasoning item OPENS its block here — id only, the added event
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
        // OA-14: a message item announces its `phase` here, BEFORE its first
        // text delta — record it for that item's `text.start`. Record only: no
        // response open, no emit, so an absent/null/non-string/empty phase is
        // byte-identical to a stream without this event.
        if (ev.item.type === "message") {
          const itemId: unknown = ev.item.id;
          const phase: unknown = ev.item.phase;
          if (typeof itemId === "string" && typeof phase === "string" && phase.length > 0) {
            pendingPhase.set(itemId, phase);
          }
          return;
        }
        // Authoritative tool-start source (canonical model, A1 §"Spike Findings").
        // Only function_call items carry a tool name + call_id; message items are
        // no-op'd here — their lifecycle is handled elsewhere.
        if (ev.item.type === "function_call" && ev.item.call_id !== undefined && ev.item.name !== undefined) {
          const fcId = ev.item.id;
          const callId = ev.item.call_id;
          ensureResponseOpen();
          // Record the fc_→call_id correlation (the raw argument events carry only
          // the fc_ item id, not the call_id; this mapping allows recovery).
          instanceCallIdByItemId.set(fcId, callId);
          usedCallIds.add(callId);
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
          if (parsed.capped) a.emitExt("openai", "unparsed", { itemId: ev.item_id, arguments: candidate });
        } catch {
          input = {};
          a.emitExt("openai", "unparsed", { itemId: ev.item_id, arguments: rawArguments ?? null });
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
        // OA-11: fill every reasoning block from THIS output (the replayable blob)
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
        approvalWaits = false;
        hostedToCome = (Array.isArray(ev.response.output) ? ev.response.output : []).filter((item) => isJsonObject(item) && (HOSTED_CALL_TYPES.has(String(item.type)) || item.type === "tool_search_call" || (item.type === "tool_search_output" && item.execution === "server"))).length;
        noteSearches(ev.response.output);
        const textStreamIds = Array.from(openTextStreams);
        const reason = ev.response.incomplete_details?.reason;
        const usage = mapUsage(ev.response.usage);
        const toolUsage = usedByTools(Reflect.get(ev.response, "tool_usage"));
        const details = unmappedUsageDetails(ev.response.usage);
        const unmappedDetails = toolUsage !== undefined ? { ...details, tool_usage: toolUsage } : details;
        if (unmappedDetails !== undefined) a.emitExt("openai", "unparsed", { name: "usage-details", raw: withoutNew("usage", unmappedDetails) });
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
        //   refusal (in the terminal
        //     output, or recorded),
        //     response completed     → closeTurnDone success, finishReason:"refusal"
        //   content_filter           → closeTurnDone error-outcome + safety signal
        //   any other incomplete     → closeTurnError{code:reason, usage}
        //   completed, status failed/
        //     cancelled/incomplete   → closeTurnError{code:status, usage}
        //   plain completed          → closeTurnDone success
        // Task 4b: every closeTurnDone arm below routes through
        // `finishOrDeferRound` — a round with pending tool results stashes its
        // ENTIRE close (message + turn) instead of emitting (INV-MSG).
        // closeTurnError does NOT defer (an errored round's pending results are
        // moot, by design) — it still closes the message immediately here.
        // A reply that was also cut or filtered keeps the ending the API gives it: a host
        // counts and retries those. Its refusal text is shown all the same.
        const cutShort = ev.type === "response.incomplete" || unsuccessfulStatus !== undefined || reason === "content_filter";
        if (!cutShort && (pendingRefusal || terminalHasRefusal(ev.response.output))) {
          finishOrDeferRound(currentTurnId, currentMsgId, textStreamIds, {
            outcome: { type: "success" },
            finishReason: "refusal",
            ...(usage !== undefined ? { usage } : {}),
          });
        } else if (reason === "content_filter") {
          const safety: AgSafety[] = [{ category: "content_filter", blocked: true }];
          finishOrDeferRound(currentTurnId, currentMsgId, textStreamIds, {
            outcome: { type: "error", message: "content_filter" },
            ...finishReasonFields(reason),
            safety,
            ...(usage !== undefined ? { usage } : {}),
          });
        } else if (ev.type === "response.incomplete") {
          endOpenStreamsAndCloseMessage();
          a.closeTurnError(currentTurnId, {
            message: reason === undefined ? "incomplete" : failureText(reason),
            ...codeOf(reason),
            ...(usage !== undefined ? { usage } : {}),
          });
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
          // Placed LAST among the error branches so content_filter and
          // `response.incomplete` keep their exact prior precedence and output.
          const unsuccessfulCode =
            unsuccessfulStatus === "incomplete" ? (reason ?? unsuccessfulStatus) : unsuccessfulStatus;
          endOpenStreamsAndCloseMessage();
          a.closeTurnError(currentTurnId, {
            message: failureText(unsuccessfulCode),
            ...codeOf(unsuccessfulCode),
            ...(usage !== undefined ? { usage } : {}),
          });
        } else {
          finishOrDeferRound(currentTurnId, currentMsgId, textStreamIds, {
            outcome: { type: "success" },
            // An unmapped native reason also carries finishReasonRaw.
            ...(finishUnknown ? { finishReason: "unknown" as const } : finishReasonFields(reason)),
            ...(usage !== undefined ? { usage } : {}),
          });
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
        // this turn (rd-15):
        //   message.start {role:"notice", noticeSource:"adapter"} →
        //   one text block, text = `detailed_explanation` verbatim (else
        //   error.message), text.start `_meta["openai/misalignment"]` = the
        //   WHOLE object verbatim (wire names, steer, unknown keys) →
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
        a.closeTurnError(turnId, {
          message: err?.message === undefined ? "response.failed" : failureText(err.message),
          ...codeOf(err?.code),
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
          message: failureText(ev.message),
          ...codeOf(ev.code),
        });
        return;
      }
      // Duplicate raw families IGNORED per the canonical model:
      //   response.output_text.done is its own no-op arm above (audit M22);
      //   response.output_item.done, response.in_progress, content_part.* are not
      //   authoritative sources.
      default:
        return;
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

  /** End any still-open text streams (defensive), then close the open message. */
  function endOpenStreamsAndCloseMessage(): void {
    if (msgId !== undefined) {
      endStashedTextStreams(msgId, Array.from(openTextStreams));
      endOpenRefusalBlocks(msgId);
      a.closeMessage(msgId);
    }
  }

  /**
   * Map a `message_output_created` run-item: the AUTHORITATIVE text-end +
   * citations source (audit M22). The text itself already streamed from the raw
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
   * Correlation (OA-14 — id FIRST, FIFO fallback; protocol package rd-13-17
   * §2 stage 1): on the direct OpenAI wire the raw delta's `item_id` and the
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
   * the run-item id + the raw annotations array verbatim (review finding on M22).
   * A part with no annotations has nothing to lose — the plain `continue` stays.
   *
   * ID-LESS SYNTHESIZED MESSAGE (agents-core ≥0.13.2): `errorHandlers.
   * invalidFinalOutput` recovery pushes a final assistant message built by
   * `createRunErrorFinalOutputItem` (errorHandlers.mjs:23 → helpers/message.mjs:
   * 45-59) — `{type:"message", role:"assistant", status:"completed", content:
   * [{type:"output_text", text}]}` with NO `id`, NO annotations, and NO preceding
   * `response.output_text.delta` events (the handler synthesizes the text; it
   * never streamed). It arrives past the terminal close, where the drop points
   * below would eat its text — a completed turn whose SDK-reported final output
   * never reaches AgJSON (Tenet 6 violation). Every message the model itself
   * produces carries an id on this seam (`msg_…`/`msg_tmp_…`, #128 capture), so
   * `item.id === undefined` discriminates "this text never streamed". Id-less
   * parts are handled FIRST and never enter the FIFO stream match: pairing a
   * never-streamed part against an open stream would close the model's own
   * stream against the wrong text (and drop the synthesized text with it).
   * Routing: text → `ext.openai.late-message` (with the retained top-level
   * turnId as the `forTurnId` fold anchor); annotations (none in practice for the synthesized
   * item, but structurally possible) keep riding the DOCUMENTED
   * `ext.openai.late-citations` channel — late-message never absorbs it.
   * Never emit real text.start/delta/end here — fabricating a stream id for a
   * block the wire never streamed is exactly the correlation-invention Tenet 6
   * forbids, and grafting text onto a closed turn breaks INV-MSG at the
   * Reducer. Cost of the discriminator on a hypothetical provider that omits
   * message ids on genuinely-streamed text: one redundant vendor ext event —
   * never a duplicated or corrupted core stream.
   */
  function driveMessageOutputCreated(item: OpenAIAssistantMessageItem): void {
    for (const part of item.content) {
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
          if (typeof part.text === "string" && part.text.length > 0) {
            // `forTurnId`, not `turnId`: the envelope's `turnId` is a RESERVED
            // ext key (engine-owned; a payload `turnId` would relocate under
            // `shadowed` per the M49 anti-clobber).
            const anchor = turnId ?? lastTopLevelTurnId;
            a.emitExt("openai", "late-message", {
              text: part.text,
              ...(anchor !== undefined ? { forTurnId: anchor } : {}),
              // phase (0.14.0) has no streamed text.end to ride on this path —
              // it joins the same lossless carry as the text itself.
              ...(item.phase !== undefined ? { phase: item.phase } : {}),
            });
          }
          const annotations = partAnnotations(part);
          if (annotations.length > 0) a.emitExt("openai", "late-citations", { annotations: withoutNew("annotations", annotations) });
          continue;
        }
        // The text's own response has closed — see doc above. A turn can be open all the
        // same: the one a hosted call of that response got, which has no text.
        if (msgId === undefined || openTextStreams.size === 0) {
          const all = partAnnotations(part);
          const annotations = citedItems.has(item.id) ? splitAnnotations(all, part.text).unmapped : all;
          if (annotations.length > 0) a.emitExt("openai", "late-citations", { itemId: item.id, annotations: withoutNew("annotations", annotations) });
          // phase (0.14.0): the live wire delivers the FINAL round's
          // message_output_created AFTER response_done has closed the message
          // (census-caught on the first 0.14.0 gpt-5.6-sol capture), so the
          // text.end carry below is unreachable for it — only tool-round
          // (deferred-close) messages ever reach it. Same post-close degrade
          // convention as late-citations: a dedicated itemId-keyed vendor
          // carry, one per phase-bearing part.
          // OA-14: RETIRED when this id's SAME phase already rode its text.start
          // (the live case); kept — lossless — when only the run-item knows it,
          // or knows a different value.
          // PH-2: null/"" is no marker at all (spec ruling (a)) — neither
          // a carry nor a late-phase ext.
          const lateItemPhase = vendorPhase(item.phase);
          if (lateItemPhase !== undefined && carriedPhase.get(item.id) !== lateItemPhase) {
            if (isStashedTextStream(item.id)) {
              // PH-2 case (ii): the round close is STASHED (a deferred tool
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
        // OA-14: id first, FIFO fallback — see "Correlation" in the doc above.
        const streamId =
          item.id !== undefined && openTextStreams.has(item.id) ? item.id : openTextStreams.values().next().value;
        if (streamId === undefined) continue; // defensive: no matching open stream
        openTextStreams.delete(streamId);
        const { citations, unmapped } = splitAnnotations(partAnnotations(part), part.text);
        if (unmapped.length > 0) a.emitExt("openai", "late-citations", { itemId: streamId, annotations: withoutNew("annotations", unmapped) });
        // phase (0.14.0) rides the matching text.end's providerMetadata —
        // PER-PART, not message.metadata: this facet folds a response into ONE
        // message, and a program-driven turn emits multiple message items with
        // DIFFERENT phases (commentary vs final_answer) whose message-level
        // merge would clobber (see OpenAIAssistantMessageItem.phase's doc).
        const itemPhase = vendorPhase(item.phase);
        const phaseMeta = openaiProviderMeta({ phase: itemPhase });
        // PH-2 case (i): known before this block's text.end ⇒ the end carries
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
      }
    }
  }

  /**
   * OA-11: open the reasoning block for `rsId` in the current message — once per
   * id (a re-announce, or an id already filled, is a no-op). `id` and `itemId`
   * are both the `rs_` id (the run-item path's convention). Called from
   * `output_item.added{reasoning}` so the block takes its WIRE position, and
   * defensively from the terminal fill for an item never announced.
   */
  function openReasoningBlock(rsId: string): void {
    if (msgId === undefined || rsId.length === 0) return;
    if (openReasoning.has(rsId) || filledReasoning.has(rsId)) return;
    // A minted id is no `itemId`.
    if (translated !== undefined) a.reasoningStart(rsId, msgId);
    else a.emit({ type: "reasoning.start", id: rsId, messageId: msgId, itemId: rsId });
    openReasoning.set(rsId, msgId);
  }

  /**
   * OA-11: fill + seal an OPEN reasoning block: one `reasoning.delta` per
   * non-empty summary part (`partIndex` = the wire `summary_index`), then
   * `reasoning.opaque` (the replayable ciphertext, `itemId` = rs_) BEFORE
   * `reasoning.end`, so "sealed" means complete (the spec's recommendation;
   * the Claude signature-before-stop order). The facet never consumes
   * `response.reasoning_summary_text.delta` (the raw default arm drops it), so
   * this is the ONLY place summary text is emitted — no double under INV-DELTA.
   *
   * Full reasoning text is not sent: the end event says that it was left out
   * (`providerMetadata.reasoningText: "omitted"`), with a summary or without one.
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
    for (const part of summary) {
      if (part.text.length > 0) {
        a.emit({ type: "reasoning.delta", id: rsId, messageId: mId, delta: part.text, partIndex: part.partIndex });
      }
    }
    const omitted = full.some((part) => part.text.length > 0);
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

  /** OA-11: fill every reasoning block from a terminal event's `response.output`
   *  (see `terminalReasoningItems` for why this, not `output_item.done`, is the
   *  source). An item never announced by `output_item.added` opens here
   *  (defensive — position is then the terminal event's). */
  // ── Context compaction ──
  // The model's marker that stands for all context before it. A replayed history starts at
  // it, so its block takes the item's own place in the reply, ahead of the text that follows:
  // from the item's `done` event, else from the terminal output, before the reply closes.
  // The run-item comes after that close, when no block can be added any more.
  const sentCompactions = new Set<string>();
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
  const namedOutput = new Set<string>();
  const hostedByName = new WeakSet<object>(); // hosted calls of other models, listed under their tool's name
  const plainName = (type: unknown): string | undefined => (typeof type === "string" && /^[\w.-]{1,64}$/.test(type) ? type : undefined);

  function nameUnmapped(item: JsonValue, index: unknown): void {
    const o = isJsonObject(item) ? item : {};
    if (hostedByName.has(o)) return;
    const parts = o.type === "message" && Array.isArray(o.content) ? o.content.filter((p) => !isJsonObject(p) || (p.type !== "output_text" && p.type !== "refusal")) : [];
    if (typeof o.type === "string" && MAPPED_OUTPUT_ITEM_TYPES.has(o.type) && parts.length === 0) return;
    // Without an id, its place in the reply: the item's own event and the terminal output agree on it.
    const key = typeof o.id === "string" && o.id.length > 0 ? `id ${o.id}` : `at ${turnId ?? ""} ${String(index)}`;
    if (namedOutput.has(key)) return;
    namedOutput.add(key);
    if (parts.length === 0) {
      const itemType = plainName(o.type);
      a.emitExt("openai", "unparsed", { name: "output-item", ...(itemType !== undefined ? { itemType } : {}) });
    }
    for (const part of parts) {
      const partType = plainName(isJsonObject(part) ? part.type : undefined);
      a.emitExt("openai", "unparsed", { name: "content-part", ...(partType !== undefined ? { partType } : {}) });
    }
  }

  function fillReasoningFromTerminalOutput(output: JsonValue | undefined): void {
    for (const item of terminalReasoningItems(output)) {
      if (filledReasoning.has(item.id)) continue;
      openReasoningBlock(item.id);
      fillReasoningBlock(item.id, item.summary, item.encryptedContent, item.full);
    }
  }

  /**
   * Map a `reasoning_item_created` run-item (Task 3, audit M48). Since OA-11 it
   * is the FALLBACK source: on the live wire it lands after `response.completed`,
   * whose output already filled the block, so a run-item whose `rs_` id is in
   * `filledReasoning` is a no-op (single source per id — no duplicate block, no
   * `late-reasoning` ext). If raw `output_item.added` opened the block but no
   * terminal output has filled it yet, the run-item fills that block in place.
   * Only with NO raw reasoning events for the id (run-item-only streams) does the
   * pre-OA-11 mapping below still run, unchanged:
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
   * was a genuine loss (review finding on M48). Mirrors `ext.openai.late-citations`
   * (M22) exactly: route it through the lossless vendor channel instead of the bare
   * return.
   */
  function driveReasoningItemCreated(item: OpenAIReasoningItem): void {
    // OA-11 dedupe: already filled from the terminal output (or an earlier run-item).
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
      return;
    }
    // An item with no id gets one of its own: two that share an id lose the second.
    // So does an item of a translated reply: its id is not one the provider issued.
    const providerId = item.id !== undefined && item.id.length > 0 && item.id !== "FAKE_ID" ? item.id : undefined;
    const itemId = translated === undefined ? providerId : undefined;
    const id = itemId ?? `reasoning_${invokeStem}_${++idlessReasoning}`;
    const text = joinedText(summary);
    const mark = joinedText(full).length > 0 ? openaiProviderMeta({ reasoningText: "omitted" }) : undefined;
    a.emit({ type: "reasoning.start", id, messageId: msgId, ...(itemId !== undefined ? { itemId } : {}) });
    if (text.length > 0) a.reasoningDelta(id, msgId, text);
    if (mark !== undefined) a.emit({ type: "reasoning.end", id, messageId: msgId, providerMetadata: mark });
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
    // OA-11: a terminal output naming this rs_ later must not open a second block.
    if (itemId !== undefined) filledReasoning.add(itemId);
  }

  /** Resolve the turn a pending tool call started under (Task 4b) — a plain
   *  lookup, no side effects; call BEFORE `a.toolDone` so its `turnId` field
   *  can be set explicitly (the result may land after a later round opened). */
  function resolvePendingTurnId(callId: string): string | undefined {
    return turnIdByToolCallId.get(callId);
  }

  /**
   * After `a.toolDone` has fired for `callId` under `doneTurnId`, clear the
   * pending bookkeeping and — if the turn's pending set just drained to empty
   * — replay any stashed deferred round-close (Task 4b, INV-MSG). Shared by
   * the `function_call` `tool_output` arm and the built-in Shell/Apply-Patch
   * `tool_output` arm (playbook 2026-07-03 SDK-bump adaptation, Finding #1).
   */
  /**
   * HO-P, the handoff round release (§8.0 item 14, draft.5). Called at
   * `handoff_occurred`, after the executed transfer's `tool.done` drained, with
   * that transfer's round (the handoff's SOURCE round). Each call of that round
   * still without a result that is a `function_call` this invoke started and
   * that no run-item has named stops being pending: it is carried as
   * `ext.openai.dropped-call {toolCallId, name, forTurnId,
   * reason:"no-run-item-at-handoff"}`, never as a `tool.done`. When nothing of
   * the round is then pending, the deferred close is released here (a
   * `message.end`, then the deferred `turn.done`), so the carry sits inside the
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
  function releaseDroppedCalls(sourceTurnId: string | undefined): void {
    if (sourceTurnId === undefined) return;
    const pending = pendingToolsByTurn.get(sourceTurnId);
    if (pending === undefined || pending.size === 0) return;
    for (const callId of [...pending]) {
      const name = awaitingRunItem.get(callId);
      if (name === undefined) continue;
      a.emitExt("openai", "dropped-call", { toolCallId: callId, name, forTurnId: sourceTurnId, reason: "no-run-item-at-handoff" });
      awaitingRunItem.delete(callId);
      droppedCalls.set(callId, sourceTurnId);
      pending.delete(callId);
      turnIdByToolCallId.delete(callId);
    }
    if (pending.size > 0) return;
    const stashed = stashedCloseByTurn.get(sourceTurnId);
    if (stashed === undefined) return;
    stashedCloseByTurn.delete(sourceTurnId);
    emitRoundClose(sourceTurnId, stashed.msgId, stashed.openTextStreamIds, stashed.fields);
  }

  function drainPendingTool(callId: string, doneTurnId: string | undefined): void {
    if (doneTurnId === undefined) return;
    turnIdByToolCallId.delete(callId);
    const pending = pendingToolsByTurn.get(doneTurnId);
    if (pending === undefined) return;
    pending.delete(callId);
    if (pending.size === 0) {
      const stashed = stashedCloseByTurn.get(doneTurnId);
      if (stashed !== undefined) {
        // The pending set just drained — emit the deferred message.end +
        // turn.done immediately after this tool.done, same push() batch
        // (INV-MSG: the message must still be open when tool.done lands, so
        // message.end waits for this too).
        stashedCloseByTurn.delete(doneTurnId);
        emitRoundClose(doneTurnId, stashed.msgId, stashed.openTextStreamIds, stashed.fields);
      }
    }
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
   * Computer-Use result (playbook 2026-07-03 SDK-bump adaptation, Finding #1;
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
  function driveBuiltinToolOutput(
    rawItem:
      | OpenAIShellCallResultItem
      | OpenAIApplyPatchCallResultItem
      | OpenAIComputerCallResultItem
      | OpenAIProgramCallResultItem,
  ): void {
    const toolCallId = rawItem.callId;
    let content: AgBlock[];
    let outcome: ToolOutcome;
    let structuredContent: JsonValue | undefined;
    let providerMetadata: AgProviderMeta | undefined;
    if (rawItem.type === "shell_call_output") {
      content = [];
      // 0.14.0: the NEW item-level `status` joins the per-command outcome
      // scan — `incomplete` (e.g. a truncated command list) must not fold as
      // success even when every command that DID run exited clean.
      outcome =
        shellOutputHasError(rawItem.output) || rawItem.status === "incomplete" ? "error" : "ok";
      const output = shellOutput(JsonValue.parse(rawItem.output), (entry) => withoutNew("shellEntry", entry), outcome === "error");
      for (const entry of Array.isArray(output) ? output : []) {
        const text = isJsonObject(entry) ? [entry.stdout, entry.stderr].filter((s) => typeof s === "string" && s.length > 0).join("\n") : "";
        if (text.length > 0) content.push({ type: "text", text });
      }
      // The full per-command record (stdout/stderr/exit code) is lossy to
      // collapse into text-only content — carry it verbatim as structuredContent
      // too (mirrors the function_call path's ggui-cache-marker precedent).
      structuredContent = output;
      // The outcome mapping alone cannot recover `status` ('in_progress' vs
      // 'completed' vs absent all map ok) — carry it verbatim, with caller.
      providerMetadata = openaiProviderMeta({
        caller: callerOf(rawItem.caller),
        status: rawItem.status,
      });
    } else if (rawItem.type === "computer_call_result") {
      // spec §8 item 20's extended discriminant: the screenshot is base64 image
      // data, not text — land it as an AgBlock `file` block (AgSource's
      // `base64` arm) rather than dropping it via the text-only path. The SDK
      // sends a `data:` URL, and that arm holds the base64 text alone.
      const data: unknown = rawItem.output?.data;
      // The app's reason for a refusal. The SDK repeats it in a message, which is passed on: known as a failure's
      // text, it loses known forms of keys there.
      const said: unknown = rawItem.output?.providerData?.message;
      if (typeof said === "string") failureText(said);
      content = typeof data === "string" ? [{ type: "file", source: screenshotSource(data), filename: "screenshot.png" }] : [];
      // No status/error discriminant exists on this wire arm (unlike shell/apply-patch).
      outcome = "ok";
    } else if (rawItem.type === "program_output") {
      // 0.14.0 programmatic tool calling: bare-string output (mirrors the
      // apply_patch arm); the CLOSED status enum's `incomplete` -> error
      // (same rule as function_call_result — never success).
      outcome = rawItem.status === "incomplete" ? "error" : "ok";
      content = rawItem.output !== undefined && rawItem.output.length > 0 ? [{ type: "text", text: outcome === "error" ? failureText(rawItem.output) : rawItem.output }] : [];
    } else {
      content = rawItem.output !== undefined && rawItem.output.length > 0 ? [{ type: "text", text: patchText(rawItem.status, rawItem.output) }] : [];
      outcome = rawItem.status === "failed" ? "error" : "ok";
      providerMetadata = openaiProviderMeta({ caller: callerOf(rawItem.caller) });
    }
    const doneTurnId = resolvePendingTurnId(toolCallId);
    a.toolDone({
      toolCallId,
      content,
      outcome,
      isError: outcome === "error",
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
    if (rawItem.type === "shell_call") return "builtin:shell";
    if (rawItem.type === "apply_patch_call") return "builtin:apply_patch";
    if (rawItem.type === "computer_call") return "builtin:computer";
    if (rawItem.type === "program") return "builtin:program";
    return rawItem.name;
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
      if (parsed.capped) a.emitExt("openai", "unparsed", { itemId: itemId ?? null, arguments: raw });
      return parsed.value;
    } catch {
      a.emitExt("openai", "unparsed", { itemId: itemId ?? null, arguments: raw });
      return {};
    }
  }

  /**
   * Map a `tool_called` run-item whose `rawItem` is one of OpenAI's native
   * built-in tool call shapes (Shell / Apply-Patch / Computer-Use / Hosted-tool
   * — playbook 2026-07-03 SDK-bump adaptation, Finding #1; `computer_call`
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
   * `ensureResponseOpen()` mirrors the raw function_call path's treatment
   * (both are tool-START signals expected EARLY in a round, unlike the
   * LATE-arriving `tool_output`/`message_output_created` run-items this file
   * already documents) — residual ordering risk if a future capture shows
   * otherwise is flagged in the adaptation report, not silently assumed away.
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
   * OA-13: did OpenAI (the provider) already execute this built-in call? →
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

  /** Carries the parts of a function result that no block fits, each on its own
   *  `ext.openai.unparsed` naming the call, right after that call's tool.done. */
  function carryUnmappedParts(toolCallId: string, parts: JsonValue[]): void {
    for (const part of parts) {
      a.emitExt("openai", "unparsed", { name: "tool_output", toolCallId, part: carried(carriedToolConfig(part), limit) });
    }
  }

  /**
   * A hosted call's input. The SDK's converter keeps a hosted item's own fields in
   * `providerData`:
   *  - its `arguments` (at the top level when there, else in `providerData`: an MCP call);
   *  - else a web search's `action`, without its `sources`: they are the call's result;
   *  - else a file search's `queries`;
   *  - else a code interpreter's `code` and `container_id`.
   */
  function hostedInput(rawItem: OpenAIHostedToolCallItem): JsonValue {
    const own = isJsonObject(rawItem.providerData) ? rawItem.providerData : {};
    const args: unknown = rawItem.arguments ?? own.arguments;
    if (typeof args === "string") return parseJsonArguments(rawItem.id, args);
    const pick = (from: { [k: string]: JsonValue }, keep: (k: string) => boolean): JsonValue =>
      JsonValue.parse(Object.fromEntries(Object.entries(from).filter(([k, v]) => keep(k) && v !== undefined)));
    if (isJsonObject(own.action)) return withoutNew("action", carriedToolConfig(withCleanLink(pick(own.action, (k) => k !== "sources"))));
    if (rawItem.name === "file_search_call") return pick(own, (k) => k === "queries");
    if (rawItem.name === "code_interpreter_call") return pick(own, (k) => k === "code" || k === "container_id");
    return {};
  }

  /**
   * Whether a hosted call failed: its status says `failed` or `incomplete`, or it has an
   * `error`. The converter gives an MCP call the status "completed" always, so for that
   * one the status in `providerData` counts. The error text is the provider's message.
   */
  function hostedOutcome(rawItem: OpenAIHostedToolCallItem): { outcome: ToolOutcome; isError?: true; errorText?: string } {
    const own = isJsonObject(rawItem.providerData) ? rawItem.providerData : {};
    const status: unknown = rawItem.name === "mcp_call" ? (own.status ?? rawItem.status) : rawItem.status;
    const error: unknown = own.error;
    if (status !== "failed" && status !== "incomplete" && (error === undefined || error === null)) return { outcome: "ok" };
    const text = hostedErrorText(error);
    return { outcome: "error", isError: true, ...(text !== undefined ? { errorText: text } : {}) };
  }

  // ── The turn of a closed reply's hosted calls ──
  // Their run-items arrive after the reply has closed, each with its result, and share a
  // turn of their own. It is over when the last call the terminal output listed has landed.
  let hostedToCome = 0;
  let hostedTurn: string | undefined;
  let approvalWaits = false; // one of them asks for an approval
  let hostedAsks: AgPausedAsk[] = []; // the requests that the open one waits for
  let idlessAsks = 0;

  function closeHostedTurn(): void {
    if (hostedTurn === undefined || msgId === undefined) return;
    // A shell or other client-run call can be in the same turn: then it waits for that result.
    finishOrDeferRound(hostedTurn, msgId, [], { outcome: { type: "success" }, finishReason: "unknown" });
    hostedTurn = undefined;
    resetResponseState();
  }

  function driveBuiltinToolCalled(
    rawItem:
      | OpenAIShellCallItem
      | OpenAIApplyPatchCallItem
      | OpenAIComputerCallItem
      | OpenAIHostedToolCallItem
      | OpenAIProgramCallItem,
  ): void {
    const late = turnId === undefined;
    ensureResponseOpen();
    // The answer to an MCP approval opens a resumed run. The next reply joins its turn.
    const answer = rawItem.type === "hosted_tool_call" && rawItem.name === "mcp_approval_response";
    if (late && rawItem.type === "hosted_tool_call" && !answer) hostedTurn = turnId;
    if (msgId === undefined) return; // unreachable post-ensure; satisfies narrowing
    const answered = answer ? rawItem.providerData?.approval_request_id : undefined;
    const toolCallId =
      rawItem.type === "hosted_tool_call" ? (rawItem.id ?? (typeof answered === "string" ? `${answered}:response` : rawItem.name)) : rawItem.callId;
    // An MCP call or approval request is named by its MCP tool, with its server. The item's
    // own name, which the card had before, stays in providerMetadata.type.
    const mcp = rawItem.type === "hosted_tool_call" && (rawItem.name === "mcp_approval_request" || rawItem.name === "mcp_call") ? rawItem : undefined;
    const mcpTool: unknown = mcp?.providerData?.name;
    const server: unknown = mcp?.providerData?.server_label;
    // A call that needed an approval names its request.
    const gate: unknown = mcp?.name === "mcp_call" ? mcp.providerData?.approval_request_id : undefined;
    const name = typeof mcpTool === "string" && mcpTool.length > 0 ? mcpTool : builtinToolName(rawItem);
    // Caller provenance (0.14.0): typed only on the shapes the wire declares
    // it for — computer_call and program carry none (protocol.d.ts).
    const caller =
      rawItem.type === "shell_call" || rawItem.type === "apply_patch_call" || rawItem.type === "hosted_tool_call"
        ? rawItem.caller
        : undefined;
    // What OpenAI warns of before a computer action: the person who is asked should read it.
    noteWarning(toolCallId, rawItem);
    const warned = rawItem.type === "computer_call" ? warnings.get(toolCallId) : undefined;
    const checks = Array.isArray(warned) ? warned.filter(isJsonObject) : [];
    const pendingSafetyChecks = checks.length > 0 ? withoutNew("safetyChecks", cleanTexts(carriedToolConfig(checks))) : undefined;
    const startMeta = openaiProviderMeta({
      pendingSafetyChecks,
      caller: callerOf(caller),
      type: mcp?.name,
      approval_request_id: typeof gate === "string" && gate.length > 0 ? gate : undefined,
    });
    a.toolStart({
      toolCallId,
      name,
      ...(typeof server === "string" && server.length > 0 ? { serverName: server } : {}),
      ...(rawItem.id !== undefined ? { itemId: rawItem.id } : {}),
      ...(startMeta !== undefined ? { providerMetadata: startMeta } : {}),
      // OA-13: see builtinProviderExecuted().
      ...(builtinProviderExecuted(rawItem) ? { providerExecuted: true } : {}),
      messageId: msgId,
    });
    const input: JsonValue =
      rawItem.type === "shell_call"
        ? withoutNew("action", carriedToolConfig(rawItem.action))
        : rawItem.type === "apply_patch_call"
          ? withoutNew("action", carriedToolConfig(rawItem.operation))
          : rawItem.type === "computer_call"
            ? withoutNew(Array.isArray(rawItem.actions) ? "actions" : "action", carriedToolConfig(rawItem.actions ?? rawItem.action ?? {}))
            : rawItem.type === "program"
              ? // The call's whole wire payload, verbatim (the shell/apply-patch
                // precedent): `code` is the model-authored program source.
                {
                  ...(rawItem.code !== undefined ? { code: rawItem.code } : {}),
                  ...(rawItem.fingerprint !== undefined ? { fingerprint: rawItem.fingerprint } : {}),
                }
              : hostedInput(rawItem);
    a.toolArgsDelta(toolCallId, JSON.stringify(input));
    a.toolArgsAssembled(toolCallId, input);
    shown.set(toolCallId, givenTo(rawItem));
    if (rawItem.type === "hosted_tool_call") {
      const end = hostedOutcome(rawItem);
      const { output } = rawItem;
      // What a failed call gave back loses known forms of keys; the data of an image stays.
      const isImage = rawItem.name === "image_generation_call" && isBase64(String(output));
      const text = typeof output === "string" && end.outcome === "error" && !isImage ? failureText(output) : output;
      const content: AgBlock[] = typeof text === "string" && text.length > 0 ? [{ type: "text", text }] : [];
      a.toolDone({ toolCallId, content, ...end });
      // A request for an approval is not over: its turn must not read as finished.
      if (rawItem.name === "mcp_approval_request") approvalWaits = true;
      else if (--hostedToCome <= 0) closeHostedTurn();
      return;
    }
    registerPendingTool(toolCallId);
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

  /** The search that a result belongs to, if anything says it. */
  function searchOf(rawItem: OpenAIToolSearchOutputItem): string | undefined {
    if (hasSearchCallId(rawItem)) return resolveToolSearchCallId(rawItem);
    const { id } = rawItem;
    if (id !== undefined && unclearResults.has(id)) return undefined;
    return (id !== undefined ? searchByResult.get(id) : undefined) ?? resolveToolSearchCallId(rawItem);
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
    const late = turnId === undefined;
    ensureResponseOpen();
    if (late) hostedTurn = turnId;
    if (msgId === undefined) return; // unreachable post-ensure; satisfies narrowing
    const toolCallId = resolveToolSearchCallId(rawItem);
    if (toolCallId === undefined) {
      // Genuinely unresolvable correlation id — never fabricate one (Tenet 6).
      a.emitExt("openai", "unparsed", { name: "tool_search_called", item: carried(carriedToolConfig(rawItem), limit) });
      return;
    }
    a.toolStart({
      toolCallId,
      name: "builtin:tool_search",
      ...(rawItem.id !== undefined ? { itemId: rawItem.id } : {}),
      // OA-13: the item says where it ran — only `execution:"server"` is the
      // provider's (SPEC:496); "client" (the SDK's own loader / a custom
      // execute()) and absent leave the key off.
      ...(rawItem.execution === "server" ? { providerExecuted: true } : {}),
      messageId: msgId,
    });
    const input: JsonValue = JsonValue.parse(rawItem.arguments ?? {});
    a.toolArgsDelta(toolCallId, JSON.stringify(input));
    a.toolArgsAssembled(toolCallId, input);
    // No turn waits for a result that couldn't be told to be this search's.
    if (hasSearchCallId(rawItem) || !ranAtOpenai(rawItem) || pairedSearches.has(toolCallId)) registerPendingTool(toolCallId);
    if (--hostedToCome <= 0) closeHostedTurn();
  }

  /**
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
    landSearchResult(rawItem);
    if (ranAtOpenai(rawItem) && --hostedToCome <= 0) closeHostedTurn();
  }

  function landSearchResult(rawItem: OpenAIToolSearchOutputItem): void {
    const toolCallId = searchOf(rawItem);
    if (toolCallId === undefined) {
      a.emitExt("openai", "unparsed", { name: "tool_search_output_created", item: carried(carriedToolConfig(rawItem), limit) });
      return;
    }
    const content: AgBlock[] = [{ type: "data", name: "tool_search_results", data: withoutNew("tools", carriedToolConfig(rawItem.tools)) }];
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
      toolSearchMcpToolNames: mcpNames,
    });
    a.toolDone({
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
   *  - A response turn is OPEN → close THAT turn (end streams, close message,
   *    closeTurnError) so the error lands on the well-formed open turn.
   *  - NO turn open (max_turns fired after the last response already completed) →
   *    open a FRESH terminal turn via `ensureResponseOpen()` (which emits a
   *    `turn.start` + `message.start` — `closeTurnError` alone does NOT synthesize
   *    `turn.start`, so a bare close would leave a malformed start-less turn),
   *    close its message, then closeTurnError. Either way the error is emitted on
   *    a turn that has a `turn.start`.
   */
  function driveHostError(event: OpenAIHostError): void {
    const guardrail = trippedGuardrail(event);
    // O1 (§8.0 item 14 as amended): a host-fed error arriving while a round's
    // close is deferred releases that close per INV-FLUSH (2) BEFORE the
    // normalizer closes the error (PS-21).
    releaseAllDeferredCloses();
    // Before a turn is opened for the error, so it follows the blocked reply.
    if (guardrail !== undefined && lastReplyTurnId !== undefined) recordTrippedGuardrail(guardrail, lastReplyTurnId);
    openResponse(); // not a reply: `lastReplyTurnId` stays
    if (turnId === undefined) return; // unreachable post-ensure; satisfies narrowing
    if (guardrail !== undefined) recordTrippedGuardrail(guardrail, turnId);
    endOpenStreamsAndCloseMessage();
    const usage = hostErrorUsage(event.usage);
    a.closeTurnError(turnId, {
      message: failureText(event.message),
      ...codeOf(event.code),
      ...(usage !== undefined ? { usage } : {}),
    });
    resetResponseState();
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
    a.emitExt("openai", "unparsed", { name: "__host_error__", member: "guardrail" });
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
    a.emitExt("openai", "unparsed", { name: "__host_error__", usage: carried });
    return undefined;
  }

  /** Drive the engine from one (already-narrowed) OpenAIStreamEvent. */
  function drive(event: OpenAIStreamEvent): void {
    if (event.type === "__host_error__") {
      driveHostError(event);
      return;
    }
    if (event.type === "__host_cancelled__") return; // `push` handles it
    if (event.type === "run_item_stream_event") {
      // Widened reference for the switch's `default` arm — see OpenAIRunItemEvent's
      // docstring (Task 3, audit M48).
      const runItemEvent: OpenAIRunItemEvent = event;
      // HO-P: ANY run-item whose rawItem carries an awaited call's callId names
      // that call, whatever its name (a mapped arm or the unparsed default).
      // Only an awaited function call's id clears anything.
      const namedCallId = runItemCallId(runItemEvent.item);
      if (namedCallId !== undefined) awaitingRunItem.delete(namedCallId);
      switch (event.name) {
        case "tool_output": {
          const rawItem = event.item.rawItem;
          // Finding #1 (critical) + the fixture-drift ratchet's
          // computer_call_result finding + the 0.14.0 program_output carry:
          // Shell/Apply-Patch/Computer-Use/Program results do NOT share
          // `OpenAIFunctionCallResultItem.output`'s shape — see
          // `driveBuiltinToolOutput`'s doc for why the generic path below is
          // wrong for them (the orphan-hazard this adaptation fixes).
          if (
            rawItem.type === "shell_call_output" ||
            rawItem.type === "apply_patch_call_output" ||
            rawItem.type === "computer_call_result" ||
            rawItem.type === "program_output"
          ) {
            driveBuiltinToolOutput(rawItem);
            return;
          }
          const releasedFrom = droppedCalls.get(rawItem.callId);
          if (releasedFrom !== undefined) {
            // HO-P: a result for a call released at a handoff never becomes a
            // tool.done (its round is closed); it rides the same ext carry,
            // after the round's terminal (an ext event, not a block event).
            a.emitExt("openai", "dropped-call", {
              toolCallId: rawItem.callId,
              forTurnId: releasedFrom,
              reason: "result-after-release",
              result: withoutNew("functionResult", lateResult(carriedToolConfig(rawItem), event.item.executionStatus !== undefined)),
            });
            return;
          }
          // Authoritative tool-result source (canonical model, A1). Drives toolDone
          // with content + structuredContent (the ggui cache marker — see
          // `extractStructuredContent`'s doc for the two peer-supported homes and
          // the playbook 2026-07-03 wire-truth findings behind them).
          const outcome: ToolOutcome = rawItem.status === "incomplete" ? "error" : "ok";
          // The SDK marks a call that ran. The text of any other one is the reason why it did not: the app's for a refusal, or an
          // input guardrail's.
          const hasRun = event.item.executionStatus !== undefined;
          // The data of such a result goes out like its text.
          const clean = rawItem.status === "incomplete" || !hasRun;
          const { content, unmapped, omitted } = toolOutputToAgBlocks(rawItem.output, carryMedia, clean);
          const data = extractStructuredContent(event.item.output, event.item.customData);
          const structuredContent = clean && data !== undefined ? cleanData(data) : data;
          // workspace#21: `customData._meta` → block `_meta`; with `_meta.ui` the
          // payload is MCP-Apps view data → ALSO `uiData` (SPEC.md:332), leaving
          // `structuredContent` as it was (the :340 mapping; ggui's cache marker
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
          // HO-2 (the handoff-drop review, PS-4): a result for a transfer call
          // whose bracket is still open means that handoff never ran —
          // agents-core <=0.8.0's "Multiple handoffs detected, ignoring this
          // one." (0.8.0 toolExecution.mjs:750-755), the one streamed producer.
          // (agents-core 0.18.0 also builds an `aborted` result per handoff call
          // when the run's signal aborts, turnResolution.mjs:1039-1044, but the
          // aborted stream is cancelled first and drops every later item,
          // result.mjs #cancelStream / _addItem, so on a stream that shape is
          // defensive only.) The sub-run was
          // stopped, so its nested turn closes here with turn.abort (§8.0 item
          // 29), carrying no reason (no existing value names it), then
          // subagent.done; the result itself lands as the call's tool.done.
          // "Stopped" is read from the item TYPE — a tool result arrived where
          // this transfer's handoff output was due — never from the result's
          // text: no string is matched.
          const unrun = takeOpenHandoff(rawItem.callId);
          if (unrun !== undefined) {
            a.emit({ type: "turn.abort", turnId: unrun.turnId });
            a.subagentDone(unrun.turnId, unrun.parentTurnId);
          }
          // Caller provenance (0.14.0) — the result item's own optional field,
          // distinct from the call-side carry on tool.start — and the 0.15.0
          // wrapper-level `executionStatus` marker (see the projection's doc):
          // both verbatim, both dropped when absent.
          const doneBlockMeta = withOmittedParts(resultMeta, omitted);
          const doneMeta = openaiProviderMeta({
            caller: callerOf(rawItem.caller),
            executionStatus: event.item.executionStatus,
          });
          a.toolDone({
            toolCallId: rawItem.callId,
            content,
            outcome,
            isError: rawItem.status === "incomplete",
            ...(structuredContent !== undefined ? { structuredContent } : {}),
            ...(uiData !== undefined ? { uiData } : {}),
            ...(doneBlockMeta !== undefined ? { _meta: doneBlockMeta } : {}),
            ...(doneMeta !== undefined ? { providerMetadata: doneMeta } : {}),
            ...(doneTurnId !== undefined ? { turnId: doneTurnId } : (unmatchedResultOwner(rawItem.callId) ?? {})),
          });
          carryUnmappedParts(rawItem.callId, unmapped);
          drainPendingTool(rawItem.callId, doneTurnId);
          return;
        }
        case "message_output_created":
          // CITATIONS SUPPLEMENT only — the text already streamed from the raw delta
          // (canonical model, A1). Records refusal + emits citation blocks; no text.
          driveMessageOutputCreated(event.item.rawItem);
          return;
        case "tool_called": {
          const rawItem = event.item.rawItem;
          if (rawItem.type === "function_call") {
            // IGNORED — superseded by model:response.output_item.added, which is
            // the authoritative tool-start source (canonical model, A1
            // §"Spike Findings"). Caller provenance (0.14.0) rides that same
            // authoritative raw item (verbatim openai-node ≥6.46 wire), so
            // ignoring the wrapper copy here loses nothing.
            return;
          }
          // Finding #1 (critical): Shell / Apply-Patch / Hosted-tool /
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
          // FALLBACK source since OA-11 (the raw terminal output fills first; an
          // already-filled rs_ is a no-op) — see driveReasoningItemCreated's docstring.
          driveReasoningItemCreated(event.item.rawItem);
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
          // the call's `tool_output` when the handoff never ran — HO-2).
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
          // `turn_resume_<callId>` its transfer result would otherwise open at
          // handoff_occurred, so the bracket's parent is a real turn carrying the
          // host thread (SPEC §1.2: a nested turn's parentTurnId points at the
          // enclosing turn; Partition root: nested turns included). The label is
          // an unreachable fallback: with no turn open the helper always opens one.
          const callId = event.item.rawItem.callId;
          const parentTurnId =
            lastTopLevelTurnId ?? openTurnForLeadingResult(callId)?.turnId ?? `turn_${invokeStem}_handoff_parent`;
          openHandoffs.push({ turnId: handoffTurnId, parentTurnId, callId });
          a.subagentStart(handoffTurnId, parentTurnId);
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
          // turn.done, not as O1's flush-time turn.abort. A resumed invoke can
          // deliver this for a call started in the interrupted invoke
          // (agents-core 0.18.0 `resolveInterruptedTurn` runs the response's
          // pending handoffs): that leading result opens its resume turn FIRST,
          // so the `handoff` event below lands in the same turn as the result.
          const result = item.rawItem;
          const { content, unmapped, omitted } = toolOutputToAgBlocks(result.output, carryMedia, result.status === "incomplete");
          const doneBlockMeta = withOmittedParts(undefined, omitted);
          const doneTurnId = resolvePendingTurnId(result.callId);
          const leading = doneTurnId === undefined ? openTurnForLeadingResult(result.callId) : undefined;
          const owner = doneTurnId !== undefined ? { turnId: doneTurnId } : (leading ?? unmatchedResultOwner(result.callId) ?? {});
          // Defensive orphan (no open bracket — e.g. a resumed/truncated stream):
          // still emit the `handoff` event losslessly rather than dropping the
          // now-known identity (Tenet 6) — it just doesn't close anything. It
          // precedes the tool.done, which may close the source round.
          // HO-2: the handoff is owned by the SOURCE turn, explicitly. With two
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
          a.toolDone({
            toolCallId: result.callId,
            content,
            outcome: result.status === "incomplete" ? "error" : "ok",
            isError: result.status === "incomplete",
            ...(doneBlockMeta !== undefined ? { _meta: doneBlockMeta } : {}),
            ...owner,
          });
          carryUnmappedParts(result.callId, unmapped);
          drainPendingTool(result.callId, doneTurnId);
          releaseDroppedCalls(doneTurnId);
          return;
        }
        case "compaction_item_created": {
          // Its raw events have sent it already. A stream without them brings it only here:
          // it belongs to the open reply, and after that has closed it is only named.
          const item: unknown = event.item.rawItem;
          if (turnId !== undefined) emitCompaction(item);
          else if (isJsonObject(item) && !sentCompactions.has(compactionKey(item))) a.emitExt("openai", "unparsed", { name: "late-compaction", item: withoutNew("compaction", carriedToolConfig(item)) });
          return;
        }
        case "tool_approval_requested": {
          // Task 3 (audit M48): a human-in-the-loop approval gate on a pending
          // tool call. `askId` mirrors the `approval_${callId}` convention already
          // established by the google-adk facet's `requestedToolConfirmations` arm
          // (index.ts:653) for the same `kind:"approval"` semantics. The M26
          // paused-fold discipline (surfacing this on the turn's `outcome.paused`)
          // is ADK-scoped for this batch — `hitl.ask` is LIVE-ONLY on the fold
          // (reduce.ts R9: no accumulator mutation), so emitting the ask alone is
          // complete; the host/turn-close owns any pause semantics.
          const item = event.item.rawItem;
          // A hosted MCP approval request has no callId; its id is the one its tool.start uses.
          // A saved and restored run has it only in the item's providerData.
          const nativeId: unknown = item.providerData?.id;
          const gatedId = item.callId ?? item.id ?? (typeof nativeId === "string" && nativeId.length > 0 ? nativeId : undefined);
          if (gatedId !== undefined) {
            noteWarning(gatedId, item);
            // What a yes lets run has to stand on the card. Where the SDK's request has something else, the question says so.
            if (shown.has(gatedId) && !sameArguments(givenTo(item), shown.get(gatedId))) askedOtherwise.add(gatedId);
          }
          // Who is asked reads OpenAI's warning in the question itself, whichever of the call's items has it.
          const said = withWarning(undefined, gatedId !== undefined ? warningFor(gatedId) : warningText(warningsOn(item)));
          const ask: AgPausedAsk = { askId: `approval_${gatedId ?? `${invokeStem}_${++idlessAsks}`}`, kind: "approval", ...(gatedId !== undefined ? { toolCallId: gatedId } : {}), ...said };
          a.emit({ type: "hitl.ask", ...ask });
          if (gatedId !== undefined) askedApprovals.set(gatedId, ask.askId);
          if (item.callId === undefined && hostedTurn !== undefined) hostedAsks.push(ask);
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
          a.emitExt("openai", "unparsed", {
            name: runItemEvent.name,
            item: carried(carriedToolConfig(runItemEvent.item), limit),
          });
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
      default:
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
  const translatedNativeIds = new Set<string>(); // the provider's ids of translated replies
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
  const usedCallIds = new Set<string>();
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
    runItemIds = { message: [], reasoning: [] };
    driveRawResponsesEvent({ type: "response.created", response: { id: translated.id, ...(nativeModel !== undefined ? { model: nativeModel } : {}) } });
    return translated;
  }

  function translateText(itemId: string, delta: string): void {
    if (delta.length > 0) driveRawResponsesEvent({ type: "response.output_text.delta", item_id: itemId, delta });
  }

  /** Map a `response_done`: what did not stream, then the close. */
  function settleTranslated(done: { readonly [k: string]: JsonValue }): void {
    const reply = openTranslated();
    const output: JsonValue[] = [];
    let streamed = reply.text; // streamed text not yet found in a message
    let other = 0;
    for (const item of Array.isArray(done.output) ? done.output : []) {
      if (!isJsonObject(item)) continue;
      if (item.type === "reasoning") {
        const id = `${reply.id}_rs${++other}`;
        runItemIds.reasoning.push(id);
        translateReasoning(id, item);
      } else if (item.type === "message") {
        const id = `${reply.id}_m${runItemIds.message.length + 1}`;
        runItemIds.message.push(id);
        const parts = Array.isArray(item.content) ? item.content : [];
        for (const part of parts) {
          if (isJsonObject(part) && part.type === "output_text" && typeof part.text === "string") streamed = translateRestOfText(id, part.text, streamed);
          else if (!isJsonObject(part) || part.type !== "refusal") a.emitExt("openai", "unparsed", { name: "response_done", part: carried(carriedToolConfig(part), limit) });
        }
        // A part of another kind has been carried just above.
        output.push({ type: "message", id, content: parts.filter((part) => isJsonObject(part) && (part.type === "output_text" || part.type === "refusal")) });
      } else if (item.type === "function_call" && typeof item.callId === "string" && typeof item.name === "string") {
        const id = `${reply.id}_fc${++other}`;
        const args = typeof item.arguments === "string" ? item.arguments : "";
        // A provider can send no call id (the SDK then has "") or repeat one. Two
        // calls with one id break the fold, so the second gets an id of its own.
        const callId = item.callId.length === 0 || usedCallIds.has(item.callId) ? unusedCallId(id) : item.callId;
        translatedCalls.push({ native: item.callId, id: callId, name: item.name, args, reply: translatedReplies, seen: new Set() });
        driveRawResponsesEvent({ type: "response.output_item.added", item: { id, type: "function_call", call_id: callId, name: item.name } });
        driveRawResponsesEvent({ type: "response.function_call_arguments.done", item_id: id, arguments: args });
      } else if (item.type === "compaction") {
        output.push(item);
      } else if (item.type === "hosted_tool_call" && typeof item.name === "string") {
        // Mapped from its run-item. Listed, so that the reply's calls share one turn.
        const listed = { type: item.name, id: item.id ?? null };
        hostedByName.add(listed); // any name: its run-item maps it
        output.push(listed);
      } else if (item.type !== "reasoning") {
        output.push({ type: typeof item.type === "string" ? item.type : null, id: item.id ?? null });
      }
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
    resetRound();
  }

  /** Emit what of `text` has not streamed; returns the streamed text still to place. */
  function translateRestOfText(itemId: string, text: string, streamed: string): string {
    if (streamed.startsWith(text)) return streamed.slice(text.length);
    if (text.startsWith(streamed)) translateText(itemId, text.slice(streamed.length));
    // The final text is not the one that streamed: keep what clients have, and say so.
    else a.emitExt("openai", "unparsed", { name: "response_done", text });
    return "";
  }

  function translateReasoning(id: string, item: { readonly [k: string]: JsonValue }): void {
    const { summary, full } = splitReasoning(item.content, item.rawContent);
    openReasoningBlock(id);
    const encrypted = isJsonObject(item.providerData) ? item.providerData.encrypted_content : undefined;
    const nativeId = typeof item.id === "string" && item.id.length > 0 && item.id !== "FAKE_ID" ? item.id : undefined;
    fillReasoningBlock(id, summary, typeof encrypted === "string" && encrypted.length > 0 ? encrypted : undefined, full, nativeId);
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
      usedCallIds.add(callId);
      return resumed ? { ...native, item: { ...item, rawItem: { ...rawItem, callId } } } : { ...native };
    }
    call.seen.add(kind);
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
        // not mapped again from its late Responses events. They are only named: one can
        // hold the full reasoning, which this version does not send.
        if (translated !== undefined || ofTranslated || lateResponses || (terminal && !roundIsResponses && doneBefore !== undefined)) {
          lateResponses = !terminal;
          a.emitExt("openai", "unparsed", { name: "late-response-event", event: type });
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
        a.emitExt("openai", "unparsed", { name: "ai-sdk-error" });
        return undefined;
      }
      // A chat chunk has no `type`; one with no choice (usage, a content-filter
      // preface) shows no reply yet. Nor do the AI SDK parts named here.
      const shows =
        type === undefined
          ? Array.isArray(data.event.choices) && data.event.choices.length > 0
          : aiSdkRound && !["stream-start", "response-metadata", "raw", "finish", "error"].includes(String(type));
      if (shows) openTranslated();
      return native;
    }
    if (native.type === "__host_error__") {
      translated = undefined; // the error closes the open turn
      resetRound();
    }
    if (native.type === "run_item_stream_event") return withMintedId(native);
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
        else a.emitExt("openai", "unparsed", { name: "late-response-event", event: "response_done" }); // the same event twice
        lastDone = key;
      }
    }
    return native;
  }

  // ── A run the host stopped ──
  let stopped = false;
  let ended = false; // a turn closed for the stop, so the run's ending is decided

  /** Everything a flush closes, and nothing it would not. */
  function closeAll(): AgEvent[] {
    // O1 (INV-FLUSH as amended; fold/flush option 1): release the deferred
    // closes FIRST — they are older rounds, so their message.end precedes the
    // live response's (insertion order) — as paused / verbatim /
    // message.end+usage then turn.abort (`releaseDeferredClose`); a flush
    // never emits a success turn.done.
    releaseAllDeferredCloses();
    // Then close any dangling open response (a stream that ended before
    // response.completed): its message ends here and the engine's flush
    // aborts its turn as stream-truncated.
    if (hostedAsks.length > 0 && turnId !== undefined && turnId === hostedTurn && msgId !== undefined) {
      // A hosted MCP request waits for its approval: paused, as a function's.
      a.closeMessage(msgId);
      a.closeTurnDone(turnId, { outcome: { type: "paused", asks: hostedAsks }, finishReason: "paused" });
      resetResponseState();
    }
    if (turnId !== undefined) closeResponse();
    // Flush the engine's dangling open messages / turns (I7).
    return a.flush();
  }

  return {
    push(pushed: JsonValue): AgEvent[] {
      limit = readLimit();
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
        // Named only: it can hold the full reasoning, which this version does not send.
        a.emitExt("openai", "unparsed", { name: "native-after-stop", ...(isJsonObject(pushed) && typeof pushed.type === "string" ? { event: pushed.type } : {}) });
        return a.drain();
      }
      if (hostEvent && pushed.type === "__host_cancelled__") {
        // The same closes as at the end of the stream, with the reason only the host
        // knows. So a turn that waits for an approval still closes as paused: the
        // saved run can be resumed with an answer.
        stopped = true;
        const closed = closeAll();
        ended = closed.some((ev) => ev.type === "turn.abort" || ev.type === "turn.done");
        return closed.map((ev) => (ev.type === "turn.abort" ? { ...ev, reason: "cancelled" } : ev));
      }
      const native = routeModelRound(pushed);
      if (native === undefined) return a.drain();
      // LV: a host may push the SDK's LIVE stream objects (undefined members,
      // Dates, class instances, cycles), not the JSON round-tripped shape the
      // corpus records, and the carried-member `JsonValue.parse` sites threw a
      // ZodError on them (a no-throw check, 2026-09-24: 6 of 9 live
      // shapes). The native arrives already normalized: `withAtomicPush` ran core's
      // `toJsonValueSafe` on it (JSON semantics per node: toJSON honoured,
      // undefined dropped, Date → ISO string), and it owns the no-throw
      // guarantee too. This inner push MUST NOT catch; a throw here is the
      // wrapper's signal to discard the batch and rebuild.
      if (!isJsonObject(native) || !isOpenAIStreamEvent(native)) {
        // Graceful guard (Tenet 6): route a genuinely unrecognisable payload through
        // the vendor channel, less what `carriedToolConfig` omits, rather than
        // throwing. Nest under `native` so a
        // payload carrying its own `type` key does NOT clobber the event type.
        // A COPY (`carriedToolConfig` parses), like every other carry path: plain input
        // arrives by reference, so carrying it as-is would alias the host's
        // object into an emitted event, and would forward an own `__proto__`
        // key (review checks, 2026-09-24).
        a.emitExt("openai", "unparsed", { native: carried(carriedToolConfig(native), limit) });
        return a.drain();
      }
      const checked = readable(native);
      // Said even when the rest is mapped, so nothing is left out without a sign.
      if (!checked.whole) a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "TypeError" });
      if (checked.native !== undefined && isOpenAIStreamEvent(checked.native)) drive(checked.native);
      return a.drain();
    },
    flush(): AgEvent[] {
      return closeAll();
    },
  };
}
