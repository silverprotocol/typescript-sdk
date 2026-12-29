/**
 * replay.test.ts — the KEYLESS replay CI gate.
 *
 * Four suites:
 *
 * 1. Claude seed corpus (text-tool-turn / complete-result / app-spec /
 *    convergence-echo):
 *    For each committed `claude.native.json`:
 *      a. `replayCassette(native)` → drive the REAL Claude facet normalizer.
 *      b. SNAPSHOT: assert produced `agjson` deep-equals `claude.agjson.json`.
 *      c. GATE: assert `report.drops === []` AND `report.newFields === []`.
 *
 * 2. OpenAI seed corpus (text-tool-turn / convergence-echo):
 *    For each committed `openai.native.json` (REAL @openai/agents capture):
 *      a. `replayCassette(native)` → drive the REAL OpenAI facet normalizer.
 *      b. SNAPSHOT: assert produced `agjson` deep-equals `openai.agjson.json`.
 *      c. GATE: assert `report.drops === []` AND `report.newFields === []`.
 *
 * 3. ADK seed corpus (convergence-echo / text-tool-turn):
 *    For each committed `adk.native.json` (hand-authored ADK `Event` fixture):
 *      a. `replayCassette(native)` → drive the REAL ADK facet normalizer.
 *      b. SNAPSHOT: assert produced `agjson` deep-equals `adk.agjson.json`.
 *      c. GATE: assert `report.drops === []` AND `report.newFields === []`
 *         (this gate previously did not exist; the ADK facet's
 *         census was 100% unmeasured. Every drop/newField below is triaged
 *         into `transforms.json` (a mapping) or
 *         `known-acceptable-drops.json` (a reasoned entry)).
 *
 * 4. I4 cross-framework convergence gate:
 *    For each scenario that has ALL THREE of `claude.native.json`,
 *    `openai.native.json` AND `adk.native.json`:
 *      a. Replay all three cassettes to produce their respective AgJSON streams.
 *      b. GATE: assert EACH framework's `report.drops === []` AND
 *         `report.newFields === []` — the census is no longer computed then
 *         discarded; a real per-framework drop on a convergence scenario now
 *         fails this leg directly, not just the seed-corpus suites above.
 *      c. `canonicalizeAgjson` each stream → CanonicalSchema.
 *      d. `assertConvergent` 3× pairwise (claude↔openai, claude↔adk, openai↔adk)
 *         → throws on structural divergence.
 *    Scenarios missing any framework cassette are SKIPPED gracefully.
 *
 * ★ This is a MACHINERY + SNAPSHOT self-consistency gate, NOT a real-lossiness
 *   gate ★ — the Claude seeds are hand-authored SDKMessage shapes; the OpenAI
 *   seed is a real @openai/agents stream capture. Both prove the pipeline runs
 *   and lock the shape; the real lossiness hunt is a LIVE capture.
 *   See `replay.ts`'s header for the full framing.
 */
import { describe, it, expect } from "vitest";
import { readFile, readdir, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JsonValue } from "@silverprotocol/core";
import { type AgClosedEventType, AgEvent, Reducer } from "@silverprotocol/core";
import { replayCassette } from "./replay.js";
import { canonicalizeAgjson, assertConvergent } from "./convergence.js";

const CORPUS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "corpus");

/**
 * Every Claude seed scenario under corpus/ that ships a committed native cassette.
 * `convergence-echo` joins this list: it was previously the ONLY
 * live convergence check with NO snapshot/census backstop of its own — the
 * vacuity-holed I4 assert was its sole gate. It now gets the same
 * agjson-snapshot + census-clean machinery gate every other seed gets.
 *
 * `echo-sonnet5` joins this list per the 2026-07-03 model-release playbook: the
 * FIRST live capture against the new `claude-sonnet-5` model (kind:"capture",
 * real sdkVersion — see corpus/echo-sonnet5/claude.provenance.json), landing the
 * new model's wire shape as a standing measurement rather than a one-off probe.
 */
const CLAUDE_SEEDS = [
  "text-tool-turn",
  "complete-result",
  "app-spec",
  "convergence-echo",
  "echo-sonnet5",
  // 2026-10-07: FIRST live capture on claude-sonnet-5-5 at
  // @anthropic-ai/claude-agent-sdk 0.3.292 (CLI 2.1.292): the same event shape
  // as echo-sonnet5; system/init permissionMode "default", as at 0.3.280
  // (kind:"capture", see corpus/echo-sonnet55/claude.provenance.json).
  "echo-sonnet55",
  // 2026-10-08: FIRST live capture on claude-haiku-5-5 at
  // @anthropic-ai/claude-agent-sdk 0.3.292 (CLI 2.1.292): the same event shape
  // as echo-sonnet55; its modelUsage holds only the one model
  // (kind:"capture", see corpus/echo-haiku55/claude.provenance.json).
  // Re-captured 2026-11-03 at 0.3.314 and 2026-11-09 at 0.3.319 (the same
  // event sequence each time).
  "echo-haiku55",
  // 2026-07-25 (workspace#2): the *_update / re-render carry-fidelity sequence
  // — render_card then update_card against ONE ui resourceUri (kind:"capture",
  // claude-sonnet-5 @0.3.217 — see corpus/app-update-sonnet5/claude.provenance.json).
  "app-update-sonnet5",
  // 2026-08-07 (workspace#7): stream_event partials (includePartialMessages:
  // true) — token-granular deltas interleaved with the complete frames they
  // dedupe against, incl. the live wire's binding-before-message_stop ordering
  // (kind:"capture", claude-sonnet-5 @0.3.221 — see
  // corpus/partials-sonnet5/claude.provenance.json).
  "partials-sonnet5",
  // 2026-09-02 (cohort 0.5.4, model-release playbook): the FIRST live captures
  // against `claude-fable-5-1` (GA 2026-09-01; Claude Code 2.1.257+ knows the
  // id, so these ride the @anthropic-ai/claude-agent-sdk 0.3.258 bump).
  // echo/partials/app-update mirror the sonnet5 trio so the two model families
  // stay diffable (kind:"capture", @0.3.258 — see corpus/*-fable51/
  // claude.provenance.json).
  //
  // 2026-09-23 (cohort 0.6.3) status of the trio: echo- and partials-fable51 are
  // refreshed at 0.3.280. partials-fable51 is now a PARTIALS-GRAMMAR seed only:
  // with thinking.display unset, CLI 2.1.280 runs in connector_text mode and the
  // API returns no thinking summary, so this scenario streams no thinking at all
  // (three 0.6.3 re-captures confirmed it; the 0.6.2 refresh had already lost it).
  // Streamed thinking moved to the dedicated thinking-fable51 seed below.
  // app-update-fable51 is DELIBERATELY HELD at its 0.3.272 capture: it is the
  // corpus's only live evidence for narration_block_indexes (the 0.6.2 carry),
  // and three 0.3.280 re-captures produced no narration. Refresh it only with a
  // run that narrates (the guard below fails otherwise).
  "echo-fable51",
  "partials-fable51",
  "app-update-fable51",
  // 2026-09-23 (cohort 0.6.3): the corpus's live STREAMED-THINKING seed. The
  // scenario's thinkingDisplay:"summarized" knob sets the Agent SDK's
  // thinking {type:"adaptive", display:"summarized"}, so thinking blocks and
  // their summary text reach the stream deterministically instead of by chance.
  // First capture: 1 thinking block, 13 thinking_delta (all with summary text),
  // 1 signature_delta, 14 system/thinking_tokens frames.
  "thinking-fable51",
  // 2026-11-28: FIRST live captures on claude-fable-5-2 at 0.3.332 (CLI 2.1.332):
  // the echo, partials (display unset), thinking (display 'summarized') and the
  // app-update pair (display unset), plus partials on claude-sonnet-5-5.
  // fable-5-2 streamed no thinking under display 'summarized' at 0.3.332, so
  // thinking-fable52 holds no thinking block and the thinking surface guards
  // stay on thinking-fable51. The partials seeds
  // carry the runtime-only result key begun_message_ids (a reviewed drop).
  "echo-fable52",
  "partials-fable52",
  "thinking-fable52",
  "app-update-fable52",
  "partials-sonnet55",
  // 2026-09-23 (cohort 0.6.3, model-release playbook): FIRST live captures on
  // claude-opus-5-5 (GA 2026-09-22; needs Claude Code 2.1.280 / sdk 0.3.280 -
  // older CLIs still send the id but canonicalise it to claude-opus-5, so they
  // price it, default its effort and report canonicalModel as Opus 5). A seeded probe, not the working
  // default: Opus pricing, and thinking cannot be switched off. With display
  // unset none of the three streamed thinking (see the partials-fable51 note).
  "echo-opus55",
  "partials-opus55",
  "app-update-opus55",
  // 2026-09-23 (cohort 0.6.3): claude-opus-5 (GA 2026-07-24) had no corpus seed.
  // Approved 2026-09-15. It is also a Claude Code 2.1.280 refusal-
  // fallback target (bio and frontier_llm refusals; cyber refusals go to
  // claude-opus-4-8), so Opus 5 frames can appear mid-session for consumers who
  // never chose it.
  "echo-opus5",
  // 2026-09-23: the corpus's first MULTI-RESULT invoke (the claude facet's
  // change B live receipt, per the spec: ≥2 results in ONE streaming-input invoke → ≥2
  // AgTurnRecords, each closed once). claude-sonnet-5 @0.3.280; the scenario's
  // `followUps` streams a second prompt into the same query() after the first
  // result. Live: 2 result frames with result_index 0 and 1 (the first live
  // NON-zero result_index; queued_turn_count 0), and the first live
  // user_message_uuid(s) (harness-minted prompt uuids). Folds to 2 turns with
  // distinct per-result turnIds, needsResync false.
  "multi-result-sonnet5",
  // 2026-10-25: the same two-prompt shape on claude-haiku-5-5 @0.3.310, the
  // evidence that 0.3.310's runtime-only model_usage_since_last_result is the
  // per-result delta of modelUsage (result 2's map = modelUsage2 - modelUsage1).
  // Re-captured 2026-11-03 at 0.3.314: the delta still holds on every counter,
  // the new per-TTL cacheCreationEphemeral5m/1hInputTokens split included.
  // Re-captured 2026-11-09 at 0.3.319: the delta still holds on every token
  // counter and on costUSD.
  "multi-result-haiku55",
  // 2026-09-25 (R&D candidate 7, client correlation): the first STREAMED invoke
  // with caller-minted prompt uuids. multi-result's `followUps` (streaming input,
  // a harness-minted uuid per prompt) plus includePartialMessages;
  // claude-sonnet-5 @0.3.280. Live: each prompt's first stream_event
  // (message_start) carries user_message_uuid(s), carried as message.metadata;
  // the first round's complete assistant frame repeats it, the post-tool round
  // does not, and the result repeats it. Folds to 2 turns, needsResync false.
  "partials-uuid-sonnet5",
  // 2026-09-23: the FIRST error seed and the first
  // cassette with is_error:true. The scenario flag expectError keeps the
  // natives the SDK yielded before it threw (the throw is in provenance note).
  // It was captured with a deliberately invalid key (sdk 0.3.280,
  // claude-sonnet-5): 10 system api_retry frames, a synthetic assistant
  // frame with error:authentication_failed, then a success result with
  // is_error:true, api_error_status 401. It folds to
  // turn.error{authentication_failed, retriable:false}, and result-meta
  // carries apiErrorStatus 401 + stopReason (c54eb7f). Enrolled
  // once the claude facet's six dispositions landed.
  "api-error-auth",
  // A run that `maxTurns` or `maxBudgetUsd` stops: the result is an error with its usage, and the SDK throws after it.
  "limit-turns-haiku55",
  "limit-budget-haiku55",
  // A shell command that runs in the background and fails after the answer's turn has closed.
  "background-command-fails-haiku55",
  // 2026-09-23 (R&D candidate 20, leg 1 of 3): the first DEFERRED tool call.
  // The scenario knob preToolUseDecision "defer" installs a PreToolUse hook
  // (a22d669), claude-sonnet-5 @0.3.280. The model calls
  // mcp__t__echo, the hook defers it, and the run ends with no throw: result
  // stop_reason and terminal_reason "tool_deferred", deferred_tool_use
  // {id, name, input}. It folds to turn.done{success, finishReason
  // "unknown", finishReasonRaw "tool_deferred"} with the tool block left open
  // (no tool.done). result-meta carries deferredToolUse. The resume legs
  // (resumeFrom this seed; allow / deny) are separate cassettes.
  "defer-tool-sonnet5",
  // 2026-09-23 (an exploratory capture, capture backlog "MCP resource_link"): the
  // first live resource_link tool result, from the new resource-link mock
  // (find_doc returns a text block + one fully populated resource_link).
  // claude-sonnet-5 @0.3.280. The CLI flattens the link into a text block
  // "[Resource link: <name>] <uri> (<description>)" in the tool_result
  // content and keeps the structured copy in tool_use_result.resourceLinks.
  // Since draft.5 the facet carries that list as a host record on the
  // tool.done's `_meta["anthropic/resourceLinks"]` (through 0.7.x it rode
  // providerMetadata.resourceLinks). All eight leaves are pinned by transforms:
  // the flattened text repeats uri/name/description, so value-match alone
  // could not prove the carry.
  "resource-link-sonnet5",
  // 2026-09-23 (an exploratory capture, the Claude leg of two spec candidates): Opus 5.5 @0.3.280 with
  // includePartialMessages + thinkingDisplay "summarized", two sequential MCP
  // tools, and a steer asking for a one-sentence progress update before each
  // call. The model writes both updates (58- and 73-char text blocks before
  // each tool_use), but Claude Code stamps narration_block_indexes on NO frame
  // (0 occurrences, partials included), so the facet marks no phase:"interim"
  // (0 phase events). The only corpus stamp is still app-update-fable51, in
  // connector_text mode (display unset), where narration blocks come back
  // EMPTY. So the Claude SHOULD can never fire with text on CLI 2.1.280.
  "narration-opus55",
  // 2026-09-25 (c20; §8.0 item 32, §10 item 47 pair-claude): the two resume
  // legs of the deferred tool (resumeFrom defer-tool-sonnet5, forked; hook
  // allow / deny). The resumed invoke's first frame is the deferred call's
  // tool_result, before system init: the facet opens the invoke's own turn
  // first and lands the result as a role:"tool" message "<toolCallId>:result"
  // in it. Each leg folds clean on its own and after leg 1 through one Reducer
  // with one threadId (defer-resume.test.ts); leg 1 closes paused with one
  // approval ask.
  "defer-tool-sonnet5-resume-allow",
  "defer-tool-sonnet5-resume-deny",
  // Still unenrolled (a spec-candidate review's decision):
  // -resume-unavailable (no MCP server on resume, so the tool is gone). The
  // FIRST result (before init) has is_error:true and stop_reason /
  // terminal_reason "tool_deferred_unavailable", with the same
  // deferred_tool_use and an empty result. It folds as a turn.error close,
  // then the prompt's own success turn.

  // 2026-09-25 (nested-turn capture ask): the first live Claude subagent runs
  // (claude-sonnet-5 @ claude-agent-sdk 0.3.280, captured with auto-memory off
  // and Agent isolation stripped). fg: the nested run closes success before
  // subagent.done, and the Agent run report rides tool.done _meta
  // ["anthropic/agentOutput"]. bg: async_launched keeps the nested run open past
  // its parent's close; a task_notification closes it success and wakes a turn
  // whose result carries origin. fail: a subagent model the API rejects closes
  // the nested turn turn.error{code "failed"}. Ambient values the census cannot
  // value-match are transforms onto where they are carried.
  "subagent-fg-sonnet5",
  "subagent-bg-sonnet5",
  // 2026-12-26: a background subagent whose frames arrive between two pieces of
  // the main answer, with partial messages on.
  "subagent-bg-partials-sonnet55",
  "subagent-fail-sonnet5",
  // 2026-09-26: the partials × parallel-calls axis. Two MCP calls in ONE
  // assistant message, with partial messages on (the first two) and off (the
  // third). With partials on, the CLI runs the first call as soon as its block
  // completes, so its tool_result lands while the second call's input is still
  // streaming. Before this, no claude seed combined partials with parallel
  // calls. See the "streamed tool execution" block below.
  "parallel-partials-sonnet5",
  "parallel-partials-thinking-sonnet5",
  "parallel-sonnet5",
] as const;

