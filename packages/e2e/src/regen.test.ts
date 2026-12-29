/**
 * regen.test.ts — deterministic snapshot regenerator (introduced
 * because an engine fix legitimately drifts a committed golden snapshot — see
 * the body of the commit that added this file for the drift analysis).
 *
 * NOT part of the CI gate — runs only with REGEN=1, replays the committed
 * native cassette through the CURRENT normalizer, and rewrites the agjson +
 * coverage snapshots. Native cassettes are never touched.
 *
 *   REGEN=1 npx vitest run --root sdks/typescript packages/e2e/src/regen.test.ts
 *
 * `scenarios` lists ONLY the {scenario, framework} pairs whose committed
 * snapshot actually drifted for the change being landed — never a blanket
 * regen of the whole corpus. Extend this list per-task as later tasks in the
 * Wave 1 sequence cause further (verified-legitimate) drift.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { replayCassette } from "./replay.js";

const scenarios: Array<{ scenario: string; framework: "claude" | "openai" | "adk" | "vercel" | "pi" }> = [
  { scenario: "text-tool-turn", framework: "claude" },
  // 2026-09-23 (claude facet change B, per-turn turnIds): complete-result's turnId moves
  // (turn_<session> → turn_<its result uuid>); it was never on this list.
  { scenario: "complete-result", framework: "claude" },
  // 2026-09-23: the multi-result seed, enrolled at capture time (capture-time
  // coverage.json is computed against EMPTY guard maps).
  { scenario: "multi-result-sonnet5", framework: "claude" },
  // Deferred round-close (message.end + turn.done past a late
  // tool.done) reorders this scenario's tool-turn round — see
  // or-responses-regression.test.ts and index.test.ts (the "defer turn.done past pending tool results" describe block)
  // for the INV-MSG rationale. Verified: the ONLY delta is the close-reordering
  // (tool.done now precedes message.end/turn.done); no field additions/drops.
  { scenario: "text-tool-turn", framework: "openai" },
  // INV-FLUSH turn closure. This 2-message seed
  // (assistant tool-call + user tool-result) never delivers a terminal
  // `result` message — a genuinely truncated stream. flush() now truthfully
  // closes the still-open turn with `turn.abort{stream-truncated}` instead of
  // silently no-op'ing. Verified: the ONLY delta is the appended trailing
  // turn.abort event; no field additions/drops on the existing 9 events.
  { scenario: "app-spec", framework: "claude" },
  // The ADK facet's census was never measured before — this is
  // the FIRST-EVER regen of an ADK snapshot pair. See replay.test.ts's ADK
  // seed suite for the drop/newField triage.
  { scenario: "convergence-echo", framework: "adk" },
  // convergence-echo previously had NO claude/openai
  // agjson+coverage snapshot of its own — the vacuity-holed I4 assert was
  // its sole gate. FIRST-EVER regen of these two pairs; the census came out
  // clean for both (no new triage needed).
  { scenario: "convergence-echo", framework: "claude" },
  { scenario: "convergence-echo", framework: "openai" },
  // FIRST-EVER regen of the hand-authored
  // text-tool-turn/adk.native.json fixture (mirrors convergence-echo's
  // event grammar for the SAME echo task text-tool-turn/openai.native.json
  // already captures — see replay.test.ts's text-tool-turn block for why
  // text-tool-turn is NOT added to CONVERGENCE_SCENARIOS).
  { scenario: "text-tool-turn", framework: "adk" },
  // The 2026-07-03 model-release capture run: FIRST-EVER regen of the new
  // live-model seed cassettes. The corpus triple `pnpm e2e:capture` writes at
  // capture time computes `coverage.json` against EMPTY guard maps (capture.ts's
  // runCapture inline census — it never loads transforms.json/known-acceptable-
  // drops.json/field-registry.json), so the committed coverage.json needs this
  // regen pass to reflect the REAL guard-filtered census (the one replay.test.ts's
  // CI gate actually asserts against). echo-gpt55/openai's agjson.json ALSO needs
  // regenerating for a second reason: it was captured before the fix for
  // toolOutputToAgBlocks's missing "input_text" arm — the
  // committed capture-time agjson had `tool.done.content: []` (the tool result
  // text silently dropped); this regen re-normalizes the SAME native.json through
  // the FIXED facet.
  { scenario: "echo-sonnet5", framework: "claude" },
  { scenario: "echo-gpt55", framework: "openai" },
  // The 2026-07-03 follow-up capture (structuredContent under 0.12.0 fix): FIRST
  // live capture of a structuredContent-bearing MCP tool (render_card,
  // app-spec-structured-result) against gpt-5.5 / agents-core 0.12.0, proving
  // the customDataExtractor + extractStructuredContent fix end-to-end. Same
  // empty-guard-maps reason as echo-sonnet5/echo-gpt55 above — the committed
  // coverage.json needs this regen pass to reflect the real guard-filtered
  // census (drops===[], newFields===[] after triage — see known-acceptable-
  // drops.json/transforms.json/field-registry.json additions in the same commit).
  { scenario: "app-spec-structured-result", framework: "openai" },
  // The 2026-07-13 model-release capture run (gpt-5.6 + official @google/adk):
  // FIRST-EVER regen of the two new live seeds. Same empty-guard-maps reason
  // as echo-sonnet5/echo-gpt55 above. echo-gemini35/adk's agjson.json ALSO
  // needs regenerating for a second reason: it was captured before the
  // per-turn usage-summation fix that landed with that run (the census
  // caught the tool round's usageMetadata — incl. thoughtsTokenCount 125 —
  // vanishing from turn.done; the regen re-normalizes the SAME native.json
  // through the fixed facet).
  { scenario: "echo-gpt56", framework: "openai" },
  { scenario: "echo-gemini35", framework: "adk" },
  // Mirror reconciliation (2026-07-13): four live @google/adk 1.3.0 cassettes
  // captured 2026-07-08 directly on the public mirror (parallel migration,
  // never subtree-pulled). native+provenance adopted verbatim; these regen
  // targets produce their agjson/coverage through the CURRENT facet (per-turn
  // usage summation) + current guard files — the mirror's derived copies were
  // deliberately not adopted.
  { scenario: "multi-turn", framework: "adk" },
  { scenario: "single-tool-call", framework: "adk" },
  { scenario: "text-only", framework: "adk" },
  { scenario: "tool-error", framework: "adk" },
  { scenario: "hosted-web-search-gpt61sol", framework: "openai" },
  { scenario: "sse-text-tool-gemini38", framework: "adk" },
  { scenario: "sse-text-tool-outputkey-gemini38", framework: "adk" },
  { scenario: "google-search-gemini38", framework: "adk" },
  { scenario: "google-search-sse-gemini38", framework: "adk" },
  // 2026-07-25 (workspace#2 + seed-enrollment repair): the two new live
  // captures plus the two previously-unenrolled seeds. Same empty-guard-maps
  // reason as echo-sonnet5 above. app-spec-gemini36/adk's agjson.json ALSO
  // needs regenerating for a second reason: it was captured before the
  // MCP-Apps sibling carry landed (functionResponseToToolDoneFields — the
  // census caught structuredContent/_meta.ui.resourceUri vanishing from
  // tool.done; the regen re-normalizes the SAME native.json through the
  // fixed facet).
  // A reference host's fold issue (2026-07-29) — SECOND regen of this pair. The claude facet now
  // coalesces the per-id message lifecycle: this cassette's thinking block and
  // tool_use block are two frames of ONE message id, and the old per-frame
  // open/seal RE-OPENED an id `reduce()` had already sealed (INV-MSG), parking
  // the fold at the turn's first tool.start. Verified drift — three deltas and
  // nothing else: (1) the spurious `message.end`+`message.start` pair (old seq
  // 6/7) is GONE, one pair per id now; (2) the surviving `message.end` keeps
  // the message-level usage verbatim; (3) `tool.start.index` 0→1 — the
  // tool_use block's TRUE index within the API message (frame-local indices
  // used to restart at 0 per frame). Every later seq shifts by 2. No field
  // additions/drops: coverage.json is byte-unchanged.
  { scenario: "app-update-sonnet5", framework: "claude" },
  { scenario: "app-spec-gemini36", framework: "adk" },
  { scenario: "echo-gemini36", framework: "adk" },
  // 2026-08-19 (workspace#14): the gemini-3.7-flash validation trio, enrolled
  // at capture time so the recorded agjson stays pinned to the current facet
  // (fresh captures — regen is a no-op today; the gate matters for the NEXT
  // facet change).
  { scenario: "echo-gemini37", framework: "adk" },
  { scenario: "app-spec-gemini37", framework: "adk" },
  { scenario: "thinking-gemini37", framework: "adk" },
  { scenario: "echo-gpt56", framework: "vercel" },
  // workspace#7 (2026-08-07): FIRST-EVER regen of the stream_event partials
  // seed. Same empty-guard-maps reason as echo-sonnet5 above. The agjson ALSO
  // needs regenerating for a second reason: it was captured before the
  // message_stop-after-seal no-op landed (the live wire delivers the tool
  // round's tool_result BEFORE that message's own message_stop, so the
  // capture-time normalizer carried the already-sealed stop as a spurious
  // ext.anthropic.frame; the regen re-normalizes the SAME native.json through
  // the fixed facet).
  { scenario: "partials-sonnet5", framework: "claude" },
  // 2026-09-02 (cohort 0.5.4): the claude-fable-5-1 seed trio, enrolled at
  // capture time (same empty-guard-maps reason as echo-sonnet5 above — the
  // capture-time coverage.json must be recomputed against the real guards).
  { scenario: "echo-fable51", framework: "claude" },
  { scenario: "partials-fable51", framework: "claude" },
  { scenario: "app-update-fable51", framework: "claude" },
  // 2026-09-02 (cohort 0.6.0, spec draft.3): reasoning-inclusive outputTokens.
  // The adk facet now folds Gemini's sibling thoughtsTokenCount into
  // turn.done.usage.outputTokens; the ONLY delta on every adk golden with
  // thoughts is that one number (+= reasoningTokens). The gemini36/37 pairs
  // above already cover five of the ten affected seeds; these are the rest.
  { scenario: "echo-gemini35", framework: "adk" },
  { scenario: "multi-turn", framework: "adk" },
  { scenario: "single-tool-call", framework: "adk" },
  { scenario: "text-only", framework: "adk" },
  { scenario: "tool-error", framework: "adk" },
  // 2026-09-05 (cohort 0.6.1): new seeds enrolled at capture time (same
  // empty-guard-maps reason as echo-sonnet5 above).
  { scenario: "echo-gemini38", framework: "adk" },
  { scenario: "app-spec-gemini38", framework: "adk" },
  { scenario: "thinking-gemini38", framework: "adk" },
  { scenario: "echo-gpt6astra", framework: "vercel" },
  { scenario: "echo-gpt6astra", framework: "openai" },
  // 2026-09-23 (cohort 0.6.3): new seeds enrolled at capture time.
  { scenario: "thinking-fable51", framework: "claude" },
  { scenario: "echo-opus55", framework: "claude" },
  { scenario: "partials-opus55", framework: "claude" },
  { scenario: "app-update-opus55", framework: "claude" },
  { scenario: "echo-opus5", framework: "claude" },
  { scenario: "tool-error-gemini38", framework: "adk" },
  { scenario: "echo-gpt6sol", framework: "openai" },
  { scenario: "echo-gpt6luna", framework: "openai" },
  { scenario: "echo-gpt6sol", framework: "vercel" },
  { scenario: "echo-gpt6luna", framework: "vercel" },
  // 2026-09-23: the gated commentary seed, enrolled at capture time
  // (capture-time coverage.json is computed against EMPTY guard maps).
  { scenario: "commentary-gpt6sol", framework: "openai" },
  // 2026-09-23 (the ADK workflow plane): the live ADK workflow seeds, enrolled at
  // capture time (capture-time coverage.json is computed against EMPTY guard maps).
  { scenario: "workflow-complete-gemini38", framework: "adk" },
  { scenario: "workflow-pause-gemini38", framework: "adk" },
  // 2026-09-23: the first error seed, enrolled at capture time.
  { scenario: "api-error-auth", framework: "claude" },
  { scenario: "limit-turns-haiku55", framework: "claude" },
  { scenario: "limit-budget-haiku55", framework: "claude" },
  { scenario: "background-command-fails-haiku55", framework: "claude" },
  // 2026-09-23 (R&D candidate 20): the deferred-tool legs, enrolled at capture time.
  { scenario: "defer-tool-sonnet5", framework: "claude" },
  { scenario: "defer-tool-sonnet5-resume-allow", framework: "claude" },
  { scenario: "defer-tool-sonnet5-resume-deny", framework: "claude" },
  // 2026-09-23 (an exploratory capture): the resource_link seed, enrolled at capture time.
  { scenario: "resource-link-sonnet5", framework: "claude" },
  { scenario: "resource-link-gemini38", framework: "adk" },
  { scenario: "resource-link-gpt6sol", framework: "openai" },
  // 2026-09-23: the vercel parallel-tools seed, enrolled at capture time.
  { scenario: "parallel-tools-gpt6sol", framework: "vercel" },
  // 2026-09-23 (an exploratory capture): the Opus 5.5 narration seed, enrolled at capture time.
  { scenario: "narration-opus55", framework: "claude" },
  // 2026-09-23 (a spec-candidate review's decision): the unavailable resume leg, unenrolled (coverage kept honest).
  { scenario: "defer-tool-sonnet5-resume-unavailable", framework: "claude" },
  // 2026-09-24: the ADK shared-state fold seed, enrolled at capture time.
  { scenario: "state-fold-gemini38", framework: "adk" },
  // 2026-10-15 (model-release sweep): the Gemini 4 Argon echo seed, enrolled at capture time.
  { scenario: "echo-gemini4argon", framework: "adk" },
  // 2026-09-24 (fold/flush Q2 evidence): the openai tool-approval legs.
  // Leg 1's capture-time coverage was computed against empty guard maps
  // (coverage kept honest); the two resume goldens are generated from their
  // captured natives on the openai facet's resume-turn fix (643e322, c20 A.6).
  // Regenerated on O1 (leg 1's close → paused) and enrolled in OPENAI_SEEDS.
  { scenario: "approval-tool-gpt6sol", framework: "openai" },
  { scenario: "approval-tool-gpt6sol-resume-approve", framework: "openai" },
  { scenario: "approval-tool-gpt6sol-resume-reject", framework: "openai" },
  // 2026-09-24 (nested-turn capture ask): the first live OpenAI handoff,
  // enrolled on the openai facet's handoff close (b5d8a98). The capture ran through
  // the held openaiHandoff knob; replay needs only the committed native.
  { scenario: "handoff-gpt6sol", framework: "openai" },
  // 2026-09-25 (the handoff dropped-call fix): the live parallel-handoff capture
  // (a832444). Its census triage came first; a later step regenerated it on the
  // openai facet's per-call release and enrolled it in OPENAI_SEEDS.
  { scenario: "handoff-parallel-gpt6sol", framework: "openai" },
  { scenario: "chat-echo-gpt61terra", framework: "openai" },
  { scenario: "chat-approval-gpt61terra", framework: "openai" },
  { scenario: "chat-approval-gpt61terra-resume-approve", framework: "openai" },
  { scenario: "chat-handoff-gpt61terra", framework: "openai" },
  { scenario: "adapter-think-haiku55", framework: "openai" },
  { scenario: "adapter-think-gemini38", framework: "openai" },
  // 2026-09-25 (nested-turn capture ask): the first live Claude subagent runs,
  // enrolled on the claude facet's subagent carries (f2c75d8 + bd4d414).
  { scenario: "subagent-fg-sonnet5", framework: "claude" },
  { scenario: "subagent-bg-sonnet5", framework: "claude" },
  { scenario: "subagent-bg-partials-sonnet55", framework: "claude" },
  { scenario: "subagent-fail-sonnet5", framework: "claude" },
  // 2026-09-25 (R&D candidate 7): the streamed client-correlation seed, enrolled
  // at capture time (capture-time coverage.json is computed against EMPTY guard maps).
  { scenario: "partials-uuid-sonnet5", framework: "claude" },
  // 2026-09-25 (R&D capture ask): the vercel resource_link leg, enrolled at capture time.
  { scenario: "resource-link-gpt6sol", framework: "vercel" },
  // 2026-09-25 (the vercel MCP fix): the live error and MCP Apps legs, generated on the fix.
  { scenario: "tool-error-gpt6sol", framework: "vercel" },
  { scenario: "app-spec-gpt6sol", framework: "vercel" },
  // 2026-09-25: the ADK state-prefix seed (capture-time coverage was computed
  // against empty guard maps).
  { scenario: "state-prefixes-gemini38", framework: "adk" },
  // 2026-09-25: the live (bidi) barge-in capture, enrolled on per-generation
  // turns (its capture-time golden recorded the earlier fold, which parked).
  { scenario: "live-bargein-gemini38live", framework: "adk" },
  // 2026-09-25: the two-barge-in live session (capture-time coverage was
  // computed against empty guard maps).
  { scenario: "live-bargein2-gemini38live", framework: "adk" },
  // 2026-09-26: the Live tool-call session (capture-time coverage was computed
  // against empty guard maps).
  { scenario: "live-tool-gemini38live", framework: "adk" },
  // 2026-12-29: the session by voice with two tools and an interruption.
  { scenario: "live-voice-tools-gemini38live", framework: "adk" },
  // 2026-09-26: a Claude assistant message ends at its own complete frame,
  // not at a tool result. Each partials tool round's message.end moves past the
  // round's tool.done; in narration-opus55 the round's streamed message_delta
  // usage now lands on message.end instead of a raw carry.
  { scenario: "narration-opus55", framework: "claude" },
  { scenario: "partials-fable51", framework: "claude" },
  { scenario: "partials-opus55", framework: "claude" },
  { scenario: "partials-sonnet5", framework: "claude" },
  { scenario: "partials-uuid-sonnet5", framework: "claude" },
  { scenario: "thinking-fable51", framework: "claude" },
  // 2026-09-26: the partials × parallel-calls axis, enrolled at capture time
  // (capture-time coverage was computed against empty guard maps).
  { scenario: "parallel-partials-sonnet5", framework: "claude" },
  { scenario: "parallel-partials-thinking-sonnet5", framework: "claude" },
  { scenario: "parallel-sonnet5", framework: "claude" },  // 2026-10-20 (the 10-20 sweep): four seeds whose committed coverage.json was
  // still the capture-time one (computed against EMPTY guard maps).
  { scenario: "echo-gpt61sol", framework: "openai" },
  { scenario: "echo-gpt61sol", framework: "vercel" },
  { scenario: "echo-haiku55", framework: "claude" },
  { scenario: "echo-sonnet55", framework: "claude" },
  // 2026-10-25: the vercel web-search seed (text-end citations), enrolled at
  // capture time (capture-time coverage.json is computed against EMPTY guard maps).
  { scenario: "web-search-gpt61sol", framework: "vercel" },
  // 2026-10-25: the two-result claude seed on haiku55 at 0.3.310 (the
  // model_usage_since_last_result delta evidence), enrolled at capture time.
  { scenario: "multi-result-haiku55", framework: "claude" },
  // 2026-10-27: the gpt-6.1-terra echo seeds, enrolled at capture time.
  { scenario: "echo-gpt61terra", framework: "openai" },
  { scenario: "echo-gpt61terra", framework: "vercel" },
  // 2026-11-28: the gpt-6.2 openai seeds at @openai/agents 0.22.0, enrolled at capture time.
  { scenario: "echo-gpt62sol", framework: "openai" },
  { scenario: "echo-gpt62astra", framework: "openai" },
  { scenario: "approval-tool-gpt62sol", framework: "openai" },
  { scenario: "approval-tool-gpt62sol-resume-approve", framework: "openai" },
  { scenario: "handoff-reason-gpt62sol", framework: "openai" },
  // 2026-11-28: the gpt-6.2 vercel echo seeds at ai 7.0.183, enrolled at capture time.
  { scenario: "echo-gpt62sol", framework: "vercel" },
  { scenario: "echo-gpt62astra", framework: "vercel" },
  // 2026-11-28: the claude-fable-5-2 seeds and partials-sonnet55 at 0.3.332, enrolled at capture time.
  { scenario: "echo-fable52", framework: "claude" },
  { scenario: "partials-fable52", framework: "claude" },
  { scenario: "thinking-fable52", framework: "claude" },
  { scenario: "app-update-fable52", framework: "claude" },
  { scenario: "partials-sonnet55", framework: "claude" },
  // 2026-12-17: the gpt-6.3-astra echo seeds and the @google/adk 2.6.0 seeds, enrolled at capture time.
  { scenario: "echo-gpt63astra", framework: "openai" },
  { scenario: "echo-gpt63astra", framework: "vercel" },
  { scenario: "structured-output-gemini38", framework: "adk" },
  { scenario: "context-cache-gemini38", framework: "adk" },
  // 2026-12-26: the vercel seeds of other providers, enrolled at capture time.
  { scenario: "think-tool-haiku55", framework: "vercel" },
  { scenario: "think-tool-gemini38", framework: "vercel" },
  { scenario: "chat-tool-gpt61terra", framework: "vercel" },
  // 2026-12-26: the Pi 1.11.0 seeds, enrolled at capture time.
  { scenario: "echo-haiku55", framework: "pi" },
  { scenario: "echo-gemini38", framework: "pi" },
  { scenario: "echo-gpt61terra", framework: "pi" },
  { scenario: "thinking-haiku55", framework: "pi" },
  { scenario: "thinking-count-gemini38", framework: "pi" },
  { scenario: "thinking-gpt6sol", framework: "pi" },
  { scenario: "tool-error-gpt6sol", framework: "pi" },
  { scenario: "parallel-tools-gpt6sol", framework: "pi" },
  { scenario: "late-tool-gpt61terra", framework: "pi" },
  { scenario: "cancel-haiku55", framework: "pi" },
];

describe.runIf(process.env["REGEN"] === "1")("snapshot regeneration", () => {
  for (const { scenario, framework } of scenarios) {
    it(`regenerates ${scenario}/${framework}`, async () => {
      const dir = join(import.meta.dirname, "..", "corpus", scenario);
      const { agjson, report } = await replayCassette(join(dir, `${framework}.native.json`), framework);
      writeFileSync(join(dir, `${framework}.agjson.json`), JSON.stringify(agjson, null, 2) + "\n");
      writeFileSync(
        join(dir, `${framework}.coverage.json`),
        JSON.stringify(report, null, 2) + "\n"
      );
    });
  }
});