/**
 * Every OpenAI seed scenario under corpus/ that ships a committed native cassette.
 * `convergence-echo` joins this list (see the CLAUDE_SEEDS comment).
 *
 * HISTORICAL SEED (stated 2026-09-23 so it stops reading as silent staleness):
 * `echo-gpt55` is deliberately kept at its 2026-07-03 @openai/agents 0.12.0
 * capture as a frozen record of the gpt-5.5 wire; it is not refreshed. Its
 * sibling `app-spec-structured-result` IS refreshed (0.6.3: gpt-5.6-sol at
 * 0.18.0), because it is the only live proof of the structuredContent ->
 * item.customData channel and its name pins no model.
 *
 * `echo-gpt55` joins this list per the 2026-07-03 model-release playbook: the
 * FIRST live capture against the new `gpt-5.5` model (kind:"capture", real
 * sdkVersion — see corpus/echo-gpt55/openai.provenance.json). This capture is
 * ALSO what surfaced a facet defect (`toolOutputToAgBlocks` missing the
 * `input_text` array-form discriminant, silently dropping every MCP tool
 * result under `@openai/agents-core` 0.12.0), fixed alongside that capture.
 *
 * `app-spec-structured-result` joins this list per the 2026-07-03 playbook
 * FOLLOW-UP: the FIRST live capture of a structuredContent-bearing MCP tool
 * (render_card) against gpt-5.5 / agents-core 0.12.0 (kind:"capture" — see
 * corpus/app-spec-structured-result/openai.provenance.json). This capture
 * proves `extractStructuredContent`'s `item.customData.structuredContent`
 * channel end-to-end (the fix for the exploratory finding the echo-gpt55
 * capture reported but did not fix — see the openai-agents facet's
 * `extractStructuredContent` doc for the full wire-truth citations).
 */
const OPENAI_SEEDS = [
  "text-tool-turn",
  "convergence-echo",
  "echo-gpt55",
  "app-spec-structured-result",
  // 2026-07-13 model-release playbook (same rationale as echo-sonnet5): the
  // FIRST live capture against gpt-5.6 (@openai/agents 0.13.2), landing the
  // new model's wire shape as a standing measurement rather than a one-off
  // probe (kind:"capture" — see corpus/echo-gpt56/openai.provenance.json).
  "echo-gpt56",
  // 2026-09-05 (cohort 0.6.1): FIRST live capture against gpt-6-astra (GA
  // 2026-09-03; no dated snapshot, reasoning cannot be disabled) through
  // @openai/agents 0.17.0 + openai-node 7.10.0 (kind:"capture" — see
  // corpus/echo-gpt6astra/openai.provenance.json).
  "echo-gpt6astra",
  // 2026-09-23 (cohort 0.6.3): FIRST live captures on gpt-6-sol and gpt-6-luna
  // (GA 2026-09-22) at @openai/agents 0.18.0 + openai-node 7.22.0. The SDK has no
  // model-specific settings for either, so both run at the API-default effort
  // medium. echo-gpt6sol is the FIRST openai seed that actually reasons (30
  // reasoning tokens): its reasoning item arrives as response.output_item.done
  // BEFORE response.completed, while the SDK's reasoning_item_created comes
  // AFTER it, so the facet surfaces it only as ext.openai.late-reasoning.
  // gpt-6-luna chose not to reason on the echo.
  "echo-gpt6sol",
  "echo-gpt6luna",
  // 2026-10-07: FIRST live capture on gpt-6.1-sol (GA 2026-09-29) at
  // @openai/agents 0.19.0 + openai-node 7.22.0, no model-specific settings: the
  // same event shape as echo-gpt6sol, its reasoning item included
  // (kind:"capture", see corpus/echo-gpt61sol/openai.provenance.json).
  "echo-gpt61sol",
  // 2026-10-27: FIRST live capture on gpt-6.1-terra at @openai/agents 0.21.0 +
  // openai-node, no model-specific settings: the same event shape as
  // echo-gpt61sol, its reasoning item included (30 reasoning tokens).
  // Re-captured 2026-11-09 over openai-node 7.53.0: the same event sequence,
  // 26 reasoning tokens. Re-captured 2026-11-28 at @openai/agents 0.22.0: the
  // same sequence plus one ext.openai.usage-details per response (the
  // API now sends input_tokens_details.cache_write_tokens_details).
  "echo-gpt61terra",
  // 2026-11-28: FIRST live captures on gpt-6.2-sol and gpt-6.2-astra at
  // @openai/agents 0.22.0 + openai-node 7.53.0, no model-specific settings. Both
  // reason on the answering round, not the tool round, and both responses send
  // input_tokens_details.cache_write_tokens_details {ttl_12h_tokens,
  // ttl_30m_tokens}, which rides ext.openai.usage-details.
  "echo-gpt62sol",
  "echo-gpt62astra",
  // 2026-12-17: FIRST live capture on gpt-6.3-astra (GA 2026-12-11) at
  // @openai/agents 0.23.2 + openai-node 7.76.0, no model-specific settings.
  "echo-gpt63astra",
  // 2026-11-28: a handoff on gpt-6.2-sol at @openai/agents 0.22.0 whose main
  // agent reasons before transferring. The target agent sends a different
  // request prefix (other instructions and tool list); the Responses API
  // withholds that reasoning item from the target's request and reports it in
  // response.input_transformations (reason prefix_mismatch); the facet does not
  // carry it (allowlisted).
  "handoff-reason-gpt62sol",
  // 2026-09-23: the corpus's FIRST live `phase:"commentary"` (the gate
  // for the draft.4 `phase` field). gpt-6-sol at
  // @openai/agents 0.18.0, reasoningSummary "auto" (echoed back as "detailed",
  // effort medium), three DEPENDENT echo calls with a system-prompt preamble
  // rule: each call's response carries a commentary message before its
  // function_call, folding as text.start.providerMetadata.phase "commentary"
  // ×3 + one "final_answer". Summaries stayed EMPTY (44/6/0 reasoning tokens).
  "commentary-gpt6sol",
  // 2026-09-23 (an exploratory capture): the resource_link leg on OpenAI (gpt-6-sol
  // @ @openai/agents 0.18.0). The agents SDK JSON-stringifies the whole MCP
  // content (text + resource_link) into the function_call_output string
  // before the stream, so tool.done carries it as ONE text block of JSON:
  // lossless as a string, but not structured.
  "resource-link-gpt6sol",
  // 2026-09-24 (fold/flush, enrolled with the group): the openai tool-approval
  // legs (gpt-6-sol @ @openai/agents 0.18.0, live, real SDK order). Leg 1 is the
  // interrupt: the round's deferred close releases as turn.done{paused, asks:[the
  // approval ask]} (openai facet O1), never success. The two resume legs are fresh
  // invokes from the saved RunState: the leading tool result opens its own turn
  // (643e322) and folds without parking. Census per the openai facet's triage: request
  // config echoes and the RunState key are allowlisted; the resumed invoke's tool
  // name joins leg 1's tool-call block by toolCallId.
  "approval-tool-gpt6sol",
  "approval-tool-gpt6sol-resume-approve",
  "approval-tool-gpt6sol-resume-reject",
  // 2026-11-28: the approval interrupt and its approve resume on gpt-6.2-sol at
  // @openai/agents 0.22.0, the same paused close and resumed tool result as
  // the gpt-6-sol legs (coverage for the new model; no new surface).
  "approval-tool-gpt62sol",
  "approval-tool-gpt62sol-resume-approve",
  // 2026-09-24 (nested-turn capture ask; the 0.7.0 handoff regression's live
  // leg): the first live OpenAI handoff (gpt-6-sol @ @openai/agents 0.18.0).
  // The main agent transfers to "Echoer" (handoff_requested, handoff_occurred,
  // agent_updated_stream_event), which calls the mcp echo tool and answers. On
  // the openai facet's handoff close (b5d8a98) the transfer call gets its tool.done,
  // the nested handoff turn closes success before subagent.done, and the
  // source turn closes success; Echoer's rounds are top-level turns (a
  // transfer, not a sub-run).
  "handoff-gpt6sol",
  // 2026-09-25 (the handoff dropped-call fix): the live parallel-handoff
  // response (a832444; gpt-6-sol @ @openai/agents 0.18.0). The model calls
  // two transfers; agents-core runs the first and drops the second from the
  // run, so no run item ever names it. Under the per-call release (§8.0 item
  // 14, draft.5) the dropped call stops being pending at handoff_occurred:
  // ext.openai.dropped-call names it, and the source round closes
  // turn.done{success} with its usage instead of flush's turn.abort.
  "handoff-parallel-gpt6sol",
  // 2026-12-26: models that are not on the Responses API: Chat Completions, and
  // Claude and Gemini through the SDK's AI SDK adapter, with thinking on.
  "chat-echo-gpt61terra",
  "chat-approval-gpt61terra",
  "chat-approval-gpt61terra-resume-approve",
  "chat-handoff-gpt61terra",
  "adapter-think-haiku55",
  "adapter-think-gemini38",
  // The model uses OpenAI's hosted web search and cites a page it found.
  "hosted-web-search-gpt61sol",
] as const;

/**
 * Every ADK seed scenario under corpus/ that ships a committed native cassette.
 * `text-tool-turn` joins this list with a hand-authored ADK fixture
 * (`corpus/text-tool-turn/adk.native.json`) producing the echo task — the SAME
 * task `text-tool-turn/openai.native.json` already captures (see the
 * CONVERGENCE_SCENARIOS comment below for why `text-tool-turn` itself is NOT
 * added to the convergence-scenario list).
 */
const ADK_SEEDS = [
  "convergence-echo",
  "text-tool-turn",
  // 2026-07-13: the FIRST live conformance capture on the OFFICIAL
  // @google/adk (1.3.0, gemini-3.5-flash) — unlike the two hand-authored
  // fixtures above, this is real captured wire (kind:"capture" — see
  // corpus/echo-gemini35/adk.provenance.json).
  "echo-gemini35",
  // 2026-07-13 mirror reconciliation: four live @google/adk 1.3.0 cassettes
  // (gemini-2.5-flash, captured 2026-07-08) originally landed DIRECTLY on the
  // public typescript-sdk mirror by a parallel migration effort and never
  // subtree-pulled back. Adopted here (native + provenance verbatim; agjson/
  // coverage REGENERATED through the current facet — per-turn usage summation
  // + current guard files postdate the mirror's derived copies).
  // 2026-09-23 (cohort 0.6.3): multi-turn, single-tool-call and text-only are
  // grammar seeds whose names pin no model; they had sat at adk 1.3.0 since
  // July and proved nothing about the current peer. MIGRATED to gemini-3.8-flash
  // at adk 2.1.0 (provenance.model changes, agjson changes by design: the
  // draft.3 thought-token fold, thought signatures). tool-error is kept as the
  // HISTORICAL gemini-2.5-flash record; see tool-error-gemini38 below.
  // echo-gemini35/36 and the gemini36/37 app-spec/thinking seeds are likewise
  // historical and model-named - replay-only, not refreshed.
  "multi-turn",
  "single-tool-call",
  "text-only",
  "tool-error",
  // 2026-07-25 ENROLLMENT REPAIR: captured 2026-07-22 (day-one gemini-3.6-flash
  // validation) and verified then via native field-set diff + ad-hoc replay,
  // but never added to this list — the "standing replay seed" claim in the
  // evidence log is CI-enforced only from this commit on.
  "echo-gemini36",
  // 2026-07-25 (workspace#2): FIRST adk MCP-Apps capture — functionResponse
  // .response carries content[]/structuredContent/_meta.ui.resourceUri through
  // the official MCPToolset (kind:"capture", gemini-3.6-flash @1.4.0 — see
  // corpus/app-spec-gemini36/adk.provenance.json).
  "app-spec-gemini36",
  // 2026-08-19 (workspace#14): day-6 gemini-3.7-flash validation trio
  // (kind:"capture", @1.6.0 — see corpus/*-gemini37/adk.provenance.json).
  // Enrolled in the SAME change as the capture, per the 2026-07-25
  // enrollment-repair lesson. thinking-gemini37 is the corpus's FIRST real
  // Gemini thought:true capture (thinkingLevel:"high" scenario knob →
  // thinkingConfig.includeThoughts — summaries are OFF by default on 3.7,
  // no other scenario can produce them): 2 thought parts + signatures →
  // reasoning.start/delta/end + reasoning.opaque.
  "echo-gemini37",
  "app-spec-gemini37",
  "thinking-gemini37",
  // 2026-09-05 (cohort 0.6.1, model-release playbook): the gemini-3.8-flash
  // trio (GA 2026-09-02; same thinking knob and price as 3.7), captured at
  // @google/adk 2.0.0 / genai 2.21.0 and enrolled at capture time.
  // echo-gemini38 and app-spec-gemini38 re-captured 2026-11-03 at adk 2.4.0 /
  // genai 2.32.0 (app-spec first: 2.4.0 changes mcp_toolset.js), each with its
  // previous event sequence.
  "echo-gemini38",
  "app-spec-gemini38",
  "thinking-gemini38",
  // 2026-09-23 (cohort 0.6.3): the error path at @google/adk 2.1.0 on
  // gemini-3.8-flash. A NEW scenario rather than a refresh of tool-error: ADK
  // registers MCP tools WITHOUT the mcp__<server>__ prefix, so tool-error's steer
  // ("mcp__errsrv__fail") names a tool that is not in the toolsDict - on 2.1.0
  // that reaches the new hallucinated-tool envelope (#790), an OPEN
  // decision. This scenario steers the bare name and records the clean MCP
  // isError path. tool-error itself stays as the historical 2.5-flash record.
  "tool-error-gemini38",
  // 2026-09-23 (an exploratory capture): the resource_link leg on ADK (gemini-3.8-flash
  // @2.1.0). MCPToolset hands the MCP content through as
  // functionResponse.response.content[*]. Since draft.5 (§8.0 item 31)
  // the facet maps the resource_link part to ONE resource-link block
  // carrying uri, name, title, description, mimeType, size and annotations (no
  // residual provider-raw: the link has no icons); through 0.7.x it rode whole
  // as a provider-raw block. Transforms pin the seven member leaves to the
  // block; the part's `type` (resource_link → resource-link) is an allowlisted
  // rename.
  "resource-link-gemini38",
  // 2026-09-24 (the ADK shared-state fold): the corpus's first NON-EMPTY
  // actions.stateDelta. The scenario knob adkStateScript drives the ADK capture agent's
  // scripted apply_state_step tool (5bc5351): step 1 writes cfg={a:1,b:2}
  // plus temp:scratch, step 2 writes cfg={a:5}. ADK's Runner trims temp: before
  // yielding, so the native deltas are {cfg:{a:1,b:2}} then {cfg:{a:5}}, carried
  // verbatim as state.delta patches. ADK's own session.state, read back into
  // adk.session-state.json, is {cfg:{a:5}}. draft.3's one-level merge folded
  // the two patches to {cfg:{a:5,b:2}} (an R&D finding); draft.4's per-key
  // replace (draft.4 §5) folds them to {cfg:{a:5}}, as ADK holds, and the
  // session-state suite below pins that fold == sidecar.
  "state-fold-gemini38",
  // 2026-09-23: the FIRST live ADK 2.x WORKFLOW-plane
  // captures (@google/adk 2.1.0, gemini-3.8-flash), rooted at google's
  // agents/google-adk/workflow.ts graph through the scenario knob adkWorkflow.
  // Recorded with the SPEC §8.0 obligation-4 host-completion marker as the
  // last native line, so replay opts the facet into hostCompletion: "complete"
  // closes success from push() (without the marker a completed Workflow
  // flushes turn.abort), and "pause" closes paused on the approve-1 input ask.
  // They carry the plane the facet carries as provider-raw: output, route,
  // nodeInfo, isolationScope, plus actions.agentState on the pause.
  "workflow-complete-gemini38",
  "workflow-pause-gemini38",
  // 2026-09-25 (ADK state prefixes): one scripted apply_state_step writes a
  // plain key, a `user:` key, an `app:` key and a `temp:` key. ADK trims
  // `temp:` before yielding, so the native delta and the facet's thread
  // state.delta carry the other three. The cross-session sidecar records what
  // ADK carries into later sessions: the same user starts with the `user:` and
  // `app:` writes, another user with the `app:` write only.
  "state-prefixes-gemini38",
  // 2026-09-25: the FIRST live (bidi) ADK capture, one runLive session on
  // gemini-3.8-live (AUDIO modality; the barge-in is sent at the model's first
  // output). ADK sends the interrupted generation's usage and turnComplete
  // AFTER the `interrupted` flag, then the reply generation, in one invoke. On
  // per-generation turns (draft.5) the interrupted generation closes
  // turn.abort{interrupted} on its own turnComplete and the reply folds as its
  // own turn (`<turnId>_g1`, success), so the fold never parks. Audio payloads
  // are elided at capture and the resumption handle is redacted.
  // Re-captured 2026-10-07 under @google/adk 2.2.1, whose Gemini 3.x Live path
  // now covers gemini-3.8-live: the same 1 interruption and the same fold.
  "live-bargein-gemini38live",
  // 2026-09-25: the second live session, TWO barge-ins (the second goes out at
  // the first output of generation 2, after generation 1's trailing usage and
  // turnComplete): two interrupted generations, each closing
  // turn.abort{interrupted} with its own usage, then the reply `_g2` succeeds.
  // Re-captured 2026-10-07 under adk 2.2.1: 29 natives (was 33), the same 2
  // interruptions and the same fold.
  "live-bargein2-gemini38live",
  // 2026-12-29: a session by voice (sound in and out) with a tool, an
  // interruption while the model speaks, and a second tool that needs an
  // approval. The connection's own events come between them and open no message.
  "live-voice-tools-gemini38live",
  // 2026-09-26: the first live (bidi) ADK tool call, gemini-3.8-live (AUDIO, no
  // barge-in; the Live agent binds the echo MCP tool). The call's usage report
  // arrives before the functionCall, the functionResponse before the first
  // turnComplete, then the reply generation. With no barge-in the call, its
  // result and the reply fold as ONE turn that closes success; its usage sums
  // both reports. Neither report carries toolUsePromptTokenCount: the tool
  // result is counted in the next report's promptTokenCount.
  // Re-captured 2026-10-07 under adk 2.2.1: the functionCall is yielded at once
  // and now opens the message; both message.metadata land after tool.done.
  "live-tool-gemini38live",
  // 2026-10-15 (model-release sweep): the Gemini 4 Argon echo seed
  // (gemini-4-argon), captured at @google/adk 2.2.1 / genai 2.28.0 and enrolled
  // at capture time. Its event sequence matches echo-gemini38's.
  "echo-gemini4argon",
  // 2026-12-17: @google/adk 2.6.0 seeds on gemini-3.8-flash, enrolled at
  // capture time. structured-output-gemini38: an agent with an output schema and
  // an MCP tool answers through ADK's set_model_response tool, whose response
  // carries actions.setModelResponse, then a final text holding the JSON.
  // context-cache-gemini38: the runner's contextCacheConfig
  // over a long instruction; the later model request reads from the cache that
  // ADK created, and the reports carry cacheMetadata.
  "structured-output-gemini38",
  "context-cache-gemini38",
  // Gemini streams a sentence and then a tool call, taken with ADK 2.6.0 on
  // purpose: up to that version ADK sends an empty STOP report after the tool's
  // result, which 2.7.0 no longer does. The answer follows the report; with an
  // `outputKey` on the agent ADK ends there and never asks for one.
  "sse-text-tool-gemini38",
  "sse-text-tool-outputkey-gemini38",
  // Gemini answers from Google Search, with and without streaming: the pages it
  // found and which text rests on which page. Made up after a live run: the shape is
  // the run's, the answer, the pages, the links and the suggestions are invented.
  "google-search-gemini38",
  "google-search-sse-gemini38",
] as const;

/**
 * Every Vercel seed scenario under corpus/ that ships a committed native
 * cassette. 2026-07-25 ENROLLMENT REPAIR (same rationale as echo-gemini36
 * above): echo-gpt56/vercel.* landed 2026-07-21/22 (facet v0 live capture,
 * re-captured at ai@7.0.34) and was verified ad-hoc in those work windows,
 * but no vercel gate list existed — this list makes the seeds CI-standing.
 */
// 2026-12-26: Pi 1.11.0, one echo and one thinking seed per provider (Anthropic, Google, OpenAI), a failed tool, two
// tools at once, a tool that arrives after the first turn, which Pi declares in a system message, and a cancelled run.
const PI_SEEDS = [
  "echo-haiku55",
  "echo-gemini38",
  "echo-gpt61terra",
  "thinking-haiku55",
  "thinking-count-gemini38",
  "thinking-gpt6sol",
  "tool-error-gpt6sol",
  "parallel-tools-gpt6sol",
  "late-tool-gpt61terra",
  "cancel-haiku55",
] as const;

const VERCEL_SEEDS = [
  "echo-gpt56",
  // 2026-09-05 (cohort 0.6.1): FIRST live capture against gpt-6-astra (GA
  // 2026-09-03; reasoning cannot be disabled, temperature/top_p rejected) on
  // the vercel facet at ai 7.0.93 / @ai-sdk/openai 4.0.59 — the model's wire
  // shape as a standing measurement (kind:"capture", see
  // corpus/echo-gpt6astra/vercel.provenance.json).
  "echo-gpt6astra",
  // 2026-09-23 (cohort 0.6.3): gpt-6-sol and gpt-6-luna on the vercel facet at
  // ai 7.0.111 / @ai-sdk/openai 4.0.72. Neither id is in the provider's model
  // unions; both classify like gpt-6-astra, so the provider cannot send them a
  // reasoning effort outside low..max.
  "echo-gpt6sol",
  "echo-gpt6luna",
  // 2026-10-07: gpt-6.1-sol on the vercel facet at ai 7.0.130 /
  // @ai-sdk/openai 4.0.86, whose capability table names no reasoning effort for
  // it, so the request sends none. The model chose not to reason on this echo
  // (0 reasoning tokens), unlike echo-gpt6sol's one reasoning block.
  "echo-gpt61sol",
  // 2026-10-27: gpt-6.1-terra on the vercel facet at ai 7.0.153 /
  // @ai-sdk/openai 4.0.102, no model-specific settings. Unlike echo-gpt61sol it
  // reasons on this echo (40 reasoning tokens): one reasoning block, as in
  // echo-gpt6sol. Re-captured 2026-11-03 at ai 7.0.157 / @ai-sdk/openai
  // 4.0.105: the same event sequence, 37 reasoning tokens. Re-captured
  // 2026-11-09 at ai 7.0.166 / @ai-sdk/openai 4.0.111: the same event
  // sequence, 24 reasoning tokens.
  "echo-gpt61terra",
  // 2026-11-28: FIRST live vercel captures on gpt-6.2-sol and gpt-6.2-astra at
  // ai 7.0.183 + @ai-sdk/openai 4.0.125, no model-specific settings. Every
  // finish carries stoppedBy ('model' here), which rides ext.vercel.stopped-by
  // right before the close.
  "echo-gpt62sol",
  "echo-gpt62astra",
  // 2026-12-17: FIRST live vercel capture on gpt-6.3-astra at ai 7.1.7 +
  // @ai-sdk/openai 4.0.136, no model-specific settings.
  "echo-gpt63astra",
  // 2026-10-25: OpenAI's provider-executed web search on the vercel facet
  // (gpt-6.1-sol @ ai 7.0.146 / @ai-sdk/openai 4.0.98, the vercelWebSearch
  // knob): two provider-executed web_search calls, 36 `source` parts (frame
  // carry), and one text-end with two url `citations`, which fold onto the
  // text block through text.end.citations. Re-captured 2026-11-03 at ai
  // 7.0.157 / @ai-sdk/openai 4.0.105: two calls with a reasoning block between
  // them, 30 `source` parts, two url citations (of three live runs, the one
  // that kept both calls; the model searched once in the other two).
  // Re-captured 2026-11-09 at ai 7.0.166 / @ai-sdk/openai 4.0.111: two calls
  // with no reasoning block, 29 `source` parts, two url citations (again the
  // one of three live runs that kept both calls).
  "web-search-gpt61sol",
  // 2026-09-23 (capture backlog "Vercel parallel tool calls"): two MCP tools
  // called in ONE step (echo + find_doc), gpt-6-sol @ ai 7.0.111 /
  // @ai-sdk/openai 4.0.72. The wire is two back-to-back tool-input lifecycles
  // and both tool-calls, then both tool-results, in one step. There is NO
  // `parallel` wrapper (the 4.0.45 expansion hazard did not materialize), and
  // no orphan lifecycle at flush. It folds to one message of [tool-call,
  // tool-call, tool-result, tool-result]. It also carries the vercel
  // resource_link shape: the whole MCP result lands on tool.done
  // structuredContent (transforms pin the eight resource_link leaves).
  "parallel-tools-gpt6sol",
  // 2026-09-25 (R&D capture ask, the resource_link vercel leg): the same
  // resource-link-gpt6sol scenario the claude, adk and openai legs recorded, now
  // on vercel (gpt-6-sol @ ai 7.0.111): ONE find_doc call. @ai-sdk/mcp passes the
  // MCP CallToolResult through whole on tool-result.output; the facet carries it
  // as tool.done structuredContent (the resource_link fully structured) plus
  // one text block of the same JSON. Folds to one turn, needsResync false.
  "resource-link-gpt6sol",
  // 2026-09-25 (the vercel MCP fix's live legs): the error and MCP Apps
  // mocks on vercel, gpt-6-sol @ ai 7.0.111 + @ai-sdk/mcp. The fail tool's
  // CallToolResult {isError:true} arrives as an ordinary tool-result and folds
  // as tool.done{outcome:"error", isError:true}; render_card's _meta.ui rides
  // tool.done._meta unchanged. Both were captured before the fix and showed
  // the defects live (outcome "ok"; no _meta).
  "tool-error-gpt6sol",
  "app-spec-gpt6sol",
  // 2026-12-26: the first seeds that are not OpenAI's Responses API, at ai
  // 7.1.7: Claude Haiku 5.5 and Gemini 3.8 Flash with thinking on, and OpenAI
  // over Chat Completions. In the first two the model thinks, calls a tool and
  // answers, and the provider gives the thinking and the answer the same block
  // id: the shape whose answer the fold once lost.
  "think-tool-haiku55",
  "think-tool-gemini38",
  "chat-tool-gpt61terra",
] as const;

/**
 * Narrow `AgEvent` to `AgClosedEventType` by ruling out the open `AgExtEvent`
 * arm (whose `type` always matches `ext.<vendor>.<key>`): that arm's
 * `.catchall(JsonValue)` index signature widens every field access on the
 * union. Same guard `reduce()` uses internally — see `AgClosedEventType`'s doc.
 */
function isClosedEvent(ev: AgEvent): ev is AgClosedEventType {
  return !ev.type.startsWith("ext.");
}

async function readSnapshotForFramework(scn: string, framework: string): Promise<JsonValue[]> {
  const raw = await readFile(join(CORPUS_ROOT, scn, `${framework}.agjson.json`), "utf8");
  return JSON.parse(raw) as JsonValue[];
}

/**
 * INV-MSG — fold a cassette's `agjson` stream through the
 * NORMATIVE `Reducer` and report both faces of the invariant: parking
 * (`needsResync`) and any message id RE-OPENED after being sealed with
 * `message.end`. A cassette can be snapshot-stable AND census-clean and
 * still be UNUSABLE by a real consumer if its normalizer re-opens a sealed
 * message id — that is exactly what INV-MSG forbids (`reduce()` refuses a
 * sealed message as an attach target, sets `needsResync`, and discards
 * everything after the park). Shared by every seed-corpus suite below so the
 * Claude fix's regression class (see `app-update-sonnet5`) is
 * checked identically for every facet, not just the one it was found in.
 */
function foldThroughReducer(agjson: JsonValue[]): { reducer: Reducer; reopened: string[] } {
  const sealed = new Set<string>();
  const reopened: string[] = [];
  const r = new Reducer();
  for (const raw of agjson) {
    const ev = AgEvent.parse(raw);
    r.push(ev);
    if (!isClosedEvent(ev)) continue;
    if (ev.type === "message.end") sealed.add(ev.id);
    if (ev.type === "message.start" && sealed.has(ev.id)) reopened.push(ev.id);
  }
  return { reducer: r, reopened };
}

/**
 * Spec §4 `outputTokens` inclusion + §10 conformance identity (draft.3): every
 * usage bag on the stream (turn.done / turn.error / message.end, plus each
 * `byModel` entry) must satisfy `inputTokens + outputTokens +
 * (toolUseInputTokens ?? 0) == totalTokens` wherever the provider reported a
 * total, and `reasoningTokens <= outputTokens` wherever both are present in the
 * same snapshot. This is the replay-level assertion that would have caught the
 * pre-draft.3 adk drift (Gemini's exclusive candidatesTokenCount copied
 * verbatim: 394 + 31 != 550 on 10 of 12 adk goldens).
 */
function assertUsageIdentity(agjson: JsonValue[]): void {
  const bags: Array<{ where: string; u: Record<string, JsonValue> }> = [];
  for (const [i, raw] of agjson.entries()) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const usage = (raw as Record<string, JsonValue>)["usage"];
    if (usage === null || typeof usage !== "object" || Array.isArray(usage)) continue;
    const u = usage as Record<string, JsonValue>;
    bags.push({ where: `[${i}].usage`, u });
    const byModel = u["byModel"];
    if (byModel !== null && typeof byModel === "object" && !Array.isArray(byModel)) {
      for (const [model, mu] of Object.entries(byModel as Record<string, JsonValue>)) {
        if (mu !== null && typeof mu === "object" && !Array.isArray(mu)) {
          bags.push({ where: `[${i}].usage.byModel.${model}`, u: mu as Record<string, JsonValue> });
        }
      }
    }
  }
  for (const { where, u } of bags) {
    const num = (k: string): number | undefined => (typeof u[k] === "number" ? (u[k] as number) : undefined);
    const input = num("inputTokens");
    const output = num("outputTokens");
    const total = num("totalTokens");
    const reasoning = num("reasoningTokens");
    if (total !== undefined && input !== undefined && output !== undefined) {
      expect({ where, identity: input + output + (num("toolUseInputTokens") ?? 0) }).toEqual({ where, identity: total });
    }
    if (reasoning !== undefined && output !== undefined) {
      expect({ where, reasoningWithinOutput: reasoning <= output }).toEqual({ where, reasoningWithinOutput: true });
    }
    // draft.5 (Live usage): a provider's own total rides totalTokensRaw only
    // where it differs from totalTokens, so raw present ⇒ total present and ≠ raw.
    const raw = num("totalTokensRaw");
    if (raw !== undefined) {
      expect({ where, rawBesideADifferentTotal: total !== undefined && total !== raw }).toEqual({ where, rawBesideADifferentTotal: true });
    }
  }
}

/**
 * draft.5 usage inclusion (the replay leg). On every golden, every usage
 * bag at any depth (top-level and byModel) that carries cacheReadTokens or
 * cacheWriteTokens has inputTokens >= their sum: inputTokens is the
 * cache-inclusive total. On a Claude golden, against its native cassette:
 * - each message.end's inputTokens equals its assistant frame's
 *   input_tokens + cache_read_input_tokens + cache_creation_input_tokens;
 * - each top-level turn terminal's inputTokens equals its result frame's
 *   (absent counters count as 0);
 * - no turn terminal is cumulative:true, and a terminal carrying costUsd
 *   carries costScope "query";
 * - every byModel entry is cumulative:true;
 * - a cassette with no stream_event frames has no message.end outputTokens
 *   (the no-partials placeholder is omitted);
 * - on partials-sonnet5 the message.end outputTokens sum to the turn.done's.
 */
function assertUsageInclusion(fw: string, scn: string, agjson: JsonValue[], native: JsonValue[]): void {
  type Obj = Record<string, JsonValue>;
  const obj = (v: JsonValue | undefined): Obj | undefined => (v !== null && v !== undefined && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
  const n = (u: Obj | undefined, k: string): number | undefined => (u !== undefined && typeof u[k] === "number" ? (u[k] as number) : undefined);
  const evs = agjson.map((e) => obj(e)).filter((e): e is Obj => e !== undefined);
  const bad: string[] = [];
  for (const [i, e] of evs.entries()) {
    const top = obj(e["usage"]);
    if (top === undefined) continue;
    const bags: Array<[string, Obj]> = [[`[${i}].usage`, top]];
    for (const [m, mu] of Object.entries(obj(top["byModel"]) ?? {})) { const b = obj(mu); if (b !== undefined) bags.push([`[${i}].usage.byModel.${m}`, b]); }
    for (const [where, u] of bags) {
      const cr = n(u, "cacheReadTokens"), cw = n(u, "cacheWriteTokens"), inp = n(u, "inputTokens");
      if ((cr !== undefined || cw !== undefined) && !(inp !== undefined && inp >= (cr ?? 0) + (cw ?? 0))) bad.push(`${where}: inputTokens ${inp} < cacheRead ${cr} + cacheWrite ${cw}`);
    }
  }
  if (fw === "claude") {
    const nat = native.map((e) => obj(e)).filter((e): e is Obj => e !== undefined);
    const sum = (u: Obj | undefined) => (n(u, "input_tokens") ?? 0) + (n(u, "cache_read_input_tokens") ?? 0) + (n(u, "cache_creation_input_tokens") ?? 0);
    const byMsg = new Map<string, number>();
    for (const f of nat) if (f["type"] === "assistant") { const m = obj(f["message"]); const id = m?.["id"]; if (typeof id === "string" && obj(m?.["usage"]) !== undefined) byMsg.set(id, sum(obj(m?.["usage"]))); }
    for (const e of evs) if (e["type"] === "message.end" && typeof e["id"] === "string" && byMsg.has(e["id"])) {
      const got = n(obj(e["usage"]), "inputTokens");
      if (got !== undefined && got !== byMsg.get(e["id"])) bad.push(`message.end ${e["id"]}: inputTokens ${got} ≠ ${byMsg.get(e["id"])}`);
    }
    const results = nat.filter((f) => f["type"] === "result" && obj(f["usage"]) !== undefined).map((f) => sum(obj(f["usage"])));
    const terminals = evs.filter((e) => (e["type"] === "turn.done" || e["type"] === "turn.error") && obj(e["usage"]) !== undefined);
    const termInputs = terminals.map((e) => n(obj(e["usage"]), "inputTokens") ?? null);
    if (JSON.stringify(termInputs) !== JSON.stringify(results)) bad.push(`turn terminals inputTokens ${JSON.stringify(termInputs)} ≠ results ${JSON.stringify(results)}`);
    for (const e of terminals) {
      const u = obj(e["usage"])!;
      if (u["cumulative"] === true) bad.push(`${String(e["type"])} ${String(e["turnId"])}: cumulative:true on a turn terminal`);
      if (u["costUsd"] !== undefined && u["costScope"] !== "query") bad.push(`${String(e["type"])} ${String(e["turnId"])}: costUsd without costScope "query"`);
    }
    for (const e of evs) for (const [m, mu] of Object.entries(obj(obj(e["usage"])?.["byModel"]) ?? {})) if (obj(mu)?.["cumulative"] !== true) bad.push(`byModel ${m}: not cumulative:true`);
    if (!nat.some((f) => f["type"] === "stream_event")) {
      for (const e of evs) if (e["type"] === "message.end" && n(obj(e["usage"]), "outputTokens") !== undefined) bad.push(`message.end ${String(e["id"])}: outputTokens without partials`);
    }
    if (scn === "partials-sonnet5") {
      const msgOut = evs.filter((e) => e["type"] === "message.end").reduce((a, e) => a + (n(obj(e["usage"]), "outputTokens") ?? 0), 0);
      const turnOut = evs.filter((e) => e["type"] === "turn.done").map((e) => n(obj(e["usage"]), "outputTokens"));
      if (JSON.stringify([msgOut]) !== JSON.stringify(turnOut)) bad.push(`partials-sonnet5: message.end outputTokens ${msgOut} ≠ turn.done ${JSON.stringify(turnOut)}`);
    }
  }
  if (fw === "pi") {
    // Pi counts cached input beside `input`; the facet adds it back, so the
    // turn's input is the sum of all three over the assistant messages.
    const want = native.map((l) => obj(obj(l)?.["event"])).filter((e) => e?.["type"] === "message_end").map((e) => obj(obj(e?.["message"])?.["usage"]))
      .reduce((a, u) => a + (n(u, "input") ?? 0) + (n(u, "cacheRead") ?? 0) + (n(u, "cacheWrite") ?? 0), 0);
    const got = evs.filter((e) => e["type"] === "turn.done").reduce((a, e) => a + (n(obj(e["usage"]), "inputTokens") ?? 0), 0);
    // A cancelled turn closes as turn.abort, which carries no usage; its message.end does.
    if (evs.some((e) => e["type"] === "turn.abort")) {
      const ended = evs.filter((e) => e["type"] === "message.end").reduce((a, e) => a + (n(obj(e["usage"]), "inputTokens") ?? 0), 0);
      if (ended !== want) bad.push(`message.end inputTokens ${ended} ≠ native ${want}`);
    } else if (want === 0 || got !== want) bad.push(`turn inputTokens ${got} ≠ native ${want}`);
  }
  if (fw === "adk") {
    // Gemini Live (a usageMetadata carrying responseTokenCount; draft.5): each
    // generation's usage folds thoughts into outputTokens, derives totalTokens,
    // and keeps Google's own total in totalTokensRaw where it differs. Summed
    // over the invoke, the per-turn usage equals the native reports' sums
    // exactly. A value check: the census transforms only prove presence, and
    // a derived total keeps the inclusion identity even when thoughts go missing.
    const reports = native.map((e) => obj(obj(e)?.["usageMetadata"])).filter((u): u is Obj => u !== undefined);
    if (reports.some((u) => n(u, "responseTokenCount") !== undefined)) {
      const nativeSum = (k: string) => reports.reduce((a, u) => a + (n(u, k) ?? 0), 0);
      const turnOfMessage = new Map<string, string>();
      for (const e of evs) if (e["type"] === "message.start" && typeof e["id"] === "string" && typeof e["turnId"] === "string") turnOfMessage.set(e["id"], e["turnId"]);
      // One usage bag per turn: the turn terminal's, else its message.end's
      // (an interrupted generation closes turn.abort, which carries none).
      const perTurn = new Map<string, Obj>();
      for (const e of evs) {
        const u = obj(e["usage"]);
        if (u === undefined) continue;
        if (e["type"] === "message.end" && typeof e["id"] === "string") {
          const t = turnOfMessage.get(e["id"]);
          if (t !== undefined && !perTurn.has(t)) perTurn.set(t, u);
        }
        if ((e["type"] === "turn.done" || e["type"] === "turn.error") && typeof e["turnId"] === "string") perTurn.set(e["turnId"], u);
      }
      const bags = [...perTurn.values()];
      const wireSum = (f: (u: Obj) => number | undefined) => bags.reduce((a, u) => a + (f(u) ?? 0), 0);
      const want = {
        inputTokens: nativeSum("promptTokenCount"),
        outputTokens: nativeSum("responseTokenCount") + nativeSum("thoughtsTokenCount"),
        reasoningTokens: nativeSum("thoughtsTokenCount"),
        providerTotal: nativeSum("totalTokenCount"),
      };
      const got = {
        inputTokens: wireSum((u) => n(u, "inputTokens")),
        outputTokens: wireSum((u) => n(u, "outputTokens")),
        reasoningTokens: wireSum((u) => n(u, "reasoningTokens")),
        providerTotal: wireSum((u) => n(u, "totalTokensRaw") ?? n(u, "totalTokens")),
      };
      if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`adk Live usage: per-turn sums ${JSON.stringify(got)} ≠ native sums ${JSON.stringify(want)}`);
    }
  }
  expect(bad).toEqual([]);
}

describe("replay CI gate — Claude seed corpus (machinery/snapshot self-consistency)", () => {
  for (const scn of CLAUDE_SEEDS) {
    describe(scn, () => {
      it("agjson deep-equals the committed claude.agjson.json snapshot", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "claude.native.json"));
        const expected = await readSnapshotForFramework(scn, "claude");
        expect(agjson).toEqual(expected);
      });

      it("census reports NO drops and NO new fields (the gate)", async () => {
        const { report } = await replayCassette(join(CORPUS_ROOT, scn, "claude.native.json"));
        expect(report.drops).toEqual([]);
        expect(report.newFields).toEqual([]);
      });

      it("usage obeys the draft.3 inclusion identity (input + output (+ toolUseInput) == total; reasoning <= output)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "claude.native.json"));
        assertUsageIdentity(agjson);
      });

      it("usage obeys the draft.5 inclusion rules (cache-inclusive inputTokens; the claude flags, costScope and exact native sums)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "claude.native.json"));
        const native = JSON.parse(await readFile(join(CORPUS_ROOT, scn, "claude.native.json"), "utf8")) as JsonValue[];
        assertUsageInclusion("claude", scn, agjson, native);
      });

      // A reference host's fold issue: a cassette can be snapshot-stable AND census-clean and still
      // be unusable by a real consumer: if the producer re-opens a message id
      // it already sealed, INV-MSG makes `reduce()` park (`needsResync`) and
      // every event after the park is discarded. `app-update-sonnet5` — a live
      // claude-sonnet-5 capture whose thinking and tool_use blocks arrive as
      // two frames of ONE message id — parked exactly this way, and no gate in
      // this repo noticed, because none of them ever FOLDED a cassette.
      it("folds through the normative Reducer WITHOUT parking, and never re-opens a sealed id (INV-MSG)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "claude.native.json"));
        const { reducer, reopened } = foldThroughReducer(agjson);
        expect(reopened).toEqual([]);
        expect(reducer.needsResync).toBe(false);
      });
    });
  }
});

describe("replay CI gate — OpenAI seed corpus (machinery/snapshot self-consistency)", () => {
  for (const scn of OPENAI_SEEDS) {
    describe(scn, () => {
      it("agjson deep-equals the committed openai.agjson.json snapshot", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "openai.native.json"));
        const expected = await readSnapshotForFramework(scn, "openai");
        expect(agjson).toEqual(expected);
      });

      it("census reports NO drops and NO new fields (the gate)", async () => {
        const { report } = await replayCassette(join(CORPUS_ROOT, scn, "openai.native.json"));
        expect(report.drops).toEqual([]);
        expect(report.newFields).toEqual([]);
      });

      it("usage obeys the draft.3 inclusion identity (input + output (+ toolUseInput) == total; reasoning <= output)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "openai.native.json"));
        assertUsageIdentity(agjson);
      });

      it("usage obeys the draft.5 inclusion rules (cache-inclusive inputTokens; the claude flags, costScope and exact native sums)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "openai.native.json"));
        const native = JSON.parse(await readFile(join(CORPUS_ROOT, scn, "openai.native.json"), "utf8")) as JsonValue[];
        assertUsageInclusion("openai", scn, agjson, native);
      });

      // The INV-MSG ride-along. The Claude facet's per-frame open/seal parked the
      // Reducer whenever one API message spanned multiple frames (a live
      // production incident — see the Claude suite's comment above). This is
      // the SAME class of check for the OpenAI facet's own cassettes: a
      // snapshot-stable, census-clean stream is worthless to a real consumer
      // if it re-opens a message id it already sealed. `echo-gpt55`/
      // `echo-gpt56`/`app-spec-structured-result` are REAL `@openai/agents`
      // captures (not hand-authored), so this pins the invariant against
      // genuine wire behavior, not just the seed machinery.
      it("folds through the normative Reducer WITHOUT parking, and never re-opens a sealed id (INV-MSG ride-along)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "openai.native.json"));
        const { reducer, reopened } = foldThroughReducer(agjson);
        expect(reopened).toEqual([]);
        expect(reducer.needsResync).toBe(false);
      });
    });
  }
});

describe("replay CI gate — ADK seed corpus (machinery/snapshot self-consistency)", () => {
  for (const scn of ADK_SEEDS) {
    describe(scn, () => {
      it("agjson deep-equals the committed adk.agjson.json snapshot", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "adk.native.json"));
        const expected = await readSnapshotForFramework(scn, "adk");
        expect(agjson).toEqual(expected);
      });

      it("census reports NO drops and NO new fields (the gate)", async () => {
        const { report } = await replayCassette(join(CORPUS_ROOT, scn, "adk.native.json"));
        expect(report.drops).toEqual([]);
        expect(report.newFields).toEqual([]);
      });

      it("usage obeys the draft.3 inclusion identity (input + output (+ toolUseInput) == total; reasoning <= output)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "adk.native.json"));
        assertUsageIdentity(agjson);
      });

      it("usage obeys the draft.5 inclusion rules (cache-inclusive inputTokens; the claude flags, costScope and exact native sums)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "adk.native.json"));
        const native = JSON.parse(await readFile(join(CORPUS_ROOT, scn, "adk.native.json"), "utf8")) as JsonValue[];
        assertUsageInclusion("adk", scn, agjson, native);
      });

      // The INV-MSG ride-along (see the OpenAI suite's comment above for the full
      // rationale). `echo-gemini35`/`echo-gemini36`/`multi-turn`/
      // `single-tool-call`/`text-only`/`tool-error`/`app-spec-gemini36` are
      // REAL `@google/adk` captures — this pins the same "sealed id never
      // re-opens" invariant against genuine ADK wire behavior.
      it("folds through the normative Reducer WITHOUT parking, and never re-opens a sealed id (INV-MSG ride-along)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "adk.native.json"));
        const { reducer, reopened } = foldThroughReducer(agjson);
        expect(reopened).toEqual([]);
        expect(reducer.needsResync).toBe(false);
      });
    });
  }
});

/**
 * Per-key replace (draft.4 §5): a `<framework>.session-state.json`
 * sidecar is the framework's OWN shared state, read back after the run (ADK's
 * session.state); it is ground truth, never replayed (FIXTURES.md). The
 * reference fold of the committed golden must hold that state less the
 * top-level entries spec §8.0 item 28 (b) omits from state.delta (rc.6, §10
 * item 38): a "temp:" key, a key under either ADK OAuth-flow prefix, a key ADK
 * reserves ("__adk_internal_" directly or after one leading "app:", "user:" or
 * "temp:"), and an entry that is or holds an ADK credential object. The
 * sidecar file stays as captured. The suite walks the corpus, so a new sidecar
 * is gated the day it is committed.
 */
const STATE_TEMP_PREFIX = "temp:";
const STATE_OAUTH_PREFIXES = ["adk_oauth_state:", "adk_oauth_credential:"];
const STATE_SCOPE_PREFIXES = ["app:", "user:", "temp:"];
const STATE_RESERVED_PREFIX = "__adk_internal_";
const CREDENTIAL_TYPES = new Set(["apiKey", "http", "oauth2", "openIdConnect", "serviceAccount"]);
const CREDENTIAL_MEMBERS = ["apiKey", "api_key", "http", "oauth2", "serviceAccount", "service_account", "resourceRef", "resource_ref"];

/** An ADK AuthCredential object, or a value holding one at any depth. */
function holdsCredential(v: JsonValue): boolean {
  if (Array.isArray(v)) return v.some(holdsCredential);
  if (v === null || typeof v !== "object") return false;
  const o = v as { readonly [k: string]: JsonValue };
  const typed = ["authType", "auth_type"].some((k) => typeof o[k] === "string" && CREDENTIAL_TYPES.has(o[k] as string));
  if (typed && CREDENTIAL_MEMBERS.some((m) => o[m] !== undefined && o[m] !== null)) return true;
  return Object.values(o).some(holdsCredential);
}

/** Whether §8.0 item 28 (b) omits the top-level state entry `key` → `value`. */
function omittedStateEntry(key: string, value: JsonValue): boolean {
  if (key.startsWith(STATE_TEMP_PREFIX) || STATE_OAUTH_PREFIXES.some((p) => key.startsWith(p))) return true;
  const scope = STATE_SCOPE_PREFIXES.find((p) => key.startsWith(p));
  if ((scope === undefined ? key : key.slice(scope.length)).startsWith(STATE_RESERVED_PREFIX)) return true;
  return holdsCredential(value);
}

/** The sidecar state less its omitted top-level entries, in key order. */
function stateLessOmitted(truth: JsonValue): JsonValue {
  if (truth === null || typeof truth !== "object" || Array.isArray(truth)) return truth;
  return Object.fromEntries(Object.entries(truth).filter(([k, v]) => !omittedStateEntry(k, v)));
}

describe("shared state — the reference fold equals the framework's own session state (session-state sidecars)", () => {
  it("the §8.0 item 28 (b) filter omits what the spec names and keeps everything else (control)", () => {
    const cred = { authType: "apiKey", apiKey: "k" };
    const truth = {
      "temp:t": 1, "adk_oauth_state:x": "s", "adk_oauth_credential:y": null, "__adk_internal_a": 1,
      "app:__adk_internal_b": 2, "user:__adk_internal_c": 3, "temp:__adk_internal_d": 4, "c": cred, "n": { deep: [cred] }, "snake": { auth_type: "apiKey", api_key: "k" },
      "keep": 1, "app:keep": true, "user:keep": "x", "app:user:__adk_internal_e": 5, "x__adk_internal_f": 6,
      "adk_oauth_state": 7, "typed": { authType: "apiKey" }, "snakeTyped": { auth_type: "apiKey", api_key: null },
    } as JsonValue;
    expect(stateLessOmitted(truth)).toEqual({
      "keep": 1, "app:keep": true, "user:keep": "x", "app:user:__adk_internal_e": 5, "x__adk_internal_f": 6,
      "adk_oauth_state": 7, "typed": { authType: "apiKey" }, "snakeTyped": { auth_type: "apiKey", api_key: null },
    });
  });

  it("every <framework>.session-state.json, less the entries §8.0 item 28 (b) omits, equals reduce(golden).state, and the fold does not park", async () => {
    const checked: string[] = [];
    for (const scn of (await readdir(CORPUS_ROOT)).sort()) {
      const sidecars = (await readdir(join(CORPUS_ROOT, scn)).catch(() => [] as string[])).filter((f) => f.endsWith(".session-state.json"));
      for (const f of sidecars) {
        const framework = f.slice(0, -".session-state.json".length);
        const truth = JSON.parse(await readFile(join(CORPUS_ROOT, scn, f), "utf8")) as JsonValue;
        const { reducer } = foldThroughReducer(await readSnapshotForFramework(scn, framework));
        expect({ where: `${scn}/${framework}`, needsResync: reducer.needsResync }).toEqual({ where: `${scn}/${framework}`, needsResync: false });
        expect({ where: `${scn}/${framework}`, state: reducer.result().state }).toEqual({ where: `${scn}/${framework}`, state: stateLessOmitted(truth) });
        checked.push(`${scn}/${framework}`);
      }
    }
    // Non-vacuity: the corpus's first sidecar (state-fold-gemini38, ADK) is checked.
    expect(checked).toContain("state-fold-gemini38/adk");
  });
});

describe("replay CI gate — Vercel seed corpus (machinery/snapshot self-consistency)", () => {
  for (const scn of VERCEL_SEEDS) {
    describe(scn, () => {
      it("agjson deep-equals the committed vercel.agjson.json snapshot", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "vercel.native.json"));
        const expected = await readSnapshotForFramework(scn, "vercel");
        expect(agjson).toEqual(expected);
      });

      it("census reports NO drops and NO new fields (the gate)", async () => {
        const { report } = await replayCassette(join(CORPUS_ROOT, scn, "vercel.native.json"));
        expect(report.drops).toEqual([]);
        expect(report.newFields).toEqual([]);
      });

      it("usage obeys the draft.3 inclusion identity (input + output (+ toolUseInput) == total; reasoning <= output)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "vercel.native.json"));
        assertUsageIdentity(agjson);
      });

      it("usage obeys the draft.5 inclusion rules (cache-inclusive inputTokens; the claude flags, costScope and exact native sums)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "vercel.native.json"));
        const native = JSON.parse(await readFile(join(CORPUS_ROOT, scn, "vercel.native.json"), "utf8")) as JsonValue[];
        assertUsageInclusion("vercel", scn, agjson, native);
      });

      // The INV-MSG ride-along, fourth facet: same INV-MSG fold gate as the
      // claude/openai/adk suites above, pinned before this facet's first
      // live consumer too (see foldThroughReducer's doc).
      it("folds through the normative Reducer WITHOUT parking, and never re-opens a sealed id (INV-MSG)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "vercel.native.json"));
        const { reducer, reopened } = foldThroughReducer(agjson);
        expect(reopened).toEqual([]);
        expect(reducer.needsResync).toBe(false);
      });
    });
  }
});

describe("replay CI gate — Pi seed corpus (machinery/snapshot self-consistency)", () => {
  for (const scn of PI_SEEDS) {
    describe(scn, () => {
      it("agjson deep-equals the committed pi.agjson.json snapshot", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "pi.native.json"));
        const expected = await readSnapshotForFramework(scn, "pi");
        expect(agjson).toEqual(expected);
      });

      it("census reports NO drops and NO new fields (the gate)", async () => {
        const { report } = await replayCassette(join(CORPUS_ROOT, scn, "pi.native.json"));
        expect(report.drops).toEqual([]);
        expect(report.newFields).toEqual([]);
      });

      it("usage obeys the draft.3 inclusion identity (input + output (+ toolUseInput) == total; reasoning <= output)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "pi.native.json"));
        assertUsageIdentity(agjson);
      });

      it("usage obeys the draft.5 inclusion rules (cache-inclusive inputTokens; the claude flags, costScope and exact native sums)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "pi.native.json"));
        const native = JSON.parse(await readFile(join(CORPUS_ROOT, scn, "pi.native.json"), "utf8")) as JsonValue[];
        assertUsageInclusion("pi", scn, agjson, native);
      });

      it("folds through the normative Reducer WITHOUT parking, and never re-opens a sealed id (INV-MSG)", async () => {
        const { agjson } = await replayCassette(join(CORPUS_ROOT, scn, "pi.native.json"));
        const { reducer, reopened } = foldThroughReducer(agjson);
        expect(reopened).toEqual([]);
        expect(reducer.needsResync).toBe(false);
      });
    });
  }
});

// ─── I4 cross-framework convergence gate ─────────────────────────────────────

/**
 * Convergence scenarios: corpus entries where claude.native.json,
 * openai.native.json AND adk.native.json capture the IDENTICAL task and are
 * expected to produce structurally-equivalent AgJSON under canonicalization.
 *
 * The existing `text-tool-turn` scenario now has all three framework cassettes
 * (a hand-authored `adk.native.json` was added) but they do NOT capture the identical task:
 * Claude's `text-tool-turn/claude.native.json` is a hand-authored
 * weather+subagent fixture (2 tool calls, a thinking block, a subagent turn) —
 * an entirely different scenario from OpenAI's REAL @openai/agents echo-task
 * capture (`text-tool-turn/openai.native.json`, byte-identical to
 * `convergence-echo/openai.native.json`) that the ADK fixture correctly
 * mirrors. This is a PRE-EXISTING divergence (claude's fixture predates any
 * convergence intent for this scenario — it exists solely as a
 * single-framework machinery/snapshot seed) — CONFIRMED empirically:
 * wiring `text-tool-turn` into this list throws
 * `assertConvergent`'s claude-vs-openai check on eventSequence/toolCalls/
 * textContent/toolResults before the ADK arm is even reached. The gate is
 * deliberately not weakened, nor the fixture tuned to dodge a genuine
 * mismatch, so `text-tool-turn` stays OUT of
 * CONVERGENCE_SCENARIOS — see the dedicated regression test below
 * ("text-tool-turn: claude vs openai — pre-existing task mismatch (BLOCKED,
 * not a fixture bug)") that pins the real divergence so it can't silently
 * regress into a false "converges" claim. Only `convergence-*` scenarios (and
 * any scenario future work makes genuinely task-identical across all three
 * cassettes) belong in this list.
 *
 * For scenarios that do NOT appear in this list (including single-framework seeds),
 * the I4 gate skips gracefully.
 */
const CONVERGENCE_SCENARIOS = ["convergence-echo"] as const;

/** Returns true when the file exists at the given path. */
async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("I4 cross-framework convergence gate", () => {
  // Also check all CLAUDE_SEEDS, OPENAI_SEEDS and ADK_SEEDS — if a
  // non-convergence scenario somehow acquires all three cassettes, it should
  // SKIP (not fail) via fileExists check.
  const allCorpusScenarios = [
    ...new Set([...CLAUDE_SEEDS, ...OPENAI_SEEDS, ...ADK_SEEDS, ...CONVERGENCE_SCENARIOS]),
  ];

  for (const scn of allCorpusScenarios) {
    const isConvergenceScenario = (CONVERGENCE_SCENARIOS as readonly string[]).includes(scn);

    it(`${scn}: ${isConvergenceScenario ? "asserts 3-way convergence" : "skips gracefully"}`, async () => {
      const claudePath = join(CORPUS_ROOT, scn, "claude.native.json");
      const openaiPath = join(CORPUS_ROOT, scn, "openai.native.json");
      const adkPath = join(CORPUS_ROOT, scn, "adk.native.json");

      const [hasClaude, hasOpenai, hasAdk] = await Promise.all([
        fileExists(claudePath),
        fileExists(openaiPath),
        fileExists(adkPath),
      ]);

      if (!isConvergenceScenario || !hasClaude || !hasOpenai || !hasAdk) {
        console.log(
          `I4 gate: skipping ${scn} (conv=${isConvergenceScenario}, claude=${hasClaude}, openai=${hasOpenai}, adk=${hasAdk})`,
        );
        return;
      }

      const [claude, openai, adk] = await Promise.all([
        replayCassette(claudePath, "claude"),
        replayCassette(openaiPath, "openai"),
        replayCassette(adkPath, "adk"),
      ]);

      // Census gate: previously this test replayed all three
      // cassettes and used ONLY `.agjson`, silently discarding `.report` —
      // a computed-then-thrown-away census. Assert each framework's census
      // is clean (post-triage) exactly like the seed-corpus suites above,
      // so the I4 leg cannot go green while masking a real per-framework drop.
      for (const [fw, { report }] of [
        ["claude", claude],
        ["openai", openai],
        ["adk", adk],
      ] as const) {
        expect(report.drops, `${scn}/${fw}: census drops`).toEqual([]);
        expect(report.newFields, `${scn}/${fw}: census newFields`).toEqual([]);
      }

      const c = canonicalizeAgjson(claude.agjson);
      const o = canonicalizeAgjson(openai.agjson);
      const k = canonicalizeAgjson(adk.agjson);

      assertConvergent(c, o, { scenario: scn, fw1: "claude", fw2: "openai" });
      assertConvergent(c, k, { scenario: scn, fw1: "claude", fw2: "adk" });
      assertConvergent(o, k, { scenario: scn, fw1: "openai", fw2: "adk" });
      expect(true).toBe(true);
    });
  }
});

// ─── ADK non-vacuity guard ────────────────────────────────────────────────────
// A deliberately-divergent ADK canonical MUST throw — proves the ADK arm is
// actually compared (not silently skipped) by the 3-way gate.

it("convergence-echo: ADK divergence is detected (non-vacuity)", async () => {
  const claude = await replayCassette(
    join(CORPUS_ROOT, "convergence-echo", "claude.native.json"),
    "claude",
  );
  const c = canonicalizeAgjson(claude.agjson);
  const tampered = { ...c, textContent: ["TAMPERED"] };
  expect(() =>
    assertConvergent(c, tampered, { scenario: "convergence-echo", fw1: "claude", fw2: "adk" }),
  ).toThrow(/textContent mismatch/);
});

// ─── text-tool-turn: pre-existing claude/openai task mismatch ───
//
// `corpus/text-tool-turn/adk.native.json` is a hand-authored ADK
// fixture producing the SAME echo task `text-tool-turn/openai.native.json`
// already captures (mirroring `convergence-echo/adk.native.json`'s event
// grammar). Wiring `text-tool-turn` into CONVERGENCE_SCENARIOS to make it a
// 3-way check was investigated and found BLOCKED: `text-tool-turn/
// claude.native.json` is a DIFFERENT, pre-existing hand-authored fixture
// (weather+subagent: 2 tool calls, a thinking block, a subagent turn) that
// predates any convergence intent for this scenario — it exists solely as
// Claude's own single-framework machinery/snapshot seed (see CLAUDE_SEEDS
// above). This is a REAL semantic divergence, not a bug in the new ADK
// fixture (which converges cleanly with the OpenAI echo task — see the
// assertion below). The gate is NOT weakened
// and the fixture is NOT tuned to dodge the mismatch; this test PINS the
// divergence so a future accidental CONVERGENCE_SCENARIOS addition fails
// loudly with a clear pointer back to this comment instead of silently
// asserting a false "converges".
it("text-tool-turn: claude vs openai — pre-existing task mismatch (BLOCKED, not a fixture bug)", async () => {
  const [claude, openai, adk] = await Promise.all([
    replayCassette(join(CORPUS_ROOT, "text-tool-turn", "claude.native.json"), "claude"),
    replayCassette(join(CORPUS_ROOT, "text-tool-turn", "openai.native.json"), "openai"),
    replayCassette(join(CORPUS_ROOT, "text-tool-turn", "adk.native.json"), "adk"),
  ]);
  const c = canonicalizeAgjson(claude.agjson);
  const o = canonicalizeAgjson(openai.agjson);
  const k = canonicalizeAgjson(adk.agjson);

  // claude (weather+subagent) vs openai (echo) — REAL divergence, pre-existing.
  expect(() =>
    assertConvergent(c, o, { scenario: "text-tool-turn", fw1: "claude", fw2: "openai" }),
  ).toThrow(/toolCalls\.length mismatch|textContent mismatch/);

  // The new ADK fixture is NOT the source of the divergence: it converges
  // cleanly with openai's echo task (the task it was authored to match).
  expect(() =>
    assertConvergent(o, k, { scenario: "text-tool-turn", fw1: "openai", fw2: "adk" }),
  ).not.toThrow();

  // ...and correspondingly diverges from claude's DIFFERENT weather+subagent
  // task, for the exact same pre-existing reason as claude-vs-openai above.
  expect(() =>
    assertConvergent(c, k, { scenario: "text-tool-turn", fw1: "claude", fw2: "adk" }),
  ).toThrow(/toolCalls\.length mismatch|textContent mismatch/);
});

// INV-OWNER: a message lands on its turn's thread. The hand-authored text-tool-turn
// claude fixture carries one session_id on every frame, subagent frames included, as
// the CLI does (it stamps the session's one id on top and subagent frames alike: the
// live corpus/subagent-fg-sonnet5, subagent-bg-sonnet5 and subagent-fail-sonnet5
// captures each carry one session_id, their subagent frames included). The facet's
// threadId here is that session_id: no host threadId is passed, so this states the
// fixture, not every host.
it("text-tool-turn (claude): every folded message sits on its turn's thread, the subagent's included", async () => {
  const { agjson } = await replayCassette(join(CORPUS_ROOT, "text-tool-turn", "claude.native.json"), "claude");
  const r = new Reducer();
  for (const e of agjson) r.push(AgEvent.parse(e));
  expect(r.needsResync).toBe(false);
  const { messages, turns } = r.result();
  const threadOf = new Map(turns.map((t) => [t.turnId, t.threadId]));
  const nested = turns.filter((t) => t.parentTurnId !== undefined);
  expect(nested.length).toBeGreaterThan(0); // non-vacuity: the subagent turn is in the fold
  expect(messages.some((m) => nested.some((t) => t.turnId === m.turnId))).toBe(true);
  const off = messages.filter((m) => m.turnId !== undefined && threadOf.has(m.turnId) && m.threadId !== threadOf.get(m.turnId));
  expect(off.map((m) => `${m.id} on ${m.threadId}, turn ${m.turnId} on ${threadOf.get(m.turnId!)}`)).toEqual([]);
  expect(messages.every((m) => m.turnId === undefined || threadOf.has(m.turnId))).toBe(true);
});

/**
 * SURFACE GUARD (2026-09-23, cohort 0.6.3). A seed that exists for ONE wire
 * surface must still carry that surface after a refresh. Replay alone cannot see
 * this: a refreshed cassette is always self-consistent, so a refresh that happens
 * to land a run without the surface stays green while the coverage silently
 * disappears. That happened: the 0.6.2 refresh of partials-fable51 landed a
 * thinking-free run and deleted the corpus's only live streamed-thinking evidence,
 * and a 0.6.3 refresh of app-update-fable51 would have deleted the only live
 * narration evidence the same way. Each entry names the seed, the surface, and a
 * predicate over the NATIVE cassette.
 */
const SURFACE_GUARDS: ReadonlyArray<{
  scenario: string;
  framework: string;
  surface: string;
  count: (native: JsonValue[]) => number;
}> = [
  {
    scenario: "multi-result-sonnet5",
    framework: "claude",
    surface: "a SECOND result frame in the same invoke (the multi-result evidence)",
    count: (n) =>
      n.filter((f) => f !== null && typeof f === "object" && !Array.isArray(f) && f["type"] === "result").length - 1,
  },
  {
    scenario: "partials-uuid-sonnet5",
    framework: "claude",
    surface: "a stream_event message_start stamped with user_message_uuid (the streamed client-correlation evidence)",
    count: (n) =>
      n.filter((f) => {
        if (f === null || typeof f !== "object" || Array.isArray(f) || f["type"] !== "stream_event") return false;
        const ev = f["event"];
        return ev !== null && typeof ev === "object" && !Array.isArray(ev) && ev["type"] === "message_start" && typeof f["user_message_uuid"] === "string";
      }).length,
  },
  {
    scenario: "thinking-fable51",
    framework: "claude",
    surface: "stream_event thinking_delta WITH summary text",
    count: (n) =>
      n.filter((f) => {
        if (f === null || typeof f !== "object" || Array.isArray(f) || f["type"] !== "stream_event") return false;
        const ev = f["event"];
        if (ev === null || typeof ev !== "object" || Array.isArray(ev)) return false;
        const d = ev["delta"];
        if (d === null || typeof d !== "object" || Array.isArray(d)) return false;
        return d["type"] === "thinking_delta" && typeof d["thinking"] === "string" && d["thinking"].length > 0;
      }).length,
  },
  {
    scenario: "thinking-fable51",
    framework: "claude",
    surface: "stream_event signature_delta",
    count: (n) =>
      n.filter((f) => {
        if (f === null || typeof f !== "object" || Array.isArray(f) || f["type"] !== "stream_event") return false;
        const ev = f["event"];
        if (ev === null || typeof ev !== "object" || Array.isArray(ev)) return false;
        const d = ev["delta"];
        return d !== null && typeof d === "object" && !Array.isArray(d) && d["type"] === "signature_delta";
      }).length,
  },
  {
    scenario: "app-update-fable51",
    framework: "claude",
    surface: "assistant narration_block_indexes",
    // Non-empty: a refresh landing narration_block_indexes: [] or null must fail.
    count: (n) =>
      n.filter((f) => {
        if (f === null || typeof f !== "object" || Array.isArray(f)) return false;
        const v = f["narration_block_indexes"];
        return Array.isArray(v) && v.length > 0;
      }).length,
  },
  {
    scenario: "thinking-gemini38",
    framework: "adk",
    surface: "Gemini thought:true parts",
    count: (n) => JSON.stringify(n).split('"thought":true').length - 1,
  },
  {
    scenario: "tool-error-gemini38",
    framework: "adk",
    surface: "an MCP isError:true function response (the clean error path)",
    count: (n) => JSON.stringify(n).split('\\"isError\\":true').length - 1 + (JSON.stringify(n).split('"isError":true').length - 1),
  },
  {
    scenario: "commentary-gpt6sol",
    framework: "openai",
    surface: 'a live phase:"commentary" message (the gated evidence for the draft.4 phase field)',
    count: (n) => JSON.stringify(n).split('"phase":"commentary"').length - 1,
  },
  {
    scenario: "echo-gpt6sol",
    framework: "openai",
    surface: "a reasoning item (the only openai seed that reasons; late-reasoning evidence)",
    count: (n) => JSON.stringify(n).split('"type":"reasoning"').length - 1,
  },
  {
    scenario: "app-spec-structured-result",
    framework: "openai",
    surface: "item.customData.structuredContent (the only live proof of that channel)",
    count: (n) => JSON.stringify(n).split('"customData":{"structuredContent"').length - 1,
  },
  {
    scenario: "parallel-partials-sonnet5",
    framework: "claude",
    surface: "a tool_result landing while another call's input is still streaming",
    count: (n) => midStreamResults(n).length,
  },
  {
    scenario: "parallel-partials-thinking-sonnet5",
    framework: "claude",
    surface: "a tool_result landing while another call's input is still streaming, after a thinking block",
    count: (n) =>
      JSON.stringify(n).includes('"content_block":{"type":"thinking"') ? midStreamResults(n).length : 0,
  },
  {
    scenario: "parallel-sonnet5",
    framework: "claude",
    surface: "a tool_result between two tool_use frames of one message id (partials off)",
    count: (n) => resultsBetweenFramesOfOneMessage(n),
  },
];

describe("surface guard — a seed keeps the surface it exists for", () => {
  for (const g of SURFACE_GUARDS) {
    it(`${g.scenario}/${g.framework} still carries ${g.surface}`, async () => {
      const raw: unknown = JSON.parse(await readFile(join(CORPUS_ROOT, g.scenario, `${g.framework}.native.json`), "utf8"));
      expect(Array.isArray(raw)).toBe(true);
      const native = raw as JsonValue[];
      expect(g.count(native), `${g.scenario} lost its reason to exist: no ${g.surface}. Re-capture until a run carries it, or hold the previous cassette.`).toBeGreaterThan(0);
    });
  }
});

// ─── Streamed tool execution (partials × parallel calls) ─────────────────────

type NativeRecord = { [key: string]: JsonValue };
function isRecord(v: JsonValue | undefined): v is NativeRecord {
  return v !== null && v !== undefined && typeof v === "object" && !Array.isArray(v);
}

/** Each top-level tool_result that lands while another tool call's input is still streaming. */
function midStreamResults(native: JsonValue[]): Array<{ result: string; streaming: string[] }> {
  const out: Array<{ result: string; streaming: string[] }> = [];
  const open = new Map<number, string>();
  for (const f of native) {
    if (!isRecord(f) || f["parent_tool_use_id"] !== null) continue;
    if (f["type"] === "stream_event") {
      const ev = f["event"];
      if (!isRecord(ev)) continue;
      const block = ev["content_block"];
      if (ev["type"] === "content_block_start" && isRecord(block) && block["type"] === "tool_use" && typeof ev["index"] === "number" && typeof block["id"] === "string") {
        open.set(ev["index"], block["id"]);
      } else if (ev["type"] === "content_block_stop" && typeof ev["index"] === "number") {
        open.delete(ev["index"]);
      } else if (ev["type"] === "message_stop") {
        open.clear();
      }
    } else if (f["type"] === "user" && open.size > 0) {
      const msg = f["message"];
      const content = isRecord(msg) ? msg["content"] : undefined;
      if (!Array.isArray(content)) continue;
      const streaming = [...open.values()];
      for (const b of content) {
        if (isRecord(b) && b["type"] === "tool_result" && typeof b["tool_use_id"] === "string" && !streaming.includes(b["tool_use_id"])) {
          out.push({ result: b["tool_use_id"], streaming });
        }
      }
    }
  }
  return out;
}

/** Top-level tool_result frames that sit between two assistant frames of the same message id. */
function resultsBetweenFramesOfOneMessage(native: JsonValue[]): number {
  let count = 0;
  let lastAssistantId: string | undefined;
  let resultsSince = 0;
  for (const f of native) {
    if (!isRecord(f) || f["parent_tool_use_id"] !== null) continue;
    if (f["type"] === "assistant" && isRecord(f["message"]) && typeof f["message"]["id"] === "string") {
      if (f["message"]["id"] === lastAssistantId) count += resultsSince;
      lastAssistantId = f["message"]["id"];
      resultsSince = 0;
    } else if (f["type"] === "user" && isRecord(f["message"]) && Array.isArray(f["message"]["content"])) {
      resultsSince += f["message"]["content"].filter((b) => isRecord(b) && b["type"] === "tool_result").length;
    }
  }
  return count;
}

/** The input of every top-level tool_use in the cassette's complete assistant frames, by call id. */
function frameToolInputs(native: JsonValue[]): Map<string, JsonValue> {
  const inputs = new Map<string, JsonValue>();
  for (const f of native) {
    if (!isRecord(f) || f["type"] !== "assistant" || f["parent_tool_use_id"] !== null || !isRecord(f["message"])) continue;
    const content = f["message"]["content"];
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (isRecord(b) && b["type"] === "tool_use" && typeof b["id"] === "string") inputs.set(b["id"], b["input"] ?? null);
    }
  }
  return inputs;
}

/** One tool.start per call, and one tool.args.assembled per call carrying the call's complete-frame input. */
function expectOneStartAndCompleteInput(events: NativeRecord[], native: JsonValue[]): void {
  const starts = new Map<string, number>();
  for (const e of events) {
    if (e["type"] === "tool.start" && typeof e["toolCallId"] === "string") starts.set(e["toolCallId"], (starts.get(e["toolCallId"]) ?? 0) + 1);
  }
  expect(starts.size, "the cassette's calls").toBeGreaterThanOrEqual(2);
  expect([...starts].filter(([, n]) => n !== 1), "calls with more than one tool.start").toEqual([]);
  const inputs = frameToolInputs(native);
  for (const id of starts.keys()) {
    const assembled = events.filter((e) => e["type"] === "tool.args.assembled" && e["toolCallId"] === id);
    expect(assembled.length, `${id}: tool.args.assembled count`).toBe(1);
    expect(assembled[0]?.["input"], `${id}: the assembled input is the call's complete input`).toEqual(inputs.get(id));
  }
}

// With partial messages on, the CLI runs a tool as soon as its tool_use block
// completes, so a parallel call's tool_result can land while the next call's
// input is still streaming. The producer keeps the streaming message whole:
// one tool.start per call, each assembled input is the call's complete input,
// no streamed delta falls back to a raw ext carry, one assistant message holds
// every parallel call, and the early result lands in its own `<id>:result`
// message before that assistant message ends. Until this was fixed, the early
// result sealed the streaming message: the late call's input was assembled
// from its first delta only, and its complete frame re-opened a `:cont:` copy
// with a second tool.start, where every reducer from core 0.7.0 on parked.
describe("streamed tool execution — a tool_result landing mid-stream keeps the streaming message whole", () => {
  for (const scn of ["parallel-partials-sonnet5", "parallel-partials-thinking-sonnet5"] as const) {
    it(`${scn}: one start and a complete input per call, no demoted deltas, the early result before the message ends, no park`, async () => {
      const nativePath = join(CORPUS_ROOT, scn, "claude.native.json");
      const native = JSON.parse(await readFile(nativePath, "utf8")) as JsonValue[];
      const early = midStreamResults(native);
      expect(early.length, `${scn} no longer carries a mid-stream tool_result`).toBeGreaterThan(0);
      const { agjson } = await replayCassette(nativePath);
      const events = agjson.filter(isRecord);
      expectOneStartAndCompleteInput(events, native);
      const demoted = events.filter((e) => {
        const frame = e["frame"];
        if (e["type"] !== "ext.anthropic.frame" || !isRecord(frame) || frame["type"] !== "stream_event") return false;
        const ev = frame["event"];
        return isRecord(ev) && ev["type"] === "content_block_delta";
      });
      expect(demoted.length, "streamed deltas carried as ext.anthropic.frame").toBe(0);
      expect(
        events.filter((e) => e["type"] === "message.start" && typeof e["id"] === "string" && e["id"].includes(":cont:")).map((e) => e["id"]),
        "continuation copies of the streaming message",
      ).toEqual([]);
      for (const { result, streaming } of early) {
        const done = events.find((e) => e["type"] === "tool.done" && e["toolCallId"] === result);
        expect(done?.["messageId"], `${result}: the early result's message`).toBe(`${result}:result`);
        for (const id of streaming) {
          const start = events.find((e) => e["type"] === "tool.start" && e["toolCallId"] === id);
          const end = events.find((e) => e["type"] === "message.end" && e["id"] === start?.["messageId"]);
          const doneSeq = done?.["seq"];
          const endSeq = end?.["seq"];
          expect(typeof doneSeq === "number" && typeof endSeq === "number" && doneSeq < endSeq, `${result}'s result lands before ${String(start?.["messageId"])} ends`).toBe(true);
        }
      }
      expect(foldThroughReducer(agjson).reducer.needsResync).toBe(false);
    });
  }

  // The partials-off leg of the axis: the same two calls arrive as complete
  // frames with the first result between them. Pinned: one start and a complete
  // input per call, and no park. How the two frames group into messages is the
  // golden's to pin, not this leg's.
  it("parallel-sonnet5 (partials off): one start and a complete input per call, no park", async () => {
    const nativePath = join(CORPUS_ROOT, "parallel-sonnet5", "claude.native.json");
    const native = JSON.parse(await readFile(nativePath, "utf8")) as JsonValue[];
    expect(resultsBetweenFramesOfOneMessage(native)).toBeGreaterThan(0);
    const { agjson } = await replayCassette(nativePath);
    expectOneStartAndCompleteInput(agjson.filter(isRecord), native);
    expect(foldThroughReducer(agjson).reducer.needsResync).toBe(false);
  });
});
