import { CARRY_ALL } from "./carry-all.js";
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import {
  reduce,
  Reducer,
  AgEvent,
  AgClosedEvent,
  StreamAssembler,
  AgReduceResult,
  AgInput,
  AgA2uiFunctionResponse,
  AgA2uiError,
  toWire,
  toJsonValue,
  AGJSON_VERSION,
  ingestAgEvent,
  ingestAgEvents,
  AG_EVENT_MAX_DEPTH,
  JSON_SAFE_MAX_DEPTH,
  readStoredAgMessage,
  readStoredAgMessages,
  readStoredAgMemoryRecords,
  checkAgInput,
} from "@silverprotocol/core";
import type { AgRecordReport } from "@silverprotocol/core";
import * as coreNs from "@silverprotocol/core";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@silverprotocol/core";
import { createAdkNormalizer, ADK_HOST_COMPLETE_TYPE, ADK_HOST_ERROR_TYPE } from "@silverprotocol/google-adk";
import { replayNatives, HOST_COMPLETE_MARKER, splitHostCompleteMarker } from "./replay.js";
import type { AdkEvent, AdkPart } from "@silverprotocol/google-adk";
import { createOpenaiNormalizer, OPENAI_HOST_COMPLETE } from "@silverprotocol/openai-agents";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { createPiNormalizer } from "@silverprotocol/pi";
import { overPiRecords } from "./pi-record.js";

// ─────────────────────────────────────────────────────────────────────────────
// §10 Conformance Suite: executable fixtures for §10's items, so conformance is
// tested, not only described.
//
// Home: packages/e2e, not core. This file needs BOTH the core reduce()/AgEvent
// surface (for the framework-neutral items) AND the facet normalizers
// (createAdkNormalizer / createOpenaiNormalizer) for the framework-scoped
// items — e2e is the one package in this workspace that already depends on
// core + all four facets (claude-agent-sdk, google-adk, openai-agents, vercel-ai).
//
// Every SPEC.md §10 item gets exactly one disposition per leg. The item count
// is NOT hardcoded: the accounting test below reads the SDK's SPEC.md (the
// follower of protocol/SPEC.md, kept in lockstep by sync-spec.mjs --check) and
// derives N from §10's numbered items, so a new §10 item with no manifest row
// fails here instead of going silently unaccounted (item 21, draft.3, went
// unaccounted for three weeks while the count was pinned at 20).
//
//   RUNNABLE    a self-contained fixture below IS the proof of the claim.
//               Reduce-level event vectors for framework-neutral items;
//               facet-driven (createXNormalizer over a minimal native event
//               vector) for framework-scoped items.
//   COVERED-BY  the proof already lives in a named EXISTING test elsewhere
//               in this workspace; this file carries a thin confirming
//               re-assertion of the same claim + the file:line citation
//               (never a re-import or a duplicate of a big suite).
//   N/A         it.skip with the §8/§10 scoping citation: either the claim
//               needs an AgJSON→native emit/re-input surface this ingest-only
//               SDK does not ship (§10 preamble: "ingest-only normalizers
//               record them N/A"), or the claim is scoped to a framework
//               with no in-repo emitter (only claude-agent-sdk, google-adk,
//               openai-agents and vercel-ai exist here — no LangChain/LangGraph/
//               Pydantic-AI facet), or the item binds an implementation this
//               SDK does not ship at all (a host that dispatches answers to a
//               framework, §10 item 72); the citation names the §8 clause, the
//               §10 preamble carve-out or the item's own binding sentence.
//
//   NO TEST YET a claim of the item that binds this SDK and that no test here
//               runs. It is no limit of a package and says nothing of how one
//               behaves; the citation says what is missing. An item that has
//               such a row has a row of another kind for the rest of its claims.
//
//   evidence    what backs the disposition, separately from it: "corpus" (a
//               committed capture or replay golden), "fixture-only" (a hand-
//               built vector or an engine-built fixture), "none" (every N/A
//               and every NO TEST YET row, by construction — a covered
//               sub-claim stays in the citation or becomes its own
//               COVERED-BY leg).
//
//   A COVERED-BY row cites the covering test by its it()/describe() TITLE,
//   never a line number: the accounting test greps the cited file for the
//   title (it|describe|test, .skip/.only/.each included; a "…" in a fragment
//   is an elision — use one over a title's own inner quotes), so a moved or
//   renamed title fails here — a rename updates the row in the same commit.
//
// The manifest below accounts for every SPEC.md §10 item NUMBER 1–N, each by
// at least one manifest row. Items 4, 17 and 21 expand into lettered/named
// legs because SPEC.md's own item text splits their claims across sub-claims
// with different testability — "no item silently absent" is enforced per LEG,
// and the accounting test below asserts the union of item numbers is exactly
// the set of §10 item numbers SPEC.md declares.
// ─────────────────────────────────────────────────────────────────────────────

type Disposition = "RUNNABLE" | "COVERED-BY" | "N/A" | "NO TEST YET";
type Evidence = "corpus" | "fixture-only" | "none";

interface Section10Item {
  n: number; // SPEC.md §10 item number (1-N; N derived from SPEC.md, see the accounting test)
  leg?: string; // sub-leg label when the item's own text splits its claim
  title: string;
  disposition: Disposition;
  evidence: Evidence; // what backs the disposition; "none" for every N/A and every NO TEST YET row
  citation: string;
}

const SPEC_10_MANIFEST: Section10Item[] = [
  { n: 1, title: "reduce() invariant (full fold table + block insertion order)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "reduce.test.ts describe \"reduce — R10 capstone: byte-identity + live-SSE↔history invariant\" › \"byte-identity: reduce(CAPSTONE_EVENTS) deep-equals the hand-spelled EXPECTED_RESULT (toEqual, order-sensitive)\"" },
  { n: 1, leg: "turn-done-safety", title: "reduce() invariant (§5 turn.done row, rc.1): safety, when present, REPLACES the turn's safety[] as a whole value; the last prompt.blocked's own ratings stay on promptBlocked.safety", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.1 \"turn.done row: prompt.blocked{safety:[A]} then turn.done{safety:[B]} on one turn lands turn.safety deep-equal [B] and promptBlocked.safety deep-equal [A]\"" },
  { n: 1, leg: "prompt-blocked-safety", title: "reduce() invariant (§5 prompt.blocked row, rc.1): each record merges safety[] into the turn's safety and records promptBlocked whole", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.1 \"prompt.blocked row: prompt.blocked{safety:[A]} then prompt.blocked{safety:[B]} on one turn lands promptBlocked equal to the second record and turn.safety deep-equal [A, B]; a third record without safety records promptBlocked with no safety and leaves turn.safety [A, B]\"" },
  { n: 1, leg: "tool-args-provider-metadata", title: "reduce() invariant (§5 tool.args.assembled row, rc.1): providerMetadata merges onto the tool-call block (REPLACE-by-key)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.1 \"tool.args.assembled row: tool.start{providerMetadata:{a:1}} then tool.args.assembled{providerMetadata:{b:2}} lands the tool-call block's providerMetadata deep-equal {a:1, b:2}, and a repeated key takes the later value\"" },
  { n: 1, leg: "nested-turn-thread", title: "reduce() invariant (§5 subagent.start row + INV-OWNER, rc.1 fold rules): a nested turn's threadId is its parent's known thread (a parent known through a message.start's threadId included), else the fold's root thread; a subagent.start with an unopened parentTurnId fabricates no parent record and no record carries a parentTurnId as its threadId (§8.0 item 16); a nested record whose thread is not known is held — result() omits it, no resync — and is released on the first thread known, a terminal folded while held kept; a turns-carrying messages.snapshot discards a held nested record keeping only its held display.required landings, which join the carried record unless an entry with the same provider and html stands for it, stay held for a turn the snapshot omits, and land when that turn is opened again; on every corpus golden carrying a subagent.start the fold needs no resync and no nested record's threadId is its parentTurnId", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.1 (a)–(f) under \"§10.1 — §5 subagent.start row and INV-OWNER (rc.1 fold rules): a nested turn's thread, the held nested record and the snapshot's discard\"; (f) scans every corpus/*/*.agjson.json carrying a subagent.start" },
  { n: 1, leg: "artifact-rows", title: "reduce() invariant (§5 artifact.start/delta/end rows, rc.1 fold rules): name and description land on the record; a second artifact.start for a held artifactId replaces the artifact whole, parts included; append:true concatenates only a text delta onto a last text part, else starts a new part; a delta for an unheld artifactId folds to nothing and occupies its seq slot; a delta after artifact.end still lands", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.1 (v1), (w1), (w2) under \"§10.1 — §5 artifact rows (rc.1 fold rules): name and description on the record, a second artifact.start replaces whole, text-only concatenation, a delta for an unheld artifact folds to nothing\"" },
  { n: 2, title: "Reconnect (forward-gap park + snapshot-resync; backward jump folds normally)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "reduce.test.ts describe \"reduce — R9 new-ops + resync + snapshot + live-only\": the forward-gap / park / snapshot-recovery legs \"(e1) seq-gap sets needsResync; events after gap are ignored until snapshot\", \"(e2) seq-gap → messages.snapshot recovery clears needsResync\", \"(e3) seq-gap → a state.snapshot is folded and does not end the wait; a messages.snapshot does\", \"(e4) parked reducer ignores non-snapshot events; resumes after messages.snapshot\", \"(e5) an ext event occupying a seq slot between two closed events does NOT false-park\", \"(e6) a genuine forward gap revealed BY an ext event still parks (gap detection works through ext events)\" and the conditional-replace legs \"(d1) messages.snapshot without turns/artifacts PRESERVES prior artifacts + turns\", \"(d2) full messages.snapshot REPLACEs all three containers + clears transient\", \"(d3) messages.snapshot memory replaces only scope:thread records; non-thread survives\", \"(d4) messages.snapshot clears needsResync (un-parks)\"" },
  { n: 3, title: "Tool-result routing matrix (content/structuredContent/uiData/sideData): channel separation only — structuredContent is model-facing, delivery host-determined, model receipt not asserted (draft.4)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.3" },
  { n: 4, leg: "a", title: "Gemini signature loop — tool-call signature (ingest leg)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.4(a), facet-driven via createAdkNormalizer" },
  { n: 4, leg: "b", title: "Gemini signature loop — thinking-only turn", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.4(b), facet-driven via createAdkNormalizer" },
  { n: 4, leg: "c", title: "Gemini signature loop — Google-Search-grounded turn", disposition: "N/A", evidence: "none", citation: "§10 preamble emit/re-input carve-out; no built-in-tool-step signature carrier in google-adk" },
  { n: 4, leg: "openai", title: "OpenAI stateless reasoning loop (rs_/encrypted_content)", disposition: "N/A", evidence: "none", citation: "§10 preamble emit/re-input carve-out (the ingest-capture sub-claim is COVERED by openai-agents/src/index.test.ts describe \"createOpenaiNormalizer — reasoning_item_created (Task 3, audit M48)\" and describe \"createOpenaiNormalizer — reasoning sourced from the response.completed output\" › \"fold: content[0] is the reasoning block (rs_ itemId + final opaque), content[1] the fc_ tool-call — the §10.4 stateless-replay order\")" },
  { n: 5, title: "Source round-trips (MCP base64 + Anthropic url/file)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.5" },
  { n: 6, title: "Mandatory display (display.required not dropped)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "reduce.test.ts \"(h) display.required appends to AgTurnRecord.displayRequired[]\"" },
  { n: 7, title: "safety_blocked category", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"content_filter incomplete → turn.done error outcome + safety (NOT turn.error)\" (in describe \"createOpenaiNormalizer — a reply that the length limit cut\"); on @google/adk 2.1.0 no ADK-built event carries safety ratings at either block level (createLlmResponse copies none), so the source provides no category, item 7's SHOULD does not arise there, and safety[] is absent" },
  { n: 8, title: "Cumulative-usage verbatim fold (INV-DELTA)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "reduce.test.ts \"(a) turn.done sets finishReason/usage(verbatim)/safety/outcome; paused → asks[]\" + \"(b2) message.end.usage lands verbatim on AgMessage.usage\"" },
  { n: 8, leg: "turn-terminal", title: "Cumulative-usage verbatim fold (draft.5): a Claude turn terminal's per-turn counters fold with cumulative false and its costUsd, costScope and byModel verbatim; nothing subtracts", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.8(turn-terminal), reduce-level through the consumer ingest" },
  { n: 9, title: "ADK aggregate suppression", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.9, facet-driven via createAdkNormalizer" },
  { n: 10, leg: "content", title: "Index→id re-key (draft.8): the content-block leg — an index-keyed native content stream re-keys to minted stable ids, two same-typed blocks never colliding on one id", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/index.test.ts \"continues the content-block index across frames — two same-typed blocks never collide on one id\" (the reference Anthropic normalizer's re-key; §10 item 10 binding sentence, content-block leg)" },
  { n: 10, leg: "tool-call", title: "Index→id re-key (draft.8): the tool-call leg — a tool call whose name or arguments arrive before its stable id", disposition: "N/A", evidence: "none", citation: "§10 item 10 binding sentence (tool-call leg): the reference SDK ships none for that leg" },
  { n: 11, title: "LangGraph positional pause", disposition: "N/A", evidence: "none", citation: "§10 item 11 binding sentence — no positional-resume normalizer in the reference SDK" },
  { n: 12, title: "Interleaved subagent + parent", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.12, reduce-level" },
  { n: 13, title: "Replay-blob round-trips", disposition: "N/A", evidence: "none", citation: "§10 preamble emit/re-input carve-out; the Pydantic CompactionPart and A2A metadata legs: §10 item 13 binding sentence; the ingest-capture sub-claim is COVERED by reduce.test.ts \"(b) reasoning.start + delta + opaque + end → reasoning block; opaque.value round-trips\"" },
  { n: 14, title: "A2UI RPC round-trips (per-arm)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "agjson.test.ts describe \"AgSurfaceInteraction (§3 / §6 / §11.8 un-merge)\"" },
  { n: 15, title: "Gemini parallel ordering", disposition: "N/A", evidence: "none", citation: "§10 preamble emit/re-input carve-out; §8 item 7 scoping" },
  { n: 16, title: "A2A initial-Task (no double-seed on artifact update)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.16, reduce-level" },
  { n: 17, leg: "a", title: "Signature reassembly — a signature in two native fragments leaves the normalizer as one reasoning.opaque", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.17(a), facet-driven via createClaudeNormalizer" },
  { n: 17, leg: "b", title: "Signature reassembly — id-fragmented tool call (Pydantic AI: name and arguments before the id)", disposition: "N/A", evidence: "none", citation: "§10 item 17 binding sentence (id-fragmented leg) — the reference SDK ships none" },
  { n: 18, title: "MCP MRTR requestState round-trip", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.18, wire/schema-level" },
  { n: 19, title: "Withdrawn: the item tested the A2UI surface-stream events that left the schema", disposition: "N/A", evidence: "none", citation: "§10 item 19: it binds no implementation; that a consumer passes over an event of a withdrawn type is run in spec-conformance.test.ts §10.19" },
  { n: 20, title: "Malformed input at a trust boundary", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.20" },
  { n: 21, leg: "fold", title: "Reasoning-inclusive usage identity — the Gemini fold (thoughts added; absent ⇒ draft.2 bytes; already-inclusive not double-added)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.21(fold), facet-driven via createAdkNormalizer" },
  { n: 21, leg: "replay", title: "Reasoning-inclusive usage identity — input + output (+ toolUseInput) == total on every replay golden with a provider total; a totalTokensRaw beside a totalTokens that differs from it (draft.5)", disposition: "COVERED-BY", evidence: "corpus", citation: "replay.test.ts \"usage obeys the draft.3 inclusion identity (input + output (+ toolUseInput) == total; reasoning <= output)\" (assertUsageIdentity, in each of the four replay CI gates: claude, openai, adk, vercel); the raw-present ⇒ total-present-and-different check rides inside it — a provider's own total rides totalTokensRaw only where it differs from totalTokens" },
  { n: 21, leg: "live-fold", title: "Reasoning-inclusive usage identity (draft.5, Gemini Live): {609, responseTokenCount 25, thoughts 256, total 634} folds to {609, 281, 256, totalTokens 890, totalTokensRaw 634}", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.21(live-fold), facet-driven via createAdkNormalizer" },
  { n: 21, leg: "live-inclusive", title: "Reasoning-inclusive usage identity (draft.5, Gemini Live): a report whose total already counts thoughts {6037, 248, 490, 6775} derives totalTokens 6775 and carries no totalTokensRaw", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.21(live-inclusive), facet-driven via createAdkNormalizer" },
  { n: 21, leg: "live-mixed", title: "Reasoning-inclusive usage identity (draft.5, Gemini Live): the exclusive and inclusive reports summed into one turn fold to {6646, 1019, 746, totalTokens 7665, totalTokensRaw 7409}", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.21(live-mixed), a two-event ADK feed with one turnId" },
  { n: 21, leg: "no-raw-on-candidates", title: "Reasoning-inclusive usage identity (draft.5): none of the draft.3 candidatesTokenCount vectors yields totalTokensRaw", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.21(no-raw-on-candidates)" },
  { n: 22, title: "Forward-compatible ingest (draft.4; draft.8 legs f–g + the built-record clause): an ignored well-formed event occupies its seq slot, is reported in place, and the fold is unchanged; an unknown block type nested in a carrier event and an undefined closed-set value inside a terminal stub the whole event; an unknown top-level member of a record-building event reaches no built record, block or turn while a snapshot-carried member survives", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.22, reference ingest (ingestAgEvents) → reduce" },
  { n: 22, leg: "depth", title: "Forward-compatible ingest (rc.1, §0.2 depth bound): a well-formed envelope in which a node sits deeper than the consumer's bound (the reference's AG_EVENT_MAX_DEPTH) is ignored in place — the ingest yields the non-folding ext.agjson.ignored stub carrying its seq (its raw cut at the emit path's depth limit, so the stub itself stays within the bound), the slot is occupied and the next seq folds without a park; a reducer handed the deep event directly counts the slot and folds nothing; an envelope at the bound folds normally", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.22(depth) \"a well-formed envelope past AG_EVENT_MAX_DEPTH is ignored in place with its seq slot kept: the ingest stub (raw cut at JSON_SAFE_MAX_DEPTH) and a direct push both leave the fold unparked and the next seq folds; an envelope at the bound folds normally; the bound counts containers above a node from the event root\" (runs only on a core at or after the depth-guard commit 93065f06)" },
  { n: 23, leg: "adk", title: "Unmapped native value (draft.4): an ADK finish reason with no AgJSON target → finishReason other|unknown + finishReasonRaw verbatim; every event AgEvent-valid", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.23(adk) via createAdkNormalizer (e59e976)" },
  { n: 23, leg: "adk-blocked", title: "Unmapped native value (draft.8): an ADK promptFeedback.blockReason with no AgJSON target → prompt.blocked reason other + reasonRaw verbatim; a mapped block reason carries no reasonRaw", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.23(adk-blocked) via createAdkNormalizer over a synthetic promptFeedback native (ADK 2.1.0 builds no promptFeedback event of its own; its prompt block is the errorCode shape §8.0 item 34 recognises, see §10.57; this leg serves other producers of the promptFeedback shape); the facet leg google-adk/src/index.test.ts \"an unmapped promptFeedback.blockReason emits prompt.blocked with reason … and reasonRaw verbatim; a mapped reason carries no reasonRaw\"" },
  { n: 23, leg: "openai", title: "Unmapped native value (draft.4): an OpenAI incomplete_details.reason with no AgJSON target → finishReason unknown + finishReasonRaw verbatim; every event AgEvent-valid", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.23(openai) via createOpenaiNormalizer (the unmapped incomplete_details carry, ff358b6)" },
  { n: 23, leg: "claude", title: "Unmapped native value (draft.4): an unmapped Claude stop_reason → finishReason unknown + finishReasonRaw verbatim; mapped and null stop_reasons carry no finishReasonRaw", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.23(claude) via createClaudeNormalizer (fe87254)" },
  { n: 23, leg: "vercel", title: "Unmapped native value (draft.4): a vercel finish whose unified reason falls back (other/unknown) carries the native rawFinishReason as finishReasonRaw", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.23(vercel) via createVercelNormalizer (f2937f9)" },
  { n: 23, leg: "pi", title: "Unmapped native value (draft.4): a Pi stopReason with no AgJSON target → finishReason unknown, and Pi's deferred → other, each with finishReasonRaw equal to the native value; mapped stop reasons carry no finishReasonRaw; every event AgEvent-valid", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.23(pi) via createPiNormalizer" },
  { n: 23, leg: "adk-continuation", title: "§10.23(adk) CONTINUATION with parts — the mapping published at 0.12.4: genai's CONTINUATION finish reason (2.26.0+) on an event with parts → one turn.done success, finishReason unknown + finishReasonRaw CONTINUATION byte for byte, no error event; every event AgEvent-valid", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.23(adk): finishReason CONTINUATION with parts → one turn.done success, finishReason unknown + finishReasonRaw CONTINUATION byte for byte, no error event\" via createAdkNormalizer (synthetic; no recorded stream carries the value — a capture on an emitting model is queued)" },
  { n: 23, leg: "adk-continuation-partless", title: "§10.23(adk) CONTINUATION part-less, no finishMessage: the ADK 2.2.1 part-less shape {errorCode, finishReason, usageMetadata} with no errorMessage → one turn.done success, finishReason unknown + finishReasonRaw CONTINUATION, usage folded, no error event", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.23(adk): part-less errorCode CONTINUATION with no errorMessage → one turn.done success, finishReason unknown + finishReasonRaw CONTINUATION, usage folded; with an errorMessage the same event follows §8.0 item 35 unchanged (one error, then turn.error at flush, no turn.done)\" via createAdkNormalizer (synthetic)" },
  { n: 35, leg: "adk-continuation-finishmessage", title: "§10.35(adk) CONTINUATION part-less with finishMessage — today's route: the same part-less event with an errorMessage → one in-band error {code CONTINUATION}, then turn.error {code CONTINUATION} at flush(), no turn.done", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.23(adk): part-less errorCode CONTINUATION with no errorMessage → one turn.done success, finishReason unknown + finishReasonRaw CONTINUATION, usage folded; with an errorMessage the same event follows §8.0 item 35 unchanged (one error, then turn.error at flush, no turn.done)\" — the control half (synthetic)" },
  { n: 24, leg: "scan", title: "Tool-result errorText scoping (draft.4): no replay golden carries errorText on a non-error result", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.24(scan), a scan of every corpus/*/*.agjson.json" },
  { n: 24, leg: "adk", title: "ADK failure envelope (draft.4, §8.0 item 25; rc.1 scoping): the error/denied/placeholder/negative vectors; a response already classified by isError:true carries neither errorText nor errorCode even beside error and error_code; a rejection literal in error, or CONFIRMATION_REJECTED in the string error_code, else in the string errorCode, folds to denied with no errorText, no isError and no errorCode; with both siblings present, error_code decides; ADK's confirmation-pending literal is the pause placeholder on whichever event it arrives (rc.7): on an event that names no call it is no error, beside a settled response and before the confirmation request, beside a credential placeholder, and with no request following; beside CONFIRMATION_REJECTED in either spelling it stays denied; beside isError:true, without its full stop, with text after it, or under message, it is an error", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.24(adk) via createAdkNormalizer (4fa8ba4), incl. \"isError:true beside error x and error_code E → outcome error with isError and neither errorText nor errorCode: the isError classification comes first (rc.1, §8.0 item 25's scoped rule)\" and \"a rejection literal in error, or CONFIRMATION_REJECTED in error_code/errorCode, → outcome denied with no errorText, no isError and no errorCode (rc.1, §8.0 item 25 (b))\", \"the pending literal on an event that names no call, beside a settled response and followed by the confirmation request → no result for the gated call while its ask waits, one approval ask on that call, which names the request call, paused close …\", \"the pending literal beside a credential placeholder whose event names only the other call → no outcome error for either call\", \"the pending literal in a response that carries no id, with no confirmation request following → no error for that call …\" and \"the confirmation placeholder on an event that names the call, in a run that never holds the confirmation request …\", \"the pending literal beside CONFIRMATION_REJECTED in error_code, and in errorCode, on an event that names no call → denied with no errorText, no isError and no errorCode (rc.7, §8.0 item 25 (b))\", \"the pending literal beside isError:true → error with isError and no errorText; the literal without its full stop, or with text after it → error with errorText; the literal under message beside error x → error with errorText x\"" },
  { n: 24, leg: "adk-pending-literal-engine", title: "ADK failure envelope, the confirmation-pending literal on engine-built natives (rc.7, §8.0 item 25 (a)): driven with each engine-built batch native in which one event answers a confirmation-gated call beside another call, with and without the host-completion event, the gated call has no tool.done, no tool.done is an error, the approval ask names the gated call and, in metadata.requestCallId, the adk_request_confirmation call, the turn closes paused naming the asks in order, and the fold does not resync", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.24(adk-pending-literal-engine) \"(adk-pending-literal-engine) …\" over fixtures/adk-confirm-batch/{gated-beside-plain,credential-beside-gated}.invoke1.native.json" },
  { n: 25, leg: "fold", title: "Framework pause and completion closure (draft.4; the paused close at the invocation's end, draft.7): a pause closes paused as the turn's last event — from push() on the completion signal, else from flush() — an invocation that emits after the pause signal folds without a resync in both modes, completed-without-signal Workflow and cut-short invokes close turn.abort from flush(), never success, no park", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.25(fold) over the engine-built fixtures/adk-pause natives (3c82c3a); step-1 scope mirrored by adk-pause.test.ts" },
  { n: 25, leg: "answer-id", title: "Framework pause and completion closure (draft.4): each ask's toolCallId is the adk_request_* call id (the answering id), one ask per pending request, kind per §8.0 item 26", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.25(answer-id) over fixtures/adk-pause (step 2, 352850a)" },
  { n: 25, leg: "host-completion", title: "Framework pause and completion closure (draft.4): with the §8.0 obligation-4 host-completion event fed, a completed invoke closes turn.done success from push(); a pause closes paused from push() on it, the turn's last event", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.25(host-completion), createAdkNormalizer({ hostCompletion: true }) + ADK_HOST_COMPLETE_TYPE (step 2, 352850a)" },
  { n: 25, leg: "replay", title: "Framework pause and completion closure (draft.4): a golden the normalizer closes on the framework's own events folds unchanged with and without the host-completion event; one it does not closes as obligation 4 directs with it and turn.abort from flush() without it. OPEN: without the event a run that goes on after a final response continues in further turns, which the item's sentence 'folds unchanged either way' does not allow for a golden; that sentence is under review, and until then the difference is accepted for the one recording that shows it, by name, with the turn ids, the closes, the text, the token totals and the fold asserted", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.25(replay) over every corpus/*/adk golden, including the live Workflow seeds (371a02c)" },
  { n: 25, leg: "no-pause-signal", title: "Framework pause and completion closure (draft.7): a stream cut after the adk_request_* call with no pause signal closes turn.abort from flush() and never turn.done, bare and with hostCompletion configured but no completion event fed (INV-FLUSH (2)'s truncation rule)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.25(no-pause-signal) over fixtures/adk-pause/after-pause-usage-tail cut after the reserved call" },
  { n: 25, leg: "usage", title: "Framework pause and completion closure (draft.7; stub usage): the paused close carries the invocation's usage — the field-wise sum of every non-partial ADK usageMetadata — and no message.end of the turn carries usage; the SSE-aggregator fixture is asserted only to carry usage on the paused close (its sum is §8.0 item 24's known overcount)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.25(stub usage) over the six after-pause fixtures × 2 modes" },
  { n: 25, leg: "content-after-final", title: "Framework pause and completion closure (draft.4; rc.1): two further ADK fixtures bound by no other criterion of the item: a run that continues after a final response (a SequentialAgent of two answering sub-agents; an agent whose after-agent callback appends content after its final response) folds without a resync with and without the host-completion event, and no message.start or block event names a turn after that turn's terminal; the reference ADK normalizer closes each one's first turn as turn.done success from push() on that final response when it is not configured for the host-completion event", disposition: "COVERED-BY", evidence: "fixture-only", citation: "adk-pause.test.ts \"success-close shape without the opt-in: … closes success from push(), and the content after the close opens the next turn instead of parking\"; \"…: success-close shape — with the sentinel fed it folds clean and closes success from push()\"" },
  { n: 26, leg: "fold", title: "Interim-narration marker (draft.4): phase folds set-if-present on text/reasoning start and end (end REPLACES, absent keeps), undocumented values verbatim, no-phase streams byte-identical to draft.3, INV-FOLD", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.26(fold), reference reduce() + Reducer (2abe30b)" },
  { n: 26, leg: "vercel", title: "Interim-narration marker (draft.4): an OpenAI commentary text part opens phase 'interim'; final_answer / unknown / no bag → no phase; providerMetadata.phase kept verbatim", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts describe \"draft.4 phase: an OpenAI commentary text part opens as phase 'interim'\" (commentary → text.start{phase:'interim'}; final_answer/unknown/no bag → no phase key) + describe \"text-start/text-end providerMetadata carry (captured echo-gpt56/gpt6astra/gpt6luna/gpt6sol shape: OpenAI `phase` on both parts)\" (commentary and final answer stay separate blocks, each bag verbatim) (2abe30b)" },
  { n: 26, leg: "openai", title: "Interim-narration marker (draft.4): a commentary + final_answer response yields phase 'interim' on the first item's text.start only; null/\"\" yield neither phase nor providerMetadata.phase", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.26(openai) via createOpenaiNormalizer (the phase carry, 347d550)" },
  { n: 26, leg: "emit", title: "Interim-narration marker (draft.4): no phase in a native re-input payload", disposition: "N/A", evidence: "none", citation: "§10 preamble emit/re-input carve-out: no facet in this repo ships an AgJSON→native emit surface" },
  { n: 27, leg: "fold", title: "Re-delivery never folds twice (draft.4; draft.5 terminals): a second terminal for a closed turn parks whatever its outcome except the paused refresh after a re-sent turn.start (v-g–v-l); re-delivered seq, duplicate *.start id, delta/start into a sealed message or a closed turn, message.start into a closed turn (also across invokes; closure survives a 0-restart and follows the turn records across a messages.snapshot: a carried outcome or an omitted `turns` keeps it, a carried record without an outcome or `turns: []` reopens — draft.5), second final tool.done → resync with the fold unchanged; a later invoke's 0-restart reusing a block id folds; a same-type paused re-close with refreshed asks folds onto the one record (v-g); a forward gap still parks; rc.1 fold rules: a message.start naming an id the fold holds as a message parks with the fold unchanged — open, sealed, snapshot-carried or adopted by a tool.done.messageId, and in a later invoke — while an id a message.remove removed or a snapshot omitted is not held (ix)–(xii); a tool.done with more:true for a call whose final result the invoke landed parks, while a preliminary then the final folds (xiii)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.27(fold) (i)-(xiii), (v-a)-(v-d), (v-f), (v-g), (s-i)-(s-vii), reference Reducer + reduce() (the message.start guard reduce.ts 'a message.start for a turn that already closed parks')" },
  { n: 27, leg: "goldens", title: "Re-delivery never folds twice (draft.4; rc.1 message ids): on every replay golden, block-creating *.start ids are unique within each invoke, and no message.start names an id an earlier message.start or tool.done.messageId of the invoke named", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.27(goldens), a scan of every corpus/*/*.agjson.json" },
  { n: 27, leg: "producers", title: "Re-delivery never folds twice (draft.4): on every replay golden no message.start follows its turn's terminal, or a messages.snapshot carrying the turn with an outcome (draft.5); on every committed resume pair no turn or message id recurs across the two invokes, and the pair folds without a resync; no turnId carries more than one terminal (draft.5)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.27(producers), a scan of every corpus golden and every <scenario>-resume-<leg> pair" },
  { n: 28, title: "Host-appended events (draft.4): every replay golden plus a host-appended paused hitl.ask turn from lastSeq+1 folds with needsResync false and the turn in turns (§8.0 host obligation 5)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.28 over every corpus/*/*.agjson.json via ingestAgEvents → reduce" },
  { n: 29, leg: "a", title: "Forward-compatible records: a stored AgMessage/AgMemoryRecord reader omits an unreadable content element or record, reports it with its index and verbatim value, never coerces, and the reports reconstruct the stored value", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.29(a) via core readStoredAgMessage(s)/readStoredAgMemoryRecords (ce5952a; unit legs core/src/record.test.ts)" },
  { n: 29, leg: "b", title: "Forward-compatible inputs: an input that fails the schema other than by an unknown field is rejected whole with one class and one path — protocol first, then version (major-mismatch), then the rest; malformed beats unknown-value; unknown fields pass intact — any same-major prerelease tag accepted, a different major rejected whatever its tag, a missing version malformed (draft.8); a set §12 classes OPEN STRING accepts any string and the checked input carries it unchanged (rc.1)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.29(b) via core checkAgInput (ce5952a; unit legs core/src/input-check.test.ts); the (b8) prerelease vector pins §12's any-prerelease-tag sentence, not item 29's own text; the (b19) vector pins §12's OPEN STRING sentence and item 29's effort clause" },
  { n: 30, leg: "adk", title: "No credential material in authentication requests (draft.4): an ADK-generated OAuth2 request (state + nonce + PKCE in the authorization URI; client secret, tokens, verifier, auth code, standalone state/nonce seeded) emits no seeded secret at any depth, raw or JSON-escaped; state/nonce appear only inside the byte-equal ADK-issued authorization URI", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.30(adk) over fixtures/adk-pause/plain-credential-authuri (engine-built by ADK 2.1.0 generateAuthUri)" },
  { n: 30, leg: "claude", title: "No credential material in authentication requests (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 30, leg: "openai", title: "No credential material in authentication requests (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 30, leg: "vercel", title: "No credential material in authentication requests (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 31, leg: "adk", title: "Credential objects omitted from shared state (draft.4): credential-object entries (any depth, both spellings, whole AuthConfig, resourceRef-only, useDefaultCredential), or a state map that is itself one (the whole map), temp: entries, entries under the ADK OAuth-flow prefixes item 28 (b) names and an own __proto__ are omitted; one state.delta per native change that keeps an entry, and none where nothing is left; ordinary entries of a non-credential map byte-identical; push() never throws", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/index.test.ts \"state.delta omits every entry holding an ADK credential …\", \"… snake_case form, a credential nested at any depth …\", \"… a whole ADK AuthConfig stored in state …\", \"… useDefaultCredential …\", \"… resourceRef …\", \"state.delta: one event per native state change that keeps an entry …\", \"state.delta never throws …\", \"a rebuilt state map carries no reserved key …\", \"negative control: a state delta with no ADK credential …\", \"state.delta: §8.0 item 28(b) holds for every patch shape\"" },
  { n: 31, leg: "adk-oauth-keys", title: "Credential objects omitted from shared state (draft.4), the ADK OAuth-flow prefixes (rc.4): a bare string and a null under each prefix, a typed verifier credential and an id with colons are omitted from state.delta; a state delta holding only named entries yields no state.delta; the event-type sequence equals that of the same native with the named entries removed", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/oauth-state-keys.test.ts \"a bare string and a null under each prefix, a typed verifier credential and an id with colons are omitted; the near misses ride byte-identical\", \"a state delta holding only named entries yields no state.delta\", \"the event-type sequence is that of the same native with the named entries removed\"" },
  { n: 31, leg: "adk-oauth-natives", title: "Credential objects omitted from shared state (draft.4), ADK-Python natives (rc.4): driven with each committed ADK-Python Workflow native, with and without the host-completion event, the request event yields no state.delta; the flow's state value appears in no emitted event and no part of the fold except inside the ADK-issued authorization URI, as a member or inside its serialization in the streamed arguments; the PKCE code verifier's value appears in none", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.31 \"(adk-oauth-natives) … no state.delta; the state value only inside the ADK-issued authorization URI; the PKCE code verifier nowhere\"" },
  { n: 31, leg: "adk-oauth-controls", title: "Credential objects omitted from shared state (draft.4), near-miss keys (rc.4): a synthetic state map holding one entry under a named prefix beside a key without the colon, a key with another prefix first and an ordinary entry whose value holds a string member keyed like the prefix yields a patch of exactly those three entries, each byte-identical", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.31 \"(adk-oauth-controls) … a patch of exactly the three near-miss entries, each byte-identical\"" },
  { n: 31, leg: "adk-reserved-keys", title: "Credential objects omitted from shared state (draft.4), ADK's reserved state names (rc.6): a state map holding six reserved-name entries (bare with a JSON-string value, user: with an object value, app:, temp:, a true and a null) beside seven near-miss entries and an ordinary entry yields exactly one state.delta whose patch holds the near-miss and ordinary entries alone, byte-identical; no planted leaf reaches an event or the fold; the event-type sequence equals that of the native without the reserved-name entries; a map of reserved-name entries alone yields no state.delta", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.31 \"(adk-reserved-keys) … a patch of exactly the near-miss and ordinary entries, each byte-identical\"" },
  { n: 31, leg: "adk-reserved-unparsed", title: "Credential objects omitted from shared state (draft.4), ADK's reserved state names in a carried native (rc.6): a native the normalizer cannot map, built with actions.stateDelta and with actions.state_delta, whose map holds the reserved-name entries beside temp:x, the near-miss entries and an ordinary entry, and which holds a top-level state member keyed with a reserved name, yields, for a host that asked for the original, exactly one ext.google.unparsed event whose native equals the pushed native with exactly the reserved-name entries and temp:x of that one map removed, and without the request the same event with no native; a map of reserved-name entries alone is carried as {}; the pushed native is unchanged and push() does not throw", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.31 \"(adk-reserved-unparsed) … on request one unparsed event whose native is the pushed native less the reserved-name entries and temp:x of that one map …\"" },
  { n: 31, leg: "adk-reserved-goldens", title: "Credential objects omitted from shared state (draft.4), ADK's reserved state names on the goldens (rc.6): no committed replay golden holds a state.delta patch key, or a key of the actions state map of a native carried in an unparsed event, that the reserved-name test matches", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.31 \"(adk-reserved-goldens) …\", a scan of every corpus/*/*.agjson.json" },
  { n: 31, leg: "claude", title: "Credential objects omitted from shared state (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 31, leg: "openai", title: "Credential objects omitted from shared state (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 31, leg: "vercel", title: "Credential objects omitted from shared state (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 32, leg: "adk", title: "Credential material off provider-raw carries (draft.4): a typed ADK auth configuration as agentState.input, as output with its rendering, at output.result with its rendering and in customMetadata, and an untyped reply inside a response named adk_request_credential, leave no secret leaf raw or JSON-escaped; non-secret members byte-identical to the native; no text block from a rendering part; strict parse, no throw, no resync", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.32(adk) (unit legs google-adk/src/index.test.ts \"node data: …\", \"rendering: …\", \"every provider-raw carry reduces …\"; the full-carry reduction 63eb8c2)" },
  { n: 32, leg: "adk-goldens", title: "Credential material off provider-raw carries (draft.4): on every replay golden the rule changes no byte of the serialized stream", disposition: "COVERED-BY", evidence: "corpus", citation: "replay.test.ts \"agjson deep-equals the committed adk.agjson.json snapshot\" (the committed goldens are the serialized stream; the rule's landing left every byte unchanged — serialized old-vs-new dumps over every corpus native + fixtures/adk-pause, with and without the host-completion marker: 92/92 byte-identical at 63eb8c2)" },
  { n: 32, leg: "claude", title: "Credential material off provider-raw carries (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 32, leg: "openai", title: "Credential material off provider-raw carries (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 32, leg: "vercel", title: "Credential material off provider-raw carries (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 preamble / §8.0 applicability: item 28 defines no framework credential object for this framework" },
  { n: 33, leg: "reference", title: "Ext segment reservation (draft.4): the reference SDK's normalizers (and core) emit only segments on §12's reserved list", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.33(reference): §12's reserved list parsed from SPEC.md vs every ext.<vendor> segment named in the packages' sources and found in every corpus golden" },
  { n: 33, leg: "third-party", title: "Ext segment reservation (draft.4): a normalizer outside the reference SDK emits no reserved segment unless the whole type is one the spec names", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.33(third-party): the collision rule over a table of third-party types, the spec-named carve-out included" },
  { n: 34, leg: "scan", title: "Partial-frame carry (draft.4): no replay golden carries an ext.anthropic.frame whose frame is a result frame, an assistant frame, a permission_denied notice, or a user frame whose every content block is a tool_result", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.34(scan) over every corpus/*/claude.agjson.json" },
  { n: 34, leg: "claude-refusal", title: "Partial-frame carry (draft.4): a Claude model_refusal_fallback frame yields its message.remove events, then exactly one ext.anthropic.frame{kind:\"model_refusal_fallback\"} deep-equal to the native frame", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/index.test.ts \"carries the WHOLE fallback frame verbatim as ext.anthropic.frame{kind:model_refusal_fallback}, after its removes\" + \"the CLI's isSynthetic nudge rides ext.anthropic.frame{kind:'user'} verbatim …\"" },
  { n: 34, leg: "openai", title: "Partial-frame carry (draft.4)", disposition: "N/A", evidence: "none", citation: "§8 item 22 applicability: the openai facet has no frame that maps only in part and rides ext.openai.frame" },
  { n: 34, leg: "adk", title: "Partial-frame carry (draft.4)", disposition: "N/A", evidence: "none", citation: "§8 item 22 applicability: the google-adk facet has no frame that maps only in part and rides ext.google.frame" },
  { n: 34, leg: "vercel", title: "Partial-frame carry (draft.4)", disposition: "N/A", evidence: "none", citation: "§8 item 22 applicability: the vercel-ai facet has no frame that maps only in part and rides ext.vercel.frame" },
  { n: 35, title: "Sealed-message finalizers and merges (draft.4; draft.5 whole-bag messageMetadata): text.end / reasoning.end / reasoning.opaque / tool.args.assembled into a sealed message or any message of a closed turn park with the fold equal to the fold before them; the same events fold before the seal / terminal; message.metadata and turn.done{messageId, messageMetadata} naming a sealed message merge without parking", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.35 (reference reducer guard 803ce13; delta and block-creating legs: §10.27)" },
  { n: 36, leg: "claude", title: "Nested-turn closure (draft.4): for every subagent.start, exactly one turn.done|turn.error|turn.abort with that turnId, no usage, immediately before its subagent.done; no nested turnId equals a turn.start turnId; the fold without subagent.done is structurally identical", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.36 over every corpus golden with subagent.start (claude B-strict 7f315e2 + regen 5cdade3)" },
  { n: 36, leg: "openai", title: "Nested-turn closure (draft.4): a handoff's nested turn closes at handoff_occurred with turn.done{success, finishReason unknown, no usage} immediately before its subagent.done; the fold without subagent.done is structurally identical; the handoff event follows the bracket's subagent.done on the source turn and carries kind transfer (draft.5 §8.0 item 29)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.36 over every corpus golden with subagent.start (openai: handoff-gpt6sol, enrolled 450ece8); unit legs openai-agents/src/index.test.ts \"createOpenaiNormalizer — HO handoff close (the transfer result + the nested terminal)\"" },
  { n: 36, leg: "adk", title: "Nested-turn closure (draft.4; draft.5 escalate): an ADK event with actions.escalate yields exactly one handoff{kind:escalate} with no toAgentName and no subagent.start (§8.0 item 29)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.36(adk-escalate), createAdkNormalizer fixture (no committed escalate capture)" },
  { n: 36, leg: "vercel", title: "Nested-turn closure (draft.4)", disposition: "N/A", evidence: "none", citation: "§8.0 applicability: this facet emits no subagent.* (no nested turns)" },
  { n: 36, leg: "core-flush", title: "Nested-turn closure (rc.1 MAY-omit arm): a stream cut with a nested turn open closes it at flush with exactly one turn.abort{stream-truncated} carrying that turnId and no usage, and no subagent.done — the subagent.done MAY be omitted after a nested turn closed at flush (INV-TURN); driver: the core StreamAssembler, never createClaudeNormalizer (whose flush emits turn.abort then subagent.done, the claude row)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.36 \"(core-flush) the core StreamAssembler's flush over an open nested turn emits exactly one turn.abort{stream-truncated} with that turnId, no usage and no subagent.done; the fold needs no resync\"" },
  { n: 37, title: "Shared-state fold (draft.4; rc.1 empty patch): an empty JSON Patch array as the first state event, or an empty memory.write patch against an unseeded record, applies as a no-op with no resync and seeds nothing; an object patch replaces each top-level key whole ({cfg:{a:1,b:2}} then {cfg:{a:5}} → {cfg:{a:5}}); a null member is stored present; a scalar patch is a no-op without a resync; a JSON Patch array against no working copy sets needsResync; a sibling member survives a key-replace patch and only a state.snapshot removes it (draft.5)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.37, reference reduce() + Reducer (6e69589)" },
  { n: 38, leg: "adk", title: "ADK shared-state fixture (draft.4): the golden whose native stream rewrites part of an object-valued key folds to ADK's own session state, without a resync", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.38(adk): state-fold-gemini38, the committed golden and a fresh createAdkNormalizer replay of its native, vs adk.session-state.json (7f3bce9; every sidecar also gated by replay.test.ts describe \"shared state — the reference fold equals the framework's own session state (session-state sidecars)\")" },
  { n: 38, leg: "claude", title: "ADK shared-state fixture (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 item 38's own scoping binds the google-adk normalizer: the Claude Agent SDK has no key-addressed shared state" },
  { n: 38, leg: "openai", title: "ADK shared-state fixture (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 item 38's own scoping binds the google-adk normalizer: the OpenAI Agents SDK has no key-addressed shared state" },
  { n: 38, leg: "vercel", title: "ADK shared-state fixture (draft.4)", disposition: "N/A", evidence: "none", citation: "§10 item 38's own scoping binds the google-adk normalizer: the Vercel AI SDK has no key-addressed shared state" },
  { n: 39, title: "Kept-open tool-result snapshot fold (draft.4): a later tool.done replaces the payload as a unit (omitted payload fields clear, uiData and structuredContent included), _meta/toolMetadata kept unless re-sent, providerMetadata merged by key, preliminary cleared; an error final clears an earlier structuredContent; a carried uiData:null is stored present", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.39, reference reduce() + Reducer (f2ba05d + uiData flip 22c8084)" },
  { n: 39, leg: "executed-input", title: "Kept-open tool-result snapshot fold (draft.4): executedInput is kept unless re-sent", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"core: the input that a call ran with stays when a later end of the call doesn't carry it\"" },
  { n: 39, leg: "closed-so-far", title: "Kept-open tool-result snapshot fold (draft.4): a result so far whose turn closed, and a later final result beside it", disposition: "RUNNABLE", evidence: "fixture-only", citation: "open-calls-and-nested-work.contract.test.ts \"a result so far whose turn closed\"" },
  { n: 40, leg: "sweep", title: "Flush honesty (draft.4): every prefix of every corpus native, flushed by its reference normalizer, emits only lifecycle closes, message.end, non-success terminals and ext carries (the carries before the terminals), never a success turn.done or content, and every opened turn folds to an outcome", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.40(sweep) over every corpus/*/<fw>.native.json via the four reference normalizers" },
  { n: 40, leg: "claude", title: "Flush honesty (draft.4): a Claude stream cut mid-turn with open text, reasoning and a partial tool call flushes content-free lifecycle closes only", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/index.test.ts \"createClaudeNormalizer — C1: flush never mints content\" › \"leg (a): every flush() event is a content-free lifecycle close; …\"" },
  { n: 40, leg: "openai", title: "Flush honesty (draft.4): the approval interruption flushes exactly one turn.done{paused, one approval ask, usage U}; without the approval, turn.abort{stream-truncated} and a message.end carrying U", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"createOpenaiNormalizer — O1 honest flush (fold/flush option 1)\" › the two \"§10.26 leg: …\" cases (the item's pre-landing number)" },
  { n: 40, leg: "adk", title: "Flush honesty (draft.7): an ADK stream cut mid-turn after a pause signal flushes exactly one paused turn.done, the turn's last event, and no turn.abort for that turn — INV-FLUSH (2)'s paused release is the only turn.done a flush emits", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.25 (§10.40 adk) over fixtures/adk-pause/after-pause-callback cut after the pause signal" },
  { n: 40, leg: "pi-scenes", title: "Flush honesty (draft.4): every prefix of every run of every recorded Pi Agent scene (approvals, cancels and steering included), flushed by the reference Pi normalizer, emits only lifecycle closes, message.end, non-success terminals and ext carries, never a success turn.done or content, and every opened turn folds to an outcome", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.40 \"(pi scenes) every prefix of every run of every recorded Pi Agent scene, flushed: the same honesty, and every opened turn folds to an outcome\"" },
  { n: 40, leg: "adk-error-turn", title: "Flush honesty (rc.1): every prefix of every engine-built ADK error and pause native, flushed bare, emits a turn.start and a message.start only for the one error turn INV-FLUSH (3) admits after a paused release — that turn's turn.start, one message.start and one message.end for a message with no content and no usage, and its turn.error — and some prefix exercises it", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.40(adk fixtures) over every prefix of every fixtures/adk-error and fixtures/adk-pause native" },
  { n: 41, title: "MCP Apps view locator carry (draft.4): every native tool result's MCP Apps _meta.ui reaches its tool.done's _meta.ui deep-equal", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.41: every corpus native carrying _meta.ui, replayed through its reference normalizer (claude, openai, adk)" },
  { n: 42, leg: "vercel", title: "Kept-open results are snapshots (draft.4): yield/yield/return emits three results, the first two with more, each with the members of a single result of that value; yield/throw ends with an error final that carries E's message and no structuredContent", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"§10 item 42 — kept-open results are snapshots (yield/yield/return, yield/throw)\"" },
  { n: 42, leg: "single-delivery", title: "Kept-open results are snapshots (draft.4): claude, openai and adk never emit more than one tool.done per call, so they satisfy the item trivially", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.42(single-delivery), a scan of every corpus/*/{claude,openai,adk}.agjson.json" },
  { n: 42, leg: "pi", title: "Kept-open results are snapshots (draft.4): a Pi tool that reports progress twice and then ends emits three tool.done for the call, each the full current result — a channel the current result populates is present and one it lacks is absent — the first two with more and the last without", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.42 \"(pi) a tool that reports progress V1, then V2 with structured content, then ends with V3: each tool.done is the full current result, and a channel the current result lacks is absent\"" },
  { n: 42, leg: "vercel-thrown", title: "Kept-open results are snapshots (draft.4): the error of a tool that throws is the fixed string by default and its own text on the host's choice", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"vercel: a tool that throws has a fixed sentence, and its own words on the host's choice\"" },
  { n: 43, title: "Never-opened terminals (draft.4): a terminal for a turn not seen opened folds to no record without a resync; a snapshot carrying turns replaces what is seen, one omitting turns keeps it; a seen turn with no record takes its snapshot message's threadId or gets no record; no created record carries a threadId no event carried; on every replay golden each terminal follows its turn's opener in the invoke", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.43, reference reduce() + Reducer (f3d5256 + the snapshot rework) and a scan of every corpus/*/*.agjson.json" },
  { n: 44, leg: "adk", title: "MCP resource links (draft.5, §8.0 item 31): N resource_link parts → N resource-link blocks in native order, members verbatim and absent where absent; a residual provider-raw only for icons, a mistyped size or a member the schema would alter; a signed uri byte-equal; item 28 reductions inside the link; a uri-less part stays one reduced provider-raw", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/index.test.ts \"createAdkNormalizer — an MCP resource_link part becomes one resource-link block, with a residual-only provider-raw\" (the §10 item 44 case, the residual-verbatim case, the item-28 case, the uri-less case, the signed-uri case)" },
  { n: 44, leg: "golden", title: "MCP resource links (draft.5): resource-link-gemini38/adk's linking-call tool.done holds exactly one resource-link whose members equal the native resource_link part's, and no provider-raw for that link", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.44(golden)" },
  { n: 44, leg: "not-bound", title: "MCP resource links (draft.5): no claude, openai or pi golden emits a resource-link block into tool.done.content (§8 applicability: none of the three emits an MCP link part into content today)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.44(not-bound), a scan of every corpus/*/{claude,openai,pi}.agjson.json" },
  { n: 44, leg: "claude", title: "MCP resource links (draft.5)", disposition: "N/A", evidence: "none", citation: "§8.0 item 31 applicability: the claude-agent-sdk facet delivers an MCP link to the model as rendered text and carries the structured list as a host record (§2.1); it emits no link part into tool.done.content" },
  { n: 44, leg: "openai", title: "MCP resource links (draft.5)", disposition: "N/A", evidence: "none", citation: "§8.0 item 31 applicability: the openai-agents facet receives MCP output stringified and emits no link part into tool.done.content" },
  { n: 44, leg: "vercel", title: "MCP resource links (draft.5, §8.0 item 31): the Vercel AI SDK normalizer emits an MCP tool result's content parts, so the item binds it: N resource_link parts → N resource-link blocks in native order, members verbatim and absent where absent; a residual provider-raw only for icons, a size that is not an integer or an annotations member the block does not define; a part whose uri is absent or not a string stays one provider-raw holding the whole part. Item 28 defines no framework credential object for the AI SDK, so its reductions change nothing here", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.44(vercel), the recorded stream of resource-link-gpt6sol with the tool result's content replaced by six synthetic parts" },
  { n: 44, leg: "vercel-golden", title: "MCP resource links (draft.5): resource-link-gpt6sol/vercel's linking-call tool.done holds exactly one resource-link whose members equal the native resource_link part's, the blocks in native order, and no provider-raw for that link", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.44(vercel-golden)" },
  { n: 44, leg: "pi", title: "MCP resource links (draft.5)", disposition: "N/A", evidence: "none", citation: "§8.0 item 31 applicability: a Pi tool result's content parts are text and image; the pi facet receives no MCP link part and emits none into tool.done.content" },
  { n: 45, leg: "scan", title: "Host records are side metadata (draft.5): on every claude-agent-sdk golden no event's providerMetadata has a top-level member named a host-record key (the wrapper keys, resourceLinks, the denial keys, the notice siblings)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.45(scan), a scan of every corpus/*/claude.agjson.json" },
  { n: 45, leg: "resourceLinks", title: "Host records are side metadata (draft.5): resource-link-sonnet5's adopted tool.done carries _meta[\"anthropic/resourceLinks\"] deep-equal to the native tool_use_result.resourceLinks and no providerMetadata member", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.45(resourceLinks)" },
  { n: 45, leg: "message-metadata", title: "Host records are side metadata (draft.5): multi-result-sonnet5's native user_message_uuid / user_message_uuids values each appear verbatim in the folded AgMessage.metadata of that frame's message (a tool-first frame lands them on a message.metadata event)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.45(message-metadata)" },
  { n: 45, leg: "claude-host-record", title: "Host records are side metadata (draft.5, §2.1): subagent-fg-sonnet5's Agent tool.done carries _meta[\"anthropic/agentOutput\"] deep-equal to the native tool_use_result minus content and prompt, and no providerMetadata member agentOutput", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.45(claude-host-record)" },
  { n: 45, leg: "reducer", title: "Host records are side metadata (draft.5): on every corpus golden, a fold with every _meta member and every message.metadata event removed yields turns[*].usage and messages[*].usage deep-equal to the full fold (a reducer never sums a host record's usage)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.45(reducer), reference reduce() over every corpus/*/*.agjson.json" },
  { n: 45, leg: "synthetic", title: "Host records are side metadata (draft.5): one synthetic leg per key the corpus never shows (usage_report, context_usage, resume_reason, aborted, supersedes, the three denial keys, the three notice siblings), each on its _meta target and on no providerMetadata; the tool-first frame lands on message.metadata; resumed_from_incomplete_thinking stays on providerMetadata", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/index.test.ts \"createClaudeNormalizer — §10 item 45: host records ride _meta, never providerMetadata (draft.5)\"" },
  { n: 45, leg: "openai", title: "Host records are side metadata (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: the keys are the claude-agent-sdk facet's; the reducer leg binds every fold" },
  { n: 45, leg: "adk", title: "Host records are side metadata (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: the keys are the claude-agent-sdk facet's; the reducer leg binds every fold" },
  { n: 45, leg: "vercel", title: "Host records are side metadata (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: the keys are the claude-agent-sdk facet's; the reducer leg binds every fold" },
  { n: 46, leg: "openai", title: "OpenAI handoff round release (draft.5, §8.0 item 14): legs a–e (the two-transfer stream releases the source round at handoff_occurred with its deferred outcome and usage; a late c2 output rides ext, never a tool.done; an early c2 output drains the round; a pending program call keeps it deferred), f′ (an acknowledged call keeps the round deferred; flush → message.end{U} then turn.abort), g (f's late output drains to turn.done{success, U}, with and without c2), h (an approval-pending call → turn.done{paused} naming only f's ask) and i (an unmapped run-item counts as a run-item)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"createOpenaiNormalizer — HO-P handoff round release (§8.0 item 14)\" (its \"§10.44 leg …\" cases carry the item's pre-landing number)" },
  { n: 46, leg: "golden", title: "OpenAI handoff round release (draft.5): handoff-parallel-gpt6sol folds with no resync and no turn.abort; the run's turn closes success with usage on its turn.done, and the response's message.end before it carries that response's usage; the ignored transfer keeps a tool.start with no tool.done and one ext.openai.dropped-call before the source terminal", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.46(golden)" },
  { n: 46, leg: "openai-failed-transfer", title: "OpenAI handoff round release (draft.5, §8.0 item 14; failed-transfer legs rc.5): fed the failed-transfer stream as @openai/agents-core 0.22.0 builds it, the push that consumes c1's tool_output emits c1's tool.done, then the source round's message.end without usage, then exactly one turn.done{success, U} for the source turn, all before the next response's turn.start; no tool.done for c2 from push() or flush(); flush() emits no event naming the source turn; the fold has needsResync false and c2 as a tool-call block with no tool-result", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.46(failed-transfer), over the engine fixture fixtures/openai-handoff/two-transfers-first-fails; the facet legs openai-agents/src/index.test.ts \"two transfers, §10.46 failed-transfer leg: the executed result of the first releases the source round in its own push — c1's tool.done, the ignored call carried as ext.openai.dropped-call, message.end without usage, one turn.done{success, U} — before the next response's turn.start; c2 never gets a tool.done\" and \"two transfers (the terminal lists both calls), §10.46 failed-transfer leg: the executed result of the first releases the source round in its own push — c1's tool.done, the ignored call carried as ext.openai.dropped-call, message.end without usage, one turn.done{success, U} — before the next response's turn.start; c2 never gets a tool.done\"" },
  { n: 46, leg: "openai-failed-transfer-no-next", title: "OpenAI handoff round release (draft.5, §8.0 item 14; failed-transfer legs rc.5): fed the failed-transfer stream cut after c1's tool_output, that push ends the source reply the same way and flush() aborts the run's turn, as the stream was cut", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.46 failed-transfer leg, cut after c1's executed result: the source reply ends in that push, and flush aborts the run's turn, as the stream was cut\"" },
  { n: 46, leg: "openai-failed-transfer-late-result", title: "OpenAI handoff round release (draft.5, §8.0 item 14; failed-transfer legs rc.5): a tool_output for c2 directly after c1's, once carrying executionStatus executed and once carrying none, yields no tool.done for c2 and no resync", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.46 failed-transfer leg, a late result for the ignored call stamped executed directly after c1's: no tool.done for it (ext.openai.dropped-call result-after-release); no park\" and \"§10.46 failed-transfer leg, a late result for the ignored call with no executionStatus directly after c1's: no tool.done for it (ext.openai.dropped-call result-after-release); no park\"" },
  { n: 46, leg: "openai-failed-transfer-negatives", title: "OpenAI handoff round release (draft.5, §8.0 item 14; failed-transfer legs rc.5): c1's tool_output carrying no executionStatus, and the stream without handoff_requested c1 — c1's tool.done lands, push() emits neither the source round's message.end nor a terminal for the source turn, and flush() emits message.end{U} then exactly one turn.abort stream-truncated", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.46 failed-transfer negative legs: c1's result with no executionStatus, or no handoff_requested for c1 — c1's tool.done lands, nothing is released, and flush closes the source round message.end{U} then one turn.abort stream-truncated\"" },
  { n: 46, leg: "openai-failed-transfer-sibling-pending", title: "OpenAI handoff round release (draft.5, §8.0 item 14; failed-transfer legs rc.5): a third function_call f with tool_called and no output before c1's tool_output keeps the close deferred — no tool.done for c2 or f; flush() emits message.end{U} then exactly one turn.abort stream-truncated", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.46 failed-transfer leg, a sibling function call acknowledged (tool_called) and still pending: c2 stops being pending, nothing is released, no tool.done for c2 or f, and flush closes the source round message.end{U} then one turn.abort stream-truncated\"" },
  { n: 46, leg: "openai-failed-transfer-other-kind-pending", title: "OpenAI handoff round release (draft.5, §8.0 item 14; failed-transfer legs rc.5): a shell_call s with tool_called and no output before c1's tool_output stays pending — push() emits neither the source round's message.end nor a terminal for the source turn; flush() emits message.end{U} then exactly one turn.abort stream-truncated", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.46 failed-transfer leg, a pending shell_call of the source round (tool_called, no output): the second trigger leaves it pending, and flush closes the source round message.end{U} then one turn.abort stream-truncated\"" },
  { n: 46, leg: "openai-failed-transfer-sibling-drains", title: "OpenAI handoff round release (draft.5, §8.0 item 14; failed-transfer legs rc.5): with tool_called f before c1's tool_output and f's tool_output directly after it, the push that consumes f's tool_output emits f's tool.done, message.end without usage, then exactly one turn.done{success, U}; no tool.done for c2; no resync", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.46 failed-transfer leg, the sibling's result lands after c1's: that push closes the source round — f's tool.done, message.end without usage, one turn.done{success, U}; c2 never gets a tool.done; no park\"" },
  { n: 46, leg: "claude", title: "OpenAI handoff round release (draft.5)", disposition: "N/A", evidence: "none", citation: "§8.0 item 14 applicability: the release binds OpenAI-Agents-targeting normalizers" },
  { n: 46, leg: "adk", title: "OpenAI handoff round release (draft.5)", disposition: "N/A", evidence: "none", citation: "§8.0 item 14 applicability: the release binds OpenAI-Agents-targeting normalizers" },
  { n: 46, leg: "vercel", title: "OpenAI handoff round release (draft.5)", disposition: "N/A", evidence: "none", citation: "§8.0 item 14 applicability: the release binds OpenAI-Agents-targeting normalizers" },
  { n: 47, leg: "reducer", title: "Cross-invoke tool result (draft.5, §5.0 INV-XINV): a paused invoke then a 0-restart invoke landing tool.done {turnId, messageId:\"x:result\"} and closing its turn folds with no resync, the result in a role:\"tool\" message of the second turn; one tool-call and one tool-result for the id in different turns", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.47(reducer), reference Reducer + reduce()" },
  { n: 47, leg: "reducer-reuse", title: "Cross-invoke tool result (draft.5): four invokes reusing toolCallId x, each landing invoke closing its turn, its turnId unique and its messageId \"<turnId>:x:result\", fold with no resync into two role:\"tool\" messages, each in its landing invoke's turn", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.47(reducer-reuse)" },
  { n: 47, leg: "pair-openai", title: "Cross-invoke tool result (draft.5): approval-tool-gpt6sol with its resume-approve and resume-reject goldens — each invoke and the pair through one Reducer fold with no resync; the resume has no tool.start and exactly one tool.done for the carried callId, in its own turn, on a messageId the earlier invoke never used, as a role:\"tool\" message; the earlier turn record unchanged", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.47(pair-openai) over the enrolled goldens" },
  { n: 47, leg: "pair-claude", title: "Cross-invoke tool result (draft.5): defer-tool-sonnet5 with its resume-allow and resume-deny goldens — the same id and fold assertions; the allowed resume lands outcome ok and the denied resume outcome denied with neither errorText nor isError", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.47(pair-claude) over the committed goldens (the resume legs are enrolled in replay at the cohort's regen)" },
  { n: 47, leg: "pair-claude-paused-close", title: "Claude deferred pause (draft.5, §8.0 item 32): the deferring invoke's last terminal is turn.done{paused, finishReason paused, no finishReasonRaw} from push() with exactly one approval ask naming the deferred id, preceded by a hitl.ask with the same askId", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.47(pair-claude-paused-close) over the defer-tool-sonnet5 golden (red until the cohort's claude-agent-sdk change and its regen land)" },
  { n: 47, leg: "pair-vercel", title: "Cross-invoke tool result (draft.5): a streamText call whose initial pass settles a prior call's approval, as a synthetic pair — the prior-call result lands as a role:\"tool\" message on messageId \"<toolCallId>:result\" with no resync", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"§10 item 47 leg pair-vercel (c20; flipped from the 0.7.x KNOWN GAP): after a prior invoke that opened the calls, both prior-call results fold into role:'tool' messages of this invoke's turn, through one Reducer, without parking\" (landed as c56f88d)" },
  { n: 47, leg: "adk", title: "Cross-invoke tool result (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: item 47 names no ADK pair and binds one tool-call and one tool-result block for the id, while the live ADK credential pair holds two tool-result blocks; the ADK resume pairs are committed under fixtures/adk-resume, and adk-pause.test.ts \"§10 item 47 (ADK): a cross-invoke tool result over the live resume pairs\" is the receipt for the cross-invoke messageId fix; the row flips with the item text" },
  { n: 50, leg: "fold", title: "Cache-inclusive inputTokens and per-object usage scope (draft.5): an Anthropic result frame usage {2, 6858, 187, 73}, cost 0.0166347, modelUsage {6, 13716, 4061, 275, 0.0156577} → a turn terminal usage {7047, 6858, 187, 73, costUsd 0.0166347, costScope query}, cumulative not true, byModel {17783, 13716, 4061, 275, 0.0156577, cumulative true}; both cache counters absent → inputTokens 2 and no cache key", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.50(fold), facet-driven via createClaudeNormalizer" },
  { n: 50, leg: "replay", title: "Cache-inclusive inputTokens and per-object usage scope (draft.5): on every replay golden every AgUsage at any depth carrying a cache counter satisfies inputTokens >= cacheRead + cacheWrite; on every Claude golden the exact native equality, no cumulative:true on a turn terminal, costScope query beside costUsd, cumulative:true on every byModel entry, no placeholder message.end outputTokens without stream events, partials-sonnet5 143 + 45 == 188", disposition: "COVERED-BY", evidence: "corpus", citation: "replay.test.ts \"usage obeys the draft.5 inclusion rules (cache-inclusive inputTokens; the claude flags, costScope and exact native sums)\" (assertUsageInclusion, in each of the four replay CI gates) for the corpus scans; the placeholder omission and the streamed twin are pinned in claude-agent-sdk/src/index.test.ts, describe \"createClaudeNormalizer — draft.5 usage accounting\" (\"message level, no partials: … the placeholder outputTokens omitted\", \"message level, streamed: message_delta's real output count is kept …\") and the acceptance-bar test of describe \"createClaudeNormalizer — stream_event partials (workspace#7)\"" },
  { n: 50, leg: "scope", title: "Cache-inclusive inputTokens and per-object usage scope (draft.5): over multi-result-sonnet5's two terminals the top-level outputTokens are 59 and 59, costUsd is non-decreasing, every byModel counter is non-decreasing, and the last byModel outputTokens equals 59 + 59", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.50(scope), the cassette driven through createClaudeNormalizer" },
  { n: 50, leg: "consumer", title: "Cache-inclusive inputTokens and per-object usage scope (draft.5): a turn.done usage carrying costScope, a cumulative:true byModel entry and a totalTokensRaw beside its totalTokens survives ingestAgEvents + reduce() verbatim into turns[0].usage, and AgEvent.parse keeps both keys", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.50(consumer), beside the nested pass-through case" },
  { n: 50, leg: "openai", title: "Cache-inclusive inputTokens and per-object usage scope (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: the exact-equality, flag, costScope and placeholder legs are the claude-agent-sdk facet's; the depth-any >= scan binds this producer's goldens through the replay leg" },
  { n: 50, leg: "adk", title: "Cache-inclusive inputTokens and per-object usage scope (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: the exact-equality, flag, costScope and placeholder legs are the claude-agent-sdk facet's; the depth-any >= scan binds this producer's goldens through the replay leg" },
  { n: 50, leg: "vercel", title: "Cache-inclusive inputTokens and per-object usage scope (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: the exact-equality, flag, costScope and placeholder legs are the claude-agent-sdk facet's; the depth-any >= scan binds this producer's goldens through the replay leg" },
  { n: 48, title: "Record events on unopened turns (draft.5, §5.0 INV-OWNER): for each of the six record events — alone: no record, no resync; before its turn.start: one record with the opener's thread and the landing; after a turns-less snapshot naming the turn by message: one record with that thread; message.start alone gives display.required its record; a tool.done into a held turn parks and creates no message; a turnId-less turn.error after a closed turn parks and leaves usage/outcome; no record or message carries a thread no event carried (vectors + every corpus golden)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.48 (a)-(h), reference Reducer + reduce(); the hold/adopt/cap unit vectors in core reduce.test.ts describe \"draft.5 §5.0 INV-OWNER: a record event for a turn whose thread is not known is held, and lands on that turn's thread\"" },
  { n: 49, title: "Opener first for record events (draft.5): on every replay golden, each prompt.blocked / guardrail.result / agent.capabilities / source / handoff / display.required names, or resolves by messageId to, a turn a turn.start or subagent.start opened earlier in that invoke (types with no corpus instance pass vacuously and are counted)", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.49(producers), a scan of every corpus/*/*.agjson.json" },
  { n: 51, title: "Persistable projection (draft.5; memory scopes draft.6): toPersistable omits every turn's displayRequired[] and every memory record whose scope is neither thread nor declared (absent = none), toPersistableWithReport reports each omitted record by (scope, key) in fold order, and changes nothing else; the fold is not mutated; on every replay golden the projection equals the fold with displayRequired and every non-thread memory record omitted, and the report is empty", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.51, reduce-level" },
  { n: 52, leg: "claude", title: "No provider credit token (draft.5, §13.10): a complete assistant frame whose stop_details holds fallback_credit_token at the top and at depth, a tool_result_meta remedy holding the same key, and a tool call whose input holds it as user content → no occurrence of the token value in the events or the fold; stop_details carried less every token with recommended_model verbatim; the tool_result block's _meta entry less the key; the tool call's input keeps the user-authored key", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.52(claude), facet-driven via createClaudeNormalizer + Reducer; the remedy leg runs on the landed claude tool_result_meta carry" },
  { n: 52, leg: "vercel", title: "No provider credit token (draft.5): a finish step whose providerMetadata.anthropic.stopDetails holds fallback_credit_token / fallbackCreditToken at the top and at depth → no occurrence in the events or the fold; the step's folded message metadata.stopDetails carries the object less every token with recommendedModel verbatim", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.52(vercel), facet-driven via createVercelNormalizer" },
  { n: 52, leg: "openai", title: "No provider credit token (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: no Anthropic stop_details surface on the openai-agents wire" },
  { n: 52, leg: "adk", title: "No provider credit token (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: no Anthropic stop_details surface on the google-adk wire" },
  { n: 53, leg: "a", title: "Reported-fix carriage and durability (draft.5, §8.0 item): (a) the CLI's tool_result_meta entry rides tool.done._meta[\"anthropic/toolResultMeta\"], merged beside an MCP sibling key, a tool-authored key under the reserved prefix dropped, none of it under providerMetadata", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.53(a), facet-driven via createClaudeNormalizer" },
  { n: 53, leg: "b", title: "Reported-fix carriage and durability (draft.5): (b) the six remedy-shaped host-only wrapper keys (api_error, api_error_params, api_error_code, error_details, advisor_model, attribution_agent) fold by their wire names onto the first block's _meta when the frame opens with text, else onto the message via message.metadata; none under providerMetadata", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.53(b), facet-driven via createClaudeNormalizer" },
  { n: 53, leg: "c", title: "Reported-fix carriage and durability (draft.5): (c) a complete assistant frame's non-null stop_details closes with turn.done{messageId, messageMetadata:{stop_details}} naming that message; the folded messageMetadata deep-equals it", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.53(c), facet-driven via createClaudeNormalizer" },
  { n: 53, leg: "d", title: "Reported-fix carriage and durability (draft.5): (d) an OpenAI response error carrying misalignment yields, before the turn.error, one role:notice noticeSource:adapter message whose text is detailed_explanation and whose block _meta[\"openai/misalignment\"] deep-equals the native object; with none, no notice", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.53(d), facet-driven via createOpenaiNormalizer" },
  { n: 53, leg: "e", title: "Reported-fix carriage and durability (draft.5): (e) an ADK waiting credential request yields one hitl.ask{kind:auth} per pending request in the paused asks[] and no turn.error", disposition: "COVERED-BY", evidence: "fixture-only", citation: "spec-conformance.test.ts describe \"§10.25 — framework pause and completion closure…\" legs (fold)+(answer-id) over fixtures/adk-pause (plain-credential, plain-credential-authuri, wf-functionnode-credential); google-adk/src/index.test.ts item-12 map path; thin re-assertion in §10.53(e)" },
  { n: 53, leg: "f", title: "Reported-fix carriage and durability (draft.5): (f) a tool result whose structuredContent and own _meta carry a remedy-shaped object with a URL, with no CLI entry, yields no key under the reserved anthropic/ prefix and that URL in no harness carrier (reserved-prefix _meta, message.metadata, ext.*); the tool's own _meta rides as tool content", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.53(f), facet-driven via createClaudeNormalizer" },
  { n: 53, leg: "g", title: "Reported-fix carriage and durability (draft.5): (g) for each of (a)–(d), a fresh reducer fed a messages.snapshot built from the first fold's result yields a structurally equal result with no resync (INV-FOLD)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.53(g), reduce-level" },
  { n: 53, leg: "vercel", title: "Reported-fix carriage and durability (draft.5)", disposition: "N/A", evidence: "none", citation: "no remedy or stopDetails carry at this version; §10 preamble applicability" },
  { n: 54, leg: "reducer", title: "Error-outcome retriable (draft.5): turn.error{retriable:false} folds outcome.retriable false on both reducers; an absent retriable stays absent (never coerced to false); a non-terminal error{retriable:true} before the turn.error never folds", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.54(reducer), reference Reducer + reduce()" },
  { n: 54, leg: "claude", title: "Error-outcome retriable (draft.5): the two committed Claude API-error goldens each fold exactly one errored turn with outcome.retriable false", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.54(claude) over corpus api-error-auth and defer-tool-sonnet5-resume-unavailable" },
  { n: 54, leg: "openai", title: "Error-outcome retriable (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: no committed golden carries turn.error.retriable" },
  { n: 54, leg: "adk", title: "Error-outcome retriable (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: no committed golden carries turn.error.retriable" },
  { n: 54, leg: "vercel", title: "Error-outcome retriable (draft.5)", disposition: "N/A", evidence: "none", citation: "§8 applicability: the facet maps isRetryable onto turn.error.retriable; no committed golden carries it" },
  { n: 55, leg: "claude", title: "Host-supplied partition root (draft.5, §8.0 Partition root): createClaudeNormalizer({ threadId: T }) fed every replay golden's natives stamps T on every threadId-bearing event and on no turnId/parentTurnId; reduce() roots every turn, message and artifact at T with no resync; without the option the output equals the committed golden", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.55(claude) over every replay golden of the facet" },
  { n: 55, leg: "openai", title: "Host-supplied partition root (draft.5, §8.0 Partition root): createOpenaiNormalizer({ threadId: T }) fed every replay golden's natives stamps T on every threadId-bearing event and on no turnId/parentTurnId; reduce() roots every turn, message and artifact at T with no resync; without the option the output equals the committed golden", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.55(openai) over every replay golden of the facet" },
  { n: 55, leg: "adk", title: "Host-supplied partition root (draft.5, §8.0 Partition root): createAdkNormalizer({ threadId: T }) fed every replay golden's natives stamps T on every threadId-bearing event and on no turnId/parentTurnId; reduce() roots every turn, message and artifact at T with no resync; without the option the output equals the committed golden", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.55(adk) over every replay golden of the facet" },
  { n: 55, leg: "vercel", title: "Host-supplied partition root (draft.5, §8.0 Partition root): createVercelNormalizer({ threadId: T }) fed every replay golden's natives stamps T on every threadId-bearing event and on no turnId/parentTurnId; reduce() roots every turn, message and artifact at T with no resync; without the option the output equals the committed golden", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.55(vercel) over every replay golden of the facet" },
  { n: 55, leg: "pi", title: "Host-supplied partition root (draft.5, §8.0 Partition root): createPiNormalizer({ threadId: T }) fed every replay golden's natives stamps T on every threadId-bearing event and on no turnId/parentTurnId; reduce() roots every turn, message and artifact at T with no resync; without the option the output equals the committed golden", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.55(pi) over every replay golden of the facet" },
  { n: 56, title: "Memory record metadata (draft.8): memory.write._meta lands on the AgMemoryRecord (value replaces whole, patch replaces _meta only when carried); an undeclared top-level member never reaches the record; incremental == batch; the persistable projection and the stored-record reader keep _meta", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.56, reference reduce() + Reducer + toPersistable + readStoredAgMemoryRecords (the core pair: AgMemoryRecord._meta + the memory.write SET/PATCH arms)" },
  { n: 57, title: "ADK prompt block → prompt.blocked (rc.1): each errorCode-only prompt-block event of an open turn records one prompt.blocked before the turn's terminal; response-level blocks, other error codes, events with content, relayed events record none; an event after a bare success close records on the turn it opens, never on the closed one; the reference, not configured for the host-completion event, closes the turn of a bare {errorCode, usageMetadata} event turn.done success from push() after its record — finishReason safety_blocked for SAFETY, other for OTHER, unknown with finishReasonRaw JAILBREAK for JAILBREAK (binding the reference only); reduce() lands promptBlocked per turn a record names", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.57 via createAdkNormalizer over synthetic non-streaming natives shaped as ADK 2.1.0's createLlmResponse builds them (a Gemini API attempt on 2026-09-27 reached only response-level blocks, StreamingMode NONE and SSE; Vertex AI not attempted; the ADK Live and Interactions paths do not carry the shape at 2.1.0); the reference-close legs \"(j) bare, {errorCode:SAFETY, usageMetadata} with no errorMessage, finishReason, content parts, branch or node info, no ask pending and no earlier invocation error → push() on that event closes its turn turn.done{success} after the record: finishReason safety_blocked, no finishReasonRaw\", \"(k) the same bare shape with errorCode OTHER → turn.done{success} from push() after the record: finishReason other, no finishReasonRaw\", \"(l) the same bare shape with errorCode JAILBREAK → turn.done{success} from push() after the record: finishReason unknown, finishReasonRaw JAILBREAK byte for byte\"; facet legs: google-adk/src/index.test.ts \"a prompt-block event records prompt.blocked before the turn's unchanged terminal, with no safety\", \"the same event with an errorMessage records prompt.blocked before its turn.error\", \"an unmapped treated value (OTHER, IMAGE_SAFETY, JAILBREAK, BLOCK_REASON_UNSPECIFIED) records reason …other… with reasonRaw verbatim\", \"a response-level block, a non-block errorCode or content parts is not a prompt block: no record\", \"one record per block event: three block events record three, in one turn with the host-completion event and in three turns without it, each before its turn's terminal\", \"a prompt block while an ask is pending is recorded, and the turn still closes paused\", \"an event carrying promptFeedback and a prompt-block errorCode is recorded once, from its promptFeedback\", \"a prompt block inside a Workflow node is recorded, and the host-fed error closes the turn\", \"two identical block events inside a Workflow node record two prompt.blocked while the turn is open, and the same event after the terminal records none\", \"ADK_PROMPT_BLOCK_REASONS holds genai's eight BlockedReason values and the Gemini API's BLOCK_REASON_UNSPECIFIED\"; the relay leg: spec-conformance.test.ts \"an event relayed from a remote agent (a2a:response in customMetadata) yields no prompt.blocked, and the same event unrelayed yields one\"" },
  { n: 58, leg: "openai-content-filter", title: "Block finish reason whatever the outcome (rc.1): an OpenAI Agents content_filter round, fed in the order the Responses model delivers it (ending at response.incomplete), closes with exactly one turn.done carrying safety_blocked; every event passes producer-strict AgEvent validation, reduce() needs no resync and the turn record carries the mapped finishReason", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"recorded order: a content_filter round closes once, turn.done error with finishReason safety_blocked and the safety signal\"; the parse, fold and record checks re-asserted in spec-conformance.test.ts §10.58(openai-content-filter)" },
  { n: 58, leg: "openai-refusal", title: "Block finish reason whatever the outcome (rc.1): an OpenAI Agents refusal round, fed in the order the Responses model delivers it (response.completed before its message_output_created run-item), closes with exactly one turn.done carrying refusal; every event passes producer-strict AgEvent validation, reduce() needs no resync and the turn record carries the mapped finishReason", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"recorded order: a refusal round closes once, turn.done success with finishReason refusal, read from the response.completed output\"; the parse, fold and record checks re-asserted in spec-conformance.test.ts §10.58(openai-refusal)" },
  { n: 58, leg: "openai-refusal-incomplete", title: "Block finish reason whatever the outcome (rc.1): an OpenAI Agents refusal whose response also ends incomplete closes with exactly one turn.done and no other terminal, carrying refusal when the reply was cut at the token limit and safety_blocked when it was filtered (the mapping names the combined terminal; the specification does not rank two block signals on one terminal), with outcome error in both, every event valid and a clean fold", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.58(openai-refusal-incomplete)" },
  { n: 58, leg: "openai-deferred", title: "Block finish reason whatever the outcome (rc.1): an OpenAI Agents refusal deferred behind a pending call ends after that call's tool.done, and the run's one turn carries the finish reason of the reply that ends the run; every event passes producer-strict AgEvent validation, reduce() needs no resync and the turn record carries the mapped finishReason", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"recorded order: a refusal round deferred behind a pending call ends after that call's tool.done, and the turn has the finish reason of the reply that ends the run\"; the parse, fold and record checks re-asserted in spec-conformance.test.ts §10.58(openai-deferred)" },
  { n: 58, leg: "adk", title: "Block finish reason whatever the outcome (rc.1): an ADK blocked final (errorCode and finishReason, no content, no errorMessage), for each of the eight values the mapping sends to safety_blocked, closes with exactly one turn.done carrying safety_blocked; every event passes producer-strict AgEvent validation, reduce() needs no resync and the turn record carries the mapped finishReason", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/index.test.ts \"a blocked final as ADK builds it (errorCode and finishReason, no content, no errorMessage), for each of the eight block values, closes exactly one turn.done safety_blocked; every event parses and the fold does not park\"; the parse, fold and record checks re-asserted in spec-conformance.test.ts §10.58(adk)" },
  { n: 58, leg: "adk-host-completion", title: "Block finish reason whatever the outcome (rc.1): with host completion, an ADK stashed blocked final of each block value is released by the host-completion event as exactly one turn.done carrying safety_blocked; every event passes producer-strict AgEvent validation, reduce() needs no resync and the turn record carries the mapped finishReason", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/index.test.ts \"with host completion, the stashed blocked final of each block value is released by the host-completion event as the same one turn.done safety_blocked\"; the parse, fold and record checks re-asserted in spec-conformance.test.ts §10.58(adk-host-completion)" },
  { n: 58, leg: "vercel", title: "Block finish reason whatever the outcome (rc.1): a Vercel AI SDK content-filter finish, in fullStream order, closes with exactly one turn.done carrying safety_blocked; every event passes producer-strict AgEvent validation, reduce() needs no resync and the turn record carries the mapped finishReason", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"content-filter closes the turn with exactly one turn.done carrying safety_blocked; every event passes producer-strict AgEvent parse; reduce() needs no resync and the turn record's finishReason is safety_blocked\"; the parse, fold and record checks re-asserted in spec-conformance.test.ts §10.58(vercel)" },
  { n: 58, leg: "claude", title: "Block finish reason whatever the outcome (rc.1): a Claude Code CLI refusal the CLI does not retry, in the bundle-read order and on the streaming path, closes with exactly one turn.done carrying refusal; every event passes producer-strict AgEvent validation, reduce() needs no resync and the turn record carries refusal", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/index.test.ts \"the bundle-read order (non-streaming) closes exactly one turn.done{error outcome, finishReason refusal, safety}; every event parses producer-strict; the fold records finishReason refusal; a following round without a refusal closes stop\" and \"the streaming path (content, then the refusal): the refused response's stream events, the notice and the synthetic frame close exactly one turn.done refusal; every event parses producer-strict; the fold records finishReason refusal; a following round without a refusal closes stop\"; the parse, fold and record checks re-asserted in spec-conformance.test.ts §10.58(claude)" },
  { n: 59, leg: "openai-round", title: "OpenAI built-in round and hosted-MCP approval (rc.1): a round whose response lists a web_search_call, an mcp_call and a message closes once with turn.done success and its usage, its built-in calls in its own turn, and no turn.abort", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"in the order the SDK streams it, a round's hosted calls attach to their own round: web_search and mcp_call land in turn_resp_*, which closes success after them, and no other turn opens\"; openai-hosted.test.ts \"hosted-websearch-mcp-complete: the round closes success after its calls\"" },
  { n: 59, leg: "openai-naming", title: "OpenAI built-in round and hosted-MCP approval (rc.1): a hosted mcp_call and an mcp_approval_request name the MCP tool (providerData.name) in tool.start with its server_label as serverName, and the mcp_call's tool.args.assembled is its arguments parsed as JSON", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.59, over the engine fixtures hosted-websearch-mcp-complete and hosted-mcp-approval; the facet legs openai-agents/src/index.test.ts \"an MCP call and an MCP approval request name the MCP tool (providerData.name) in tool.start, with the item's type in providerMetadata\" and \"in the order the SDK streams it, a hosted mcp_call carries its arguments as tool.args.assembled and its server_label as tool.start.serverName\"" },
  { n: 59, leg: "openai-error", title: "OpenAI built-in round and hosted-MCP approval (rc.1): a resolved mcp_call with no providerData.status and a non-null providerData.error, an object or an empty string, closes its tool.done with outcome error", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"an mcp_call with a non-null providerData.error closes with outcome error, an object or an empty string, with no status\"" },
  { n: 59, leg: "openai-approval", title: "OpenAI built-in round and hosted-MCP approval (rc.1): two mcp_approval_request items stay pending calls named by the MCP tool, with no tool.done, and the round flushes one turn.done paused whose asks are approval_<request id> with toolCallId the request id, and its usage", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"in the order the SDK streams it, a round's hosted-MCP approval requests stay pending: each tool.start names the MCP tool, no tool.done fires for either, and the round flushes paused naming approval_<request id> for each\"; openai-hosted.test.ts \"hosted-mcp-approval: each request stays a pending call, and the round closes paused at flush with one ask per request\"" },
  { n: 59, leg: "openai-answer", title: "OpenAI built-in round and hosted-MCP approval (rc.1): an approval answered in the same invoke closes its request once (ok or denied) with no hitl.ask of its own, and on the resuming invoke an answer closes it once, ok or denied, per INV-XINV; each invoke folded alone and the pair through one reducer leave needsResync false", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"in the order the SDK streams it, two same-invoke approval answers (onApproval) close their requests ok and denied: the first message ends at its last answer, before the second starts\" and \"in the order the SDK streams it, a resumed invoke's leading approval answers close their requests, ok and denied, in turn_<stem>_c<mark of first request id>, and the resumed response's message.start keeps its model; each invoke and the pair fold clean\"; openai-hosted.test.ts \"hosted-mcp-resume (…): the resumed invoke closes the request once (…) under ids invoke 1 never used, and the two invokes fold clean\"; a kept decision answering a later request after its ask: openai-hosted.test.ts \"hosted-mcp-sticky-…: a kept decision answers a later request of the same server tool in its own round, after its ask, and the round closes success\"" },
  { n: 59, leg: "openai-client", title: "OpenAI built-in round and hosted-MCP approval (rc.1): the message of a client-executed built-in call ends only after its tool_output lands, and the next response's message is in the same turn", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-hosted.test.ts \"shell-call-second-round: one turn, the first message ending after the shell call, and nothing is aborted\"" },
  { n: 59, leg: "openai-release", title: "OpenAI built-in round and hosted-MCP approval (rc.1): a response that lists a web_search_call for which no run-item streams, followed by the invoke's next model response, ends its message before the next response's message.start", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"a listed built-in call whose run-item never streams stops holding its message at the next response.created, which keeps its own\"" },
  { n: 59, leg: "openai-function-not-released", title: "OpenAI built-in round and hosted-MCP approval (rc.1; leg rc.5): a round with usage U whose raw items and terminal response.output hold a function_call with no run-item before the next response starts (whose usage is not U) emits no terminal before that response's turn.start, and the push that consumes the call's tool_output emits its tool.done naming the round's turn, then the round's message.end, then exactly one turn.done{success, U} for the round's turn", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.59 function-call leg: a function_call with no run-item when the next response starts keeps its round open across that response; its tool_output then closes the round in that push — tool.done on the round's turn, message.end, one turn.done{success, U}\"" },
  { n: 59, leg: "claude", title: "OpenAI built-in round and hosted-MCP approval (rc.1)", disposition: "N/A", evidence: "none", citation: "§8.0 items 14 and 20 applicability: the built-in lifecycle and its round release bind OpenAI-Agents-targeting normalizers" },
  { n: 59, leg: "adk", title: "OpenAI built-in round and hosted-MCP approval (rc.1)", disposition: "N/A", evidence: "none", citation: "§8.0 items 14 and 20 applicability: the built-in lifecycle and its round release bind OpenAI-Agents-targeting normalizers" },
  { n: 59, leg: "vercel", title: "OpenAI built-in round and hosted-MCP approval (rc.1)", disposition: "N/A", evidence: "none", citation: "§8.0 items 14 and 20 applicability: the built-in lifecycle and its round release bind OpenAI-Agents-targeting normalizers" },
  { n: 59, leg: "openai-card", title: "OpenAI built-in round and hosted-MCP approval (rc.1): the card of a built-in call opens where the stream announces it", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"a tool that the provider runs has its card where the stream announces it, and one result\" and \"one that the stream announces and never delivers keeps its card and gets no result\"" },
  { n: 60, leg: "adk-runs", title: "ADK invocation errors (rc.1): every engine-built run of the item's ADK fixtures, in each streaming mode it has, bare and with the host-completion event, folds without a resync; every opened turn has exactly one terminal and no event after it; no turn of an invocation that met an invocation error closes success after the invocation met it", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"every expected leg has runs in both modes, and every run has an expected leg\"; \"every run folds without a resync, every opened turn has exactly one terminal and nothing after it, and no turn closes as success but, without the host-completion event, the one an answer closes before the first in-band error\"" },
  { n: 60, leg: "adk-errors", title: "ADK invocation errors (rc.1): each in-band invocation error yields exactly one non-terminal error event carrying its errorCode as code, from the push() that received it; an event that item 35 names as repeating one yields none; flush() emits none", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"each in-band invocation error yields exactly one error event, carrying its errorCode, from the push() that received it; an aggregate that repeats one yields none, and flush() yields none\"; \"is not an invocation error and not a repeat of the relayed block: the relayed block yields the only error event, and the turn closes with one turn.error carrying the block's code and usage\"; google-adk/src/index.test.ts \"an in-band error emits its error event from the push() that receives it and closes no turn; a later sub-agent's answer lands in the same turn; the invocation's end closes it turn.error with the error's code and the turn's usage, never success, bare and with host completion\"; \"a later in-band error is a further error with its own error event, and the turn.error keeps the first error's code; a host-terminal event takes precedence and closes the same turn, with no fresh host-error turn\"; \"an event with errorCode and no errorMessage is not an in-band error: no error event, and it closes the turn as before\"; \"the SSE aggregate that repeats the previous event of its author, branch and node path yields no error event, and the call's usage counts once, from the later report; other sources' events may come between\"; \"an in-band error whose previous same-source event carried partial:false, or which carries another code or message, or comes from another source, is a further error: a loop that meets the same block twice reports it twice and counts both calls, and so does a partial:false error right after another\"; \"the relay's closing event that repeats an earlier in-band error of the same source, with the same code, message and usage report and the same a2a:task_id present on both, yields no error event and adds no usage; without a task id on both, with different ids, with another usage report, or without the a2a:request entry or turnComplete, it is a further error\"" },
  { n: 60, leg: "adk-text", title: "ADK invocation errors (rc.1): the text of each message folds once, as it was streamed", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"the text of each message folds once, as it was streamed\"" },
  { n: 60, leg: "adk-close", title: "ADK invocation errors (rc.1): with no signalled pause, and for every listed fixture but the two in which a final response that carries no branch and no ADK node info precedes the first invocation error, the invocation's turn closes with exactly one turn.error after every content event, carrying the host-terminal event's code when one was fed and otherwise the first in-band error's, with usage equal to the field-wise sum of the invocation's usage reports, a repeating event counted once", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"with no signalled pause and no answer closing a turn before the first in-band error, the invocation's turn closes with exactly one turn.error after every content event, carrying the host-terminal event's code when one was fed, else the first in-band error's, and the field-wise sum of the non-partial usage reports with a repeating aggregate counted once\"; \"an invocation that met an in-band error and ends with the host's error carrying usage closes one turn.error with the host's code and the turn's accumulated usage plus the host's, field by field, a total only when both carry one\"; \"a Workflow whose entry runs one agent twice concurrently without a sub-branch, both runs ending on a block: each run's block counts once (twice the block's usage), and the one turn.error carries the first in-band code without the host-terminal event and the thrown error's code with it\"" },
  { n: 60, leg: "adk-early-close-bare", title: "ADK invocation errors (rc.1): for the SequentialAgent whose first sub-agent answers and the LoopAgent whose replying agent precedes its relaying agent, a normalizer not configured for the host-completion event that closed a turn as success on that final response: that turn.done was emitted before the push() that received the first invocation error; every error event and exactly one turn.error, after every content event and carrying the first in-band error's code, name one other top-level turn whose turn.start follows that close; the usage of that turn.done and of that turn.error, an absent usage counting as zero, sum field-wise to the invocation's usage reports", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"without the host-completion event, when an answer closes a first turn as success before the first in-band error, that turn closes turn.done success with the answer's usage, then the invocation's one turn.error closes a second turn last, carrying the first in-band error's code, and the two terminals' usage sums to the non-partial usage reports, an absent usage counting as zero\"" },
  { n: 60, leg: "adk-early-close-host-completion", title: "ADK invocation errors (rc.1): the same two fixtures with the host-completion event fed: one turn, closing turn.error with that sum", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"without the host-completion event, when an answer closes a first turn as success before the first in-band error, that turn closes turn.done success with the answer's usage, then the invocation's one turn.error closes a second turn last, carrying the first in-band error's code, and the two terminals' usage sums to the non-partial usage reports, an absent usage counting as zero\"" },
  { n: 60, leg: "adk-orders", title: "ADK invocation errors (rc.1): the two arrival orders of each ParallelAgent and parallel-Workflow fixture yield the same terminal type and usage, and with one erroring branch the same code", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"the two arrival orders of each ParallelAgent and parallel-Workflow run give the same terminal type and usage, and with one erroring branch the same code\"" },
  { n: 60, leg: "adk-pause", title: "ADK invocation errors (rc.1): when a pause was signalled and the invocation met an invocation error, the asking turn closes turn.done paused with one ask per pending request, and exactly one other top-level turn, opened after that close and carrying one message with no content, closes turn.error; a turn whose pause was not signalled closes with that turn.error and no paused close; in bare mode flush() emits turn.start and message.start only for that error turn", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/in-band-errors.test.ts \"with a signalled pause, the asking turn closes turn.done paused with its asks, then exactly one other top-level turn, opened after that close and carrying one message with no content, closes turn.error; bare, flush() opens no turn or message but that one\"; \"after a signalled pause and an in-band error, a host-terminal event closes the asking turn paused, then the one error turn with the host's code and only the host's usage, on the engine-built runs, bare and with host completion\"; google-adk/src/index.test.ts \"an invocation that met an in-band error and whose pause was signalled closes the asking turn paused with its asks, then one other top-level turn with one message and no content closes turn.error with the first error's code; bare, that error turn's opener is the only one flush() emits\"; \"an ask whose pause was not signalled by the invocation's end closes with the turn.error, never paused\"; \"a host-terminal event after a signalled pause, with or without an in-band error, closes the turn paused, then the error turn with the host's code and only the host's usage\"" },
  { n: 60, leg: "adk-ids", title: "ADK invocation errors (rc.1): two such invokes folded by one reducer yield distinct error-turn ids", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/index.test.ts \"two invokes folded by one reducer give distinct error-turn ids\"" },
  { n: 60, leg: "openai", title: "ADK invocation errors (rc.1): a host-terminal event while an approval round's close is deferred releases that close as a turn.done carrying the deferred round's finishReason, and exactly one other top-level turn closes turn.error", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"a host-terminal event while an approval round's close is deferred releases that round's turn.done paused with its asks, then exactly one other top-level turn closes turn.error with the host's code; two invokes in one fold give distinct error-turn ids\"" },
  { n: 60, leg: "claude", title: "ADK invocation errors (rc.1): no fixture of the item is a Claude Agent SDK run", disposition: "N/A", evidence: "none", citation: "§10 item 60 binds each fixture a normalizer's framework has; its list names ADK and OpenAI Agents runs only" },
  { n: 60, leg: "vercel", title: "ADK invocation errors (rc.1): no fixture of the item is a Vercel AI SDK run", disposition: "N/A", evidence: "none", citation: "§10 item 60 binds each fixture a normalizer's framework has; its list names ADK and OpenAI Agents runs only" },
  { n: 61, leg: "adk", title: "ADK relay bookkeeping off carries (rc.1): in one fold of fresh synthetic natives (a relayed event completing a turn, one not completing one, one whose only unmapped value is a customMetadata of the five keys, and an unmappable native under either spelling), no secret leaf of a2a:request, a2a:response, a2a:task_id or a2a:context_id reaches an emitted event or a text block's deltas; other entries ride byte-identical; the stream and its fold deep-equal those from the natives without the five keys", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.61, facet-driven via createAdkNormalizer; the replay goldens: replay.test.ts \"agjson deep-equals the committed adk.agjson.json snapshot\"; the facet legs google-adk/src/index.test.ts \"a relayed event's other customMetadata entries ride in the provider-raw carry, without the four relay entries; the pushed native is not changed\"; \"a relayed event without turnComplete that carries the relay entries (a chained chunk) carries none of them\"; \"a customMetadata that held only the relay entries is not carried at all, and adds no provider-raw block\"; \"a native that is not an ADK event rides ext.google.unparsed without the relay entries: its other customMetadata entries stay, and a customMetadata left empty is dropped; the pushed native is not changed\"; \"an event serialized from Python (snake_case custom_metadata, no content) rides ext.google.unparsed without the relay entries: its other entries stay; the pushed native is not changed\"; \"a relayed event whose a2a:response records a task at completed with no status message carries none of the relay entries; its other entries ride\"" },
  { n: 61, leg: "claude", title: "ADK relay bookkeeping off carries (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 61 binds normalizers targeting ADK: no A2A relay surface" },
  { n: 61, leg: "openai", title: "ADK relay bookkeeping off carries (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 61 binds normalizers targeting ADK: no A2A relay surface" },
  { n: 61, leg: "vercel", title: "ADK relay bookkeeping off carries (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 61 binds normalizers targeting ADK: no A2A relay surface" },
  { n: 62, leg: "adk", title: "Relayed request echo omitted (rc.1): each submitted user-role repeat (a streaming status update, a non-blocking task, a task with artifacts, the a2a-sdk 1.x record) under either member spelling reaches the wire in no form, maps as its event with the content parts after the first k removed, and yields one relay-echo-omitted marker inside its turn; every control maps as the same native with its a2a:response removed", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/relay-echo.test.ts \"each repeat, relayed as a streaming status update, a non-blocking task, a task with artifacts, a task converted as thought, the a2a-sdk 1.x record, or through a converter that maps one part to two, under either spelling of the metadata member, reaches the wire in no form: no planted value, raw or in any block's text\"; \"an event carrying a repeat maps exactly as the same event with its content parts after the first k and their long-running ids removed, its markers aside, with no tool.start, tool.done or hitl.ask from the repeat; that stripped event emits no marker\"; \"each such event yields exactly one ext.google.relay-echo-omitted, after its turn's turn.start and before that turn's terminal, whose only member beyond the envelope is the number of parts it omitted\"; \"a non-blocking task whose only content was the repeat, with only the relay's entries in its metadata, yields the marker alone inside its turn, before the terminal that event or the flush emits, and the fold ends clean\"; \"the long-running ids a repeat's calls contributed go with them: a Workflow node's relayed repeat, after an ask of the run, does not signal that ask's pause, as a node's contentless long-running call would\"; \"a task's artifact parts, the first k content parts, map as the same text blocks as with the repeat absent\"; \"a converter that maps one of a submitted task's artifact parts to two content parts leaves more parts than k: the parts after the first k are omitted, and the marker counts them\"; \"over one fold of every instance, push() never throws, every event validates, and the fold ends with no resync and no tool call without its result\"; \"each control (an agent-role submitted status, a user-role working tool result marked as thought or not, no a2a:response, a task at another state, a submitted task converted from its artifact, and the a2a-sdk 1.x record at another state, in the agent's role, or holding an artifact), under either spelling of the metadata member, maps byte for byte as the same native with its a2a:response removed, with no marker\"; \"the user-role tool results relayed while working, (b) and (f), marked as thought or not, keep their tool.done, which folds against its call; one fold of every control ends with no resync and no tool call without its result\"" },
  { n: 62, leg: "claude", title: "Relayed request echo omitted (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 62 binds normalizers targeting ADK: no A2A relay surface" },
  { n: 62, leg: "openai", title: "Relayed request echo omitted (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 62 binds normalizers targeting ADK: no A2A relay surface" },
  { n: 62, leg: "vercel", title: "Relayed request echo omitted (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 62 binds normalizers targeting ADK: no A2A relay surface" },
  { n: 63, title: "Native-selected prototypes (rc.1): each reference normalizer, fed every corpus native of its framework with an own __proto__ member planted at every object node beside a carried sibling, once per value leg (object, null, array, primitive), and natives built with a null prototype or as class instances, emits events with no such member at any depth, ordinary prototypes, and events equal to the unplanted natives'; the emit funnels, the facet-side native read and a string member built by serialising a native value are proven in their own files; no reference framework carries a native RFC-6902 operation, so item 63's patch leg binds none of the four", disposition: "COVERED-BY", evidence: "corpus", citation: "native-member-copy.test.ts describe \"facet events from natives planted with each value kind beside a carried sibling\" (the four value legs and the runtime check) and describe \"facet events from natives built with a null prototype or as class instances\"; the emit funnels: stream-assembler.test.ts describe \"an emitted event holds no own __proto__ member at any depth (§13.7)\"; the native read: wire.test.ts \"a null-prototype node with an own __proto__ key takes the copy: ordinary prototype, the key an own data member, siblings equal\" and \"an ordinary JSON value still takes the fast path by reference (control)\"; the serialised string member: vercel-ai/src/index.test.ts \"the message text, parsed and less the member, equals the unplanted error's\"" },
  { n: 64, leg: "core", title: "Wire-selected prototypes at the fold (rc.1): a reducer fed, without a decode, a stream whose tool.args, tool.done content[], text.start providerMetadata, both state.delta shapes, memory.write and turn.done carry an own __proto__ member at every object node, once per value leg, yields a result with no such member at any depth and ordinary prototypes, the resync condition false, deep-equal to the unplanted fold and to the fold after a consuming ingest, identical batch and incremental; a state.delta or memory.write operation whose path or from holds that token, or whose required location names a member the working copy or record does not own, leaves it unchanged with the resync condition true and result() returned, while add of such a name creates an own member; an event structuredClone cannot copy folds less the member; Object.prototype gains no member", disposition: "COVERED-BY", evidence: "fixture-only", citation: "reduce.test.ts describe \"reduce — an own __proto__ member is omitted at every depth of every folded event (§13.7)\" (the four value legs, \"batch == incremental and decoded == undecoded for a planted stream\", the state.delta and memory.write path, from and inherited-name legs, the uncloneable-event legs and the runtime check) and describe \"reduce — R8 shared-state snapshot + delta\" › \"an own __proto__ key of a patch is omitted from the fold, never the state's prototype\" and \"copy-isolated and batch == incremental; an own __proto__ key is omitted, never a prototype\"; the applier: json-patch.test.ts describe \"applyPatch — a reference token named __proto__ fails the operation\" and describe \"applyPatch — member resolution reads own members only\"" },
  { n: 64, leg: "planted-set", title: "Wire-selected prototypes at the fold (rc.1): the item's named planted set — turn.done.outcome.asks[].schema, usage with a byModel entry on turn.done, turn.error and message.end, block citations, tool-result content[] and structuredContent, messages.snapshot message and turn records, state.snapshot, both state.delta shapes and memory.write — planted at every object node once per value leg, without a decode, folds with no own __proto__ at any depth, ordinary prototypes, the resync condition false, byte-equal to the unplanted fold and to the fold after a consuming ingest, identical batch and incremental; Object.prototype gains no member", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.64 (planted-set …) over the reference Reducer and reduce(); the prototype assertions run directly (toEqual ignores prototypes)" },
  { n: 65, leg: "core", title: "Wire-selected prototypes at the decode (rc.1): a consuming ingest of a closed event, a reader of a stored AgMessage and of an AgMemoryRecord array, and a receiver of an AgInput each drop an own __proto__ at every depth and return ordinary objects deep-equal to the input less the member, not a rejection or a stub; a bare JSON.parse keeps it", disposition: "COVERED-BY", evidence: "fixture-only", citation: "ingest.test.ts describe \"ingest — decoded events hold no own __proto__ and only ordinary prototypes (§13.7 decode)\"; record.test.ts describe \"stored-record readers — a null-prototype record is still read (§13.7 decode)\" (the dropped member is not an unreadable element, so the readers report nothing; the index reproduction of reported values is item 29's reader leg); input-check.test.ts describe \"checkAgInput — a null-prototype input is still accepted (§13.7 decode)\"" },
  { n: 66, leg: "adk", title: "ADK interrupted close (rc.1): a Live native stream in which interrupted: true precedes the generation's usage-only report and its turnComplete closes that generation's turn with exactly one terminal, a turn.abort{reason: interrupted}, fed whole and fed cut after the usage-only report before turnComplete (by the end of flush()), never a later turn.done; every event producer-strict valid; on the corpus each such abort directly follows a message.end carrying the turn's usage", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.66 (adk) and (adk-cut) via replayNatives over corpus/live-bargein-gemini38live and live-bargein2-gemini38live adk.native.json (three interrupted generations; cut points derived from the natives)" },
  { n: 66, leg: "claude", title: "ADK interrupted close (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 66 binds normalizers targeting ADK (the Live `interrupted` signal, §8.0 item 17); not an item-66 leg for this framework" },
  { n: 66, leg: "openai", title: "ADK interrupted close (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 66 binds normalizers targeting ADK (the Live `interrupted` signal, §8.0 item 17); not an item-66 leg for this framework" },
  { n: 66, leg: "vercel", title: "ADK interrupted close (rc.1)", disposition: "N/A", evidence: "none", citation: "§10 item 66 binds normalizers targeting ADK (the Live `interrupted` signal, §8.0 item 17); not an item-66 leg for this framework" },
  { n: 67, title: "Terminal usage coverage (rc.1): for every top-level turn of every replay golden whose turn.done carries usage, each of inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, toolUseInputTokens and totalTokens present on both objects, whatever either object's cumulative flag, is at least the final message.end.usage of each of the turn's own messages; every nested terminal and every turn.abort carries no usage; a top-level turn.error is outside the first clause (informative in the item). Disclosed population when the item landed: 81 goldens, 100 top-level turn.done with usage, pairs then on claude and vercel goldens only (claude 68 / vercel 18 — no openai or adk message.end carries usage outside the three interrupted-abort turns), toolUseInputTokens compared on no golden, totalTokens on vercel only, 2 top-level turn.error outside the leg; the Pi recordings added since contribute pairs too, with totalTokens compared on them", disposition: "RUNNABLE", evidence: "corpus", citation: "spec-conformance.test.ts §10.67, a field-wise sweep of every corpus/*/*.agjson.json that prints and asserts the disclosed population" },
  { n: 68, leg: "adk", title: "ADK internal metadata off carries (rc.2): in one fold of fresh synthetic natives, two of each shape (an id-bearing function-call event, partial and final, whose customMetadata holds the integrity stamp, the restored marker, a third prefixed entry, a nested other and a host whose nested value holds a prefixed key; an event with no branch and no nodeInfo whose only unmapped value is a customMetadata of prefixed entries only; an unmappable native carrying the bag beside other, under customMetadata and under custom_metadata), no provider-raw raw.customMetadata and no ext.google.unparsed native holds a top-level __adk_internal_ entry; no stamp and no third-entry leaf reaches the serialized stream or a text block's deltas; other and host ride byte-identical, the nested prefixed key under host and the near-miss name __adk_internalx included; the prefixed-only bag yields no provider-raw member and, alone, no provider-raw block; the unmappable native carries no emptied member; the stream and its fold deep-equal those from the natives without the prefixed entries; push() throws nothing; no corpus native, golden or engine fixture holds a top-level prefixed entry under a customMetadata or custom_metadata member, so every replay golden is unchanged", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.68, facet-driven via createAdkNormalizer; the replay goldens: replay.test.ts \"agjson deep-equals the committed adk.agjson.json snapshot\" (the leg walks every JSON file of the corpus and fixtures for a customMetadata or custom_metadata member with a top-level prefixed entry: none); the facet legs google-adk/src/index.test.ts \"a function-call event, partial and final, whose customMetadata holds the integrity stamp, the restored marker and another prefixed entry carries only the other entries, a nested prefixed key below a carried entry and a near-miss name included; the pushed native is not changed, and the events equal those of the natives without the prefixed entries\"; \"a customMetadata that held only prefixed entries is not carried: an event with nothing else unmapped yields no provider-raw block, and its events and fold equal those of the native without the member\"; \"a native that is not an ADK event rides ext.google.unparsed without the prefixed entries, under customMetadata and under custom_metadata: other entries stay, and a member left empty is dropped\"" },
  { n: 68, leg: "claude", title: "ADK internal metadata off carries (rc.2)", disposition: "N/A", evidence: "none", citation: "§10 item 68 binds normalizers targeting ADK: no customMetadata surface" },
  { n: 68, leg: "openai", title: "ADK internal metadata off carries (rc.2)", disposition: "N/A", evidence: "none", citation: "§10 item 68 binds normalizers targeting ADK: no customMetadata surface" },
  { n: 68, leg: "vercel", title: "ADK internal metadata off carries (rc.2)", disposition: "N/A", evidence: "none", citation: "§10 item 68 binds normalizers targeting ADK: no customMetadata surface" },
  { n: 69, leg: "headerless-verbatim", title: "OpenAI refused computer action and screenshot bytes (rc.2): a computer_call_result whose output.data carries no data: header lands an image block whose data equals the value verbatim with mediaType image/png and outcome ok — the differential that proves the header strip is conditional", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"emits tool.done with the screenshot landed as an image block (base64 PNG) — regression: NOT orphaned-empty content\" (the COMPUTER_ROUND leg, unchanged by the rc.2 facet commits)" },
  { n: 69, leg: "replay-control", title: "OpenAI refused computer action and screenshot bytes (rc.2): the committed approval-tool-gpt6sol resume-reject replay (a function-tool rejection, no approvalStatus) folds byte-identically to its golden with its tool.done outcome ok — the denied rule reaches no other arm and moves no golden", disposition: "COVERED-BY", evidence: "corpus", citation: "spec-conformance.test.ts \"(pair-openai) approval-tool-gpt6sol → resume-approve and → resume-reject: the id and fold assertions hold\"; the replay gate replay.test.ts \"agjson deep-equals the committed openai.agjson.json snapshot\"" },
  { n: 69, leg: "executed", title: "OpenAI refused computer action and screenshot bytes (rc.2): fed the client-executed computer round (executionStatus executed; output.data a data:image/png;base64 URL), exactly one tool.done ok for the call, no denied close in the invoke, one file block base64/image/png whose data decodes to a PNG (89 50 4E 47 0D 0A 1A 0A), providerMetadata.executionStatus executed; one tool-result in the fold, no resync", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.69(executed): the acknowledged-safety-check round closes one tool.done ok for call_cu_1 with the screenshot as base64 bytes (PNG signature) and mediaType image/png, carries executionStatus executed and the acknowledged safety checks verbatim, emits no denied close, and folds to one tool-result with no resync\" over fixtures/openai-hosted/computer-safety-ack.native.json (6322550669d66f8e, the 0.20.0 acknowledged-safety-check run; its 0.18.0 predecessor 72a6983d762586bf differs only by acknowledgedSafetyChecks); FIXTURES.md, the entry OpenAI computer-tool engine fixtures (built at the @openai/agents 0.20.0 pin from a scripted model; no live capture); the facet legs openai-agents/src/index.test.ts \"a client-executed computer result lands its data: URL as base64 bytes with the header's media type and carries executionStatus\"; \"a computer result carries the item's acknowledgedSafetyChecks verbatim on tool.done providerMetadata\"" },
  { n: 69, leg: "rejected-same-invoke", title: "OpenAI refused computer action and screenshot bytes (rc.2): fed the refused round (no executionStatus; output.providerData approvalStatus rejected with the SDK's message), exactly one tool.done denied for the call with isError, errorText and errorCode absent, content exactly one text block carrying the message then the file block, providerMetadata.approvalStatus rejected and message verbatim; the fold holds the text once and no late-message, no resync", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.69(rejected-same-invoke): the refused round (output.providerData.approvalStatus rejected, no executionStatus) closes one tool.done denied for call_cu_1 with no isError, errorText or errorCode, the message as one text block before the image block, approvalStatus and message on providerMetadata; the fold holds the text once and no late-message\" over fixtures/openai-hosted/computer-safety-reject.native.json (2bcaf718ed787344, byte-identical to the 0.19.0 run); FIXTURES.md, the entry OpenAI computer-tool engine fixtures (built at the @openai/agents 0.20.0 pin from a scripted model; no live capture); the facet legs openai-agents/src/index.test.ts \"a computer result whose output.providerData.approvalStatus is rejected closes denied with the SDK's message as a text block and no isError\"; \"a refused computer result carries approvalStatus and message on tool.done providerMetadata, and no executionStatus\"" },
  { n: 69, leg: "rejected-resume", title: "OpenAI refused computer action and screenshot bytes (rc.2): the needsApproval-rejected pair, two invokes with a fresh Normalizer each — the resuming invoke emits a leading tool.done denied for the call with a messageId that no message of the first invoke uses, in a turn no earlier invoke used and no tool.start for that id (§5.0 INV-XINV); the pair folded through one Reducer holds exactly one tool-result for the call, no resync", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.69(rejected-resume): a rejected computer approval resumed in a fresh invoke emits a leading denied tool.done for call_cu_1 with a messageId that no message of the first invoke uses, in a turn no earlier invoke used and no tool.start for that id; the pair folded through one Reducer holds one tool-result for the call with no resync\" over fixtures/openai-hosted/computer-approval-reject.invoke1.native.json (6aac8b4bad03633d) and computer-approval-reject.invoke2.native.json (c4fc94ef235d70ae), joined by sep invoke2 byte-identical to the 0.18.0 and 0.19.0 runs (c0343a7ca196d6b1); FIXTURES.md, the entry OpenAI computer-tool engine fixtures (built at the @openai/agents 0.20.0 pin from a scripted model; no live capture); the facet legs openai-agents/src/index.test.ts \"a rejected computer approval resumed in a fresh invoke lands a leading denied tool.done under INV-XINV ids\"; \"a declined computer approval resumed in a fresh invoke carries the refusal markers on its leading tool.done\"" },
  { n: 69, leg: "abort-not-denied", title: "OpenAI refused computer action and screenshot bytes (rc.2): fed the SDK's cancellation result (rawItem.providerData.status incomplete, output without providerData, no executionStatus), no tool.done denied — the absence-is-not-a-signal control; the call closes ok today, its own mapping deferred", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.69(abort-not-denied): the SDK's cancellation result (providerData.status incomplete, no approvalStatus, no executionStatus) closes no tool.done denied — the call closes ok as today, the shape's own mapping being deferred\" over fixtures/openai-hosted/computer-abort.native.json (5ff5eb90f188c7e9, synthetic: built from agents-core 0.20.0's buildComputerAbortResult constant — no engine run streams the cancellation item, the gate openai-hosted.test.ts checks the constant against the installed SDK); FIXTURES.md, the entry OpenAI computer-tool engine fixtures (built at the @openai/agents 0.20.0 pin from a scripted model; no live capture); the facet leg openai-agents/src/index.test.ts \"a computer cancellation result (providerData.status incomplete, no approvalStatus) does not close denied\"" },
  { n: 69, leg: "claude", title: "OpenAI refused computer action and screenshot bytes (rc.2)", disposition: "N/A", evidence: "none", citation: "§10 item 69 binds normalizers targeting OpenAI Agents: no computer_call_result surface" },
  { n: 69, leg: "google", title: "OpenAI refused computer action and screenshot bytes (rc.2)", disposition: "N/A", evidence: "none", citation: "§10 item 69 binds normalizers targeting OpenAI Agents: no computer_call_result surface" },
  { n: 69, leg: "vercel", title: "OpenAI refused computer action and screenshot bytes (rc.2)", disposition: "N/A", evidence: "none", citation: "§10 item 69 binds normalizers targeting OpenAI Agents: no computer_call_result surface" },
  { n: 69, leg: "image", title: "OpenAI refused computer action and screenshot bytes (rc.2): the screenshot of an executed action is an image block", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"the picture of a screen is an image\"" },
  { n: 70, leg: "adk", title: "ADK client-abort close (rc.3): fed each captured @google/adk 2.3.0 runAsync abort stream (a-text, b-one-call, b-two-calls, c-ask-pending, c-after-pause; default and SSE modes; two instances each) with no host-completion event and one Normalizer per invoke, the push() that receives the INVOCATION_ABORTED seal emits exactly one terminal, a turn.abort whose reason is cancelled, as its last event; no error event, no turn.error, no paused or success close; before it one tool.done {outcome error, isError true, errorText the seal's message} per functionResponse part of the seal, but none for ADK's own request calls; flush() emits nothing; reduce() needs no resync, the turn record's outcome is {aborted, cancelled} with no asks and one tool-result block per sealed call; every event producer-strict valid; the message.end before the turn.abort carries the turn's usage when a non-partial model event reported one, none otherwise (informative)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.70(adk): each captured 2.3.0 abort stream closes from the seal's push() with exactly one turn.abort reason cancelled as its last event — no error event, no turn.error, no paused or success close, one tool.done error per sealed call before it, nothing at flush; the fold needs no resync and holds an aborted record with no asks and one tool-result per sealed call\" over fixtures/adk-abort/*.native.json (20 aborted streams); FIXTURES.md, the entry for packages/e2e/fixtures/adk-abort (real @google/adk 2.3.0 InMemoryRunner + LlmAgent with a scripted stub model; no key, no network; hashes in fixtures/adk-abort/HASHES.txt); the facet legs google-adk/src/abort.test.ts \"the seal's push() closes the turn with exactly one turn.abort whose reason is cancelled, as the invocation's last event; nothing follows it, from the host-completion event or flush()\"; \"no error event and no turn.error is emitted, and no turn closes paused or as success\"; \"before the turn.abort, one tool.done {outcome error, isError, errorText the seal's message} per functionResponse part of the seal, but none for the question, which is no tool of the stream\"; \"an ask the seal answers is no longer pending: one hitl.ask, and the folded turn record is {aborted, cancelled} with no asks\"; \"every event passes AgEvent validation, the fold needs no resync, and it holds one tool-result block per sealed call that is no question\"" },
  { n: 70, leg: "controls", title: "ADK client-abort close (rc.3): the paused control — the same confirmation run with no abort (c-control, both modes, two instances) still closes turn.done paused at flush naming the adk_request_confirmation ask — and the value-keyed differential — the engine-built lone 429 (errorCode beside errorMessage, ending the run) still emits one error and closes turn.error with that code and no turn.abort", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts \"§10.70(controls): the paused control still closes paused at flush naming the confirmation ask, and the engine-built lone 429 still emits one error and closes turn.error with that code and no turn.abort — the carve-out is keyed on the value\" over fixtures/adk-abort/c-control.*.native.json and fixtures/adk-error/lone-429.none.native.json + lone-429.sse.native.json; the facet legs google-adk/src/abort.test.ts \"the same paused run with no abort still closes paused at the invocation's end, naming the adk_request_confirmation ask\"; \"the engine-built lone 429 (errorCode beside errorMessage, ending the run) still emits one error and closes turn.error 429\"" },
  { n: 70, leg: "claude", title: "ADK client-abort close (rc.3)", disposition: "N/A", evidence: "none", citation: "§10 item 70 binds normalizers targeting ADK's runAsync path: no client-abort seal" },
  { n: 70, leg: "openai", title: "ADK client-abort close (rc.3)", disposition: "N/A", evidence: "none", citation: "§10 item 70 binds normalizers targeting ADK's runAsync path: no client-abort seal" },
  { n: 70, leg: "vercel", title: "ADK client-abort close (rc.3)", disposition: "N/A", evidence: "none", citation: "§10 item 70 binds normalizers targeting ADK's runAsync path: no client-abort seal" },
  { n: 70, leg: "request-calls", title: "ADK client-abort close (rc.3): no event settles a request call of ADK's own", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"adk: the end of a stopped run settles no question's own call\"" },
  { n: 71, leg: "pi", title: "Pi system messages omitted (rc.8): fresh synthetic Pi natives, two instances of each shape with distinct planted leaves (instruction text and sections only; an empty content with only a tool change; both; each between two assistant messages of one run; each as the first message after the run's first turn_start; a system message's message_start as the first native event), each delivered on message_start, on the message_end that follows and in agent_end.messages: no planted leaf in any emitted event, in any text block's deltas or in the fold; exactly one ext system-message-omitted event per message_start that delivers a system message and none from any other native event, returned by the push that received it; its only members beyond the envelope are toolsAdded and toolsRemoved, equal to the native counts; it sits after its turn's turn.start and before that turn's terminal; the events with the marker removed and later seqs renumbered are byte-identical to those of the same stream with the system message removed from all three deliveries, which emits no marker; two instances that differ only in their leaves emit byte-identical events; assistant, tool-result and user controls emit no marker; push and flush do not throw, every event passes producer-strict validation and the fold needs no resync", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.71 (a)–(f), (g)–(h) under \"§10.71 — Pi system messages omitted (rc.8; §8.0 item 39)\", facet-driven via createPiNormalizer" },
  { n: 71, leg: "claude", title: "Pi system messages omitted (rc.8)", disposition: "N/A", evidence: "none", citation: "§10 item 71 binds normalizers targeting Pi (§8.0 item 39); not an item-71 leg for this framework" },
  { n: 71, leg: "openai", title: "Pi system messages omitted (rc.8)", disposition: "N/A", evidence: "none", citation: "§10 item 71 binds normalizers targeting Pi (§8.0 item 39); not an item-71 leg for this framework" },
  { n: 71, leg: "adk", title: "Pi system messages omitted (rc.8)", disposition: "N/A", evidence: "none", citation: "§10 item 71 binds normalizers targeting Pi (§8.0 item 39); not an item-71 leg for this framework" },
  { n: 71, leg: "vercel", title: "Pi system messages omitted (rc.8)", disposition: "N/A", evidence: "none", citation: "§10 item 71 binds normalizers targeting Pi (§8.0 item 39); not an item-71 leg for this framework" },
  { n: 72, title: "A reply on an approval (rc.8)", disposition: "N/A", evidence: "none", citation: "§10 item 72 binding sentence and the §10 preamble: the item binds an implementation that dispatches an AgHitlAnswer to a framework; the reference SDK ships none, and its ingest-only normalizers record it N/A" },
  { n: 73, leg: "adk", title: "ADK failure text off the wire (rc.9): fresh synthetic natives in the item's shapes (a) to (q), each instance through a fresh normalizer, leaves of two lengths: no leaf in any emitted event or in the fold, instances that differ only in their leaves byte-identical, the fixed string in a provider-raw block or as the error's message with the code kept, exact copies replaced in a later output and function response, the two repeat positions one error, ADK's pending and rejection texts keeping their outcome, and the controls carried", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.73(adk), one case per shape" },
  { n: 73, leg: "adk-goldens", title: "ADK failure text off the wire (rc.9): on every replay golden the rule changes no byte of the serialized stream", disposition: "COVERED-BY", evidence: "corpus", citation: "replay.test.ts \"agjson deep-equals the committed adk.agjson.json snapshot\"" },
  { n: 73, leg: "claude", title: "ADK failure text off the wire (rc.9)", disposition: "N/A", evidence: "none", citation: "§10 item 73 binds normalizers targeting ADK" },
  { n: 73, leg: "openai", title: "ADK failure text off the wire (rc.9)", disposition: "N/A", evidence: "none", citation: "§10 item 73 binds normalizers targeting ADK" },
  { n: 73, leg: "vercel", title: "ADK failure text off the wire (rc.9)", disposition: "N/A", evidence: "none", citation: "§10 item 73 binds normalizers targeting ADK" },
  { n: 73, leg: "pi", title: "ADK failure text off the wire (rc.9)", disposition: "N/A", evidence: "none", citation: "§10 item 73 binds normalizers targeting ADK" },
  { n: 65, leg: "ext-and-request", title: "Wire-selected prototypes at the decode (rc.1): a consuming ingest of an ext.* event, and the request carriers of an AgClientCapabilities (AgInputEnvelope.capabilities) and an AgHitlAnswer (a resume's answers[]) through the reference's AgInput receiver, drop an own __proto__ planted at the top level and nested, once per value leg, and return the value, not a stub or a rejection, deep-equal to the unplanted one; the bare parse keeps the member; Object.prototype gains no member", disposition: "RUNNABLE", evidence: "fixture-only", citation: "spec-conformance.test.ts §10.65 (ext …) and (request …) via core ingestAgEvent and checkAgInput; the request legs bind implementations that ship such a receiver (item 65), and the reference's is checkAgInput" },
  { n: 74, leg: "claude", title: "Requested revision: none, and the implemented one (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a request for the package's own revision changes no byte\" and output-rules.contract.test.ts \"%s: without an id of the host, two runs differ in nothing but the ids drawn at random\"" },
  { n: 74, leg: "openai", title: "Requested revision: none, and the implemented one (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a request for the package's own revision changes no byte\" and output-rules.contract.test.ts \"%s: without an id of the host, two runs differ in nothing but the ids drawn at random\"" },
  { n: 74, leg: "adk", title: "Requested revision: none, and the implemented one (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a request for the package's own revision changes no byte\" and output-rules.contract.test.ts \"%s: without an id of the host, two runs differ in nothing but the ids drawn at random\"" },
  { n: 74, leg: "vercel", title: "Requested revision: none, and the implemented one (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a request for the package's own revision changes no byte\" and output-rules.contract.test.ts \"%s: without an id of the host, two runs differ in nothing but the ids drawn at random\"" },
  { n: 74, leg: "pi", title: "Requested revision: none, and the implemented one (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a request for the package's own revision changes no byte\" and output-rules.contract.test.ts \"%s: without an id of the host, two runs differ in nothing but the ids drawn at random\"" },
  { n: 75, leg: "claude", title: "Requested revision: refusal (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: refuses what is not on its list, and the error names the list and the request\"" },
  { n: 75, leg: "openai", title: "Requested revision: refusal (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: refuses what is not on its list, and the error names the list and the request\"" },
  { n: 75, leg: "adk", title: "Requested revision: refusal (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: refuses what is not on its list, and the error names the list and the request\"" },
  { n: 75, leg: "vercel", title: "Requested revision: refusal (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: refuses what is not on its list, and the error names the list and the request\"" },
  { n: 75, leg: "pi", title: "Requested revision: refusal (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: refuses what is not on its list, and the error names the list and the request\"" },
  { n: 76, leg: "claude", title: "Requested revision: the list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: its list holds the revision it implements, and each entry is accepted\" and package-rules.contract.test.ts \"%s: its entry module and all that it loads import core and the package's own files only\"" },
  { n: 76, leg: "openai", title: "Requested revision: the list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: its list holds the revision it implements, and each entry is accepted\" and package-rules.contract.test.ts \"%s: its entry module and all that it loads import core and the package's own files only\"" },
  { n: 76, leg: "adk", title: "Requested revision: the list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: its list holds the revision it implements, and each entry is accepted\" and package-rules.contract.test.ts \"%s: its entry module and all that it loads import core and the package's own files only\"" },
  { n: 76, leg: "vercel", title: "Requested revision: the list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: its list holds the revision it implements, and each entry is accepted\" and package-rules.contract.test.ts \"%s: its entry module and all that it loads import core and the package's own files only\"" },
  { n: 76, leg: "pi", title: "Requested revision: the list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"%s: its list holds the revision it implements, and each entry is accepted\" and package-rules.contract.test.ts \"%s: its entry module and all that it loads import core and the package's own files only\"" },
  { n: 77, leg: "claude", title: "Requested revision: an earlier one (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 77's binding sentence: a normalizer whose list holds only the revision it implements has no earlier one; output-rules.contract.test.ts \"%s: its list holds no earlier revision, so no pair of revisions is compared\" asserts it" },
  { n: 77, leg: "openai", title: "Requested revision: an earlier one (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 77's binding sentence: a normalizer whose list holds only the revision it implements has no earlier one; output-rules.contract.test.ts \"%s: its list holds no earlier revision, so no pair of revisions is compared\" asserts it" },
  { n: 77, leg: "adk", title: "Requested revision: an earlier one (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 77's binding sentence: a normalizer whose list holds only the revision it implements has no earlier one; output-rules.contract.test.ts \"%s: its list holds no earlier revision, so no pair of revisions is compared\" asserts it" },
  { n: 77, leg: "vercel", title: "Requested revision: an earlier one (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 77's binding sentence: a normalizer whose list holds only the revision it implements has no earlier one; output-rules.contract.test.ts \"%s: its list holds no earlier revision, so no pair of revisions is compared\" asserts it" },
  { n: 77, leg: "pi", title: "Requested revision: an earlier one (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 77's binding sentence: a normalizer whose list holds only the revision it implements has no earlier one; output-rules.contract.test.ts \"%s: its list holds no earlier revision, so no pair of revisions is compared\" asserts it" },
  { n: 78, leg: "claude", title: "A terminal is not an input's end (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"claude: a turn that the framework opens after a success is a turn of its own, and changes nothing of the first\"" },
  { n: 78, leg: "openai", title: "A terminal is not an input's end (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 78's binding sentence: the framework has no fixture in which it starts a further turn by itself" },
  { n: 78, leg: "adk", title: "A terminal is not an input's end (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 78's binding sentence: the framework has no fixture in which it starts a further turn by itself" },
  { n: 78, leg: "vercel", title: "A terminal is not an input's end (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 78's binding sentence: the framework has no fixture in which it starts a further turn by itself" },
  { n: 78, leg: "pi", title: "A terminal is not an input's end (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 78's binding sentence: the framework has no fixture in which it starts a further turn by itself" },
  { n: 79, leg: "claude", title: "A block that names a message (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a block that names a message names an open one of its turn\"" },
  { n: 79, leg: "openai", title: "A block that names a message (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a block that names a message names an open one of its turn\"" },
  { n: 79, leg: "adk", title: "A block that names a message (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a block that names a message names an open one of its turn\"" },
  { n: 79, leg: "vercel", title: "A block that names a message (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a block that names a message names an open one of its turn\"" },
  { n: 79, leg: "pi", title: "A block that names a message (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a block that names a message names an open one of its turn\"" },
  { n: 79, leg: "reducer", title: "A block that names a message (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "reader-streams.contract.test.ts \"%s: lands in the open message that it names, not in the newest\" and \"naming %s changes nothing and asks for the messages again\" and \"%s: naming a message that nobody knows lands in the newest open one\"" },
  { n: 80, leg: "claude", title: "A snapshot that later events follow (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a snapshot at any point between two messages, followed by the rest, gives the same conversation\"" },
  { n: 80, leg: "openai", title: "A snapshot that later events follow (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a snapshot at any point between two messages, followed by the rest, gives the same conversation\"" },
  { n: 80, leg: "adk", title: "A snapshot that later events follow (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a snapshot at any point between two messages, followed by the rest, gives the same conversation\"" },
  { n: 80, leg: "vercel", title: "A snapshot that later events follow (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a snapshot at any point between two messages, followed by the rest, gives the same conversation\"" },
  { n: 80, leg: "pi", title: "A snapshot that later events follow (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a snapshot at any point between two messages, followed by the rest, gives the same conversation\"" },
  { n: 80, leg: "control", title: "A snapshot that later events follow (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"control: a snapshot without the turns, once a turn has closed, gives another conversation\"" },
  { n: 80, leg: "controls", title: "A snapshot that later events follow (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "reader-streams.contract.test.ts \"control: inside an open text the rest of that text is lost, and nothing says so\" and \"control: without the turns, and without the state, each lacks what was left out\" and \"a memory record of the user, written before and changed after, has to be given again\"" },
  { n: 80, leg: "streams-by-hand", title: "A snapshot that later events follow (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: the streams written by hand in which a display comes before its turn, and in which a snapshot meets a refreshed paused turn" },
  { n: 81, leg: "claude", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\", the refusal half" },
  { n: 81, leg: "openai", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\", the refusal half" },
  { n: 81, leg: "adk", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\", the refusal half" },
  { n: 81, leg: "vercel", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\", the refusal half" },
  { n: 81, leg: "pi", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\", the refusal half" },
  { n: 81, leg: "openai-kinds", title: "Refused calls (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-refused.test.ts \"a function's result with the SDK's sentence and the status %s: %s\"" },
  { n: 81, leg: "claude-kinds", title: "Refused calls (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/calls-and-errors.test.ts \"a refusal that only the run's result lists\"" },
  { n: 81, leg: "adk-kinds", title: "Refused calls (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/approval-texts.test.ts \"a pending approval has no result yet, and a rejection keeps its outcome\"" },
  { n: 81, leg: "vercel-kinds", title: "Refused calls (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"MIRROR — tool.done{outcome:'denied'} carries the approval response's reason as its text; NOT an isError alias\"" },
  { n: 81, leg: "claude-made", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"control: with the framework's sign the same text is a refusal, and holds no member of an error\"" },
  { n: 81, leg: "adk-made", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"control: with the framework's sign the same text is a refusal, and holds no member of an error\"" },
  { n: 81, leg: "vercel-made", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"control: with the framework's sign the same text is a refusal, and holds no member of an error\"" },
  { n: 81, leg: "pi-made", title: "Refused calls (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"control: with the framework's sign the same text is a refusal, and holds no member of an error\"" },
  { n: 81, leg: "other-results", title: "Refused calls (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: a result that timed out, and the results of ADK other than one that ran, one that failed and one that was refused" },
  { n: 82, leg: "text", title: "OpenAI refused function, shell and apply_patch call (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-refused.test.ts \"a function's result with the SDK's sentence and the status %s: %s\"" },
  { n: 82, leg: "near-text", title: "OpenAI refused function, shell and apply_patch call (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-refused.test.ts \"a text that is nearly the SDK's sentence\"" },
  { n: 82, leg: "shell-and-patch", title: "OpenAI refused function, shell and apply_patch call (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-refused-fixtures.test.ts \"a shell call closes as refused, and what the SDK said of it stays\" and \"a patch call closes as refused\"" },
  { n: 82, leg: "handoff", title: "OpenAI refused function, shell and apply_patch call (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-refused.test.ts \"the result of a handoff: it says that the other agent took over, whatever its text\"" },
  { n: 82, leg: "ran", title: "OpenAI refused function, shell and apply_patch call (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-refused.test.ts \"a command that ran, printed the sentence and ended well stays ok, also without the SDK's mark\"" },
  { n: 82, leg: "goldens", title: "OpenAI refused function, shell and apply_patch call (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\"" },
  { n: 83, leg: "claude", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\"" },
  { n: 83, leg: "openai", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\"" },
  { n: 83, leg: "adk", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\"" },
  { n: 83, leg: "vercel", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\"" },
  { n: 83, leg: "pi", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a failed result has both signs, any other has none, and a refusal is no failure\"" },
  { n: 83, leg: "controls", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"control: each planted contradiction of a result is found\"" },
  { n: 83, leg: "reducer", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"a result that says both ok and failed keeps both, and the reader goes on\"" },
  { n: 83, leg: "openai-sign", title: "Tool-result failure sign (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-failed-tool.test.ts \"a tool that fails, on the OpenAI Agents SDK\"" },
  { n: 83, leg: "claude-made", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: the framework's sign makes it an error, once, and without the sign it is none\" and \"%s: a value that only looks like a failure is none\"" },
  { n: 83, leg: "openai-made", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: the framework's sign makes it an error, once, and without the sign it is none\" and \"%s: a value that only looks like a failure is none\"" },
  { n: 83, leg: "adk-made", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: the framework's sign makes it an error, once, and without the sign it is none\" and \"%s: a value that only looks like a failure is none\"" },
  { n: 83, leg: "vercel-made", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: the framework's sign makes it an error, once, and without the sign it is none\" and \"%s: a value that only looks like a failure is none\"" },
  { n: 83, leg: "pi-made", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: the framework's sign makes it an error, once, and without the sign it is none\" and \"%s: a value that only looks like a failure is none\"" },
  { n: 83, leg: "vercel-provider", title: "Tool-result failure sign (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"vercel: a tool that the provider ran and that failed reads as failed, and an app's own tool with such a member doesn't\"" },
  { n: 83, leg: "further-signs", title: "Tool-result failure sign (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: the further failure signs of §8.0 item 41 in one shared case: a shell command, a patch and a hosted call are read by the packages' own tests alone" },
  { n: 84, leg: "claude-lists", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"carried, …: it stands at its places and in no other event, and beside it nothing that no list names\" and \"not carried, …: nothing of it goes out, and no notice says so\" and \"a kind, …: a word that nobody knows leaves a notice, and nothing of what stood beside it\", read from the package's mapping.json" },
  { n: 84, leg: "openai-lists", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"carried, …: it stands at its places and in no other event, and beside it nothing that no list names\" and \"not carried, …: nothing of it goes out, and no notice says so\" and \"a kind, …: a word that nobody knows leaves a notice, and nothing of what stood beside it\", read from the package's mapping.json" },
  { n: 84, leg: "adk-lists", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"carried, …: it stands at its places and in no other event, and beside it nothing that no list names\" and \"not carried, …: nothing of it goes out, and no notice says so\" and \"a kind, …: a word that nobody knows leaves a notice, and nothing of what stood beside it\", read from the package's mapping.json" },
  { n: 84, leg: "vercel-lists", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"carried, …: it stands at its places and in no other event, and beside it nothing that no list names\" and \"not carried, …: nothing of it goes out, and no notice says so\" and \"a kind, …: a word that nobody knows leaves a notice, and nothing of what stood beside it\", read from the package's mapping.json" },
  { n: 84, leg: "pi-lists", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"carried, …: it stands at its places and in no other event, and beside it nothing that no list names\" and \"not carried, …: nothing of it goes out, and no notice says so\" and \"a kind, …: a word that nobody knows leaves a notice, and nothing of what stood beside it\", read from the package's mapping.json" },
  { n: 84, leg: "claude", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: something else in place of a whole native leaves a sign, and stops nothing\" and \"%s: a member that is missing, or holds another type, stops nothing\" and \"%s: a new member beside a known kind is told at most once in a turn\"" },
  { n: 84, leg: "openai", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: something else in place of a whole native leaves a sign, and stops nothing\" and \"%s: a member that is missing, or holds another type, stops nothing\" and \"%s: a new member beside a known kind is told at most once in a turn\"" },
  { n: 84, leg: "adk", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: something else in place of a whole native leaves a sign, and stops nothing\" and \"%s: a member that is missing, or holds another type, stops nothing\" and \"%s: a new member beside a known kind is told at most once in a turn\"" },
  { n: 84, leg: "vercel", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: something else in place of a whole native leaves a sign, and stops nothing\" and \"%s: a member that is missing, or holds another type, stops nothing\" and \"%s: a new member beside a known kind is told at most once in a turn\"" },
  { n: 84, leg: "pi", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: something else in place of a whole native leaves a sign, and stops nothing\" and \"%s: a member that is missing, or holds another type, stops nothing\" and \"%s: a new member beside a known kind is told at most once in a turn\"" },
  { n: 84, leg: "claude-kinds", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: leaves a sign with its name, and nothing of what it held\"" },
  { n: 84, leg: "openai-kinds", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: leaves a sign with its name, and nothing of what it held\"" },
  { n: 84, leg: "vercel-kinds", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: leaves a sign with its name, and nothing of what it held\"" },
  { n: 84, leg: "pi-kinds", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"%s: leaves a sign with its name, and nothing of what it held\"" },
  { n: 84, leg: "adk-kinds", title: "Unmappable natives (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "broken-natives.contract.test.ts \"adk: a part of which no member is known leaves a sign, and nothing of what it held\"" },
  { n: 85, leg: "claude", title: "What a `provider-raw` block carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/other-blocks.test.ts \"%s: its name, and with carryOriginal the part itself\" and \"block %s, complete and streamed\"" },
  { n: 85, leg: "adk", title: "What a `provider-raw` block carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/unread-notice.test.ts \"a part of a kind the package does not know\"" },
  { n: 85, leg: "openai", title: "What a `provider-raw` block carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"a part that can't be read gets a notice each, with the part as the original\"" },
  { n: 85, leg: "pi", title: "What a `provider-raw` block carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "pi/src/index.test.ts \"signs a part of the model of a kind Pi does not declare in its place, and carries a tool's parts whole\"" },
  { n: 85, leg: "vercel", title: "What a `provider-raw` block carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"a part that this version does not know, or cannot read, is told by its name; its content only with carryOriginal\"" },
  { n: 85, leg: "adk-signed", title: "What a `provider-raw` block carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/part-signature.test.ts \"on %s adds nothing else to what the part gives without one\" and \"that is empty or absent leaves no trace\"" },
  { n: 85, leg: "adk-google-run", title: "What a `provider-raw` block carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/google-run-tools.test.ts \"%s: one provider-raw block for each part, and no tool event\"" },
  { n: 85, leg: "reader", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"a notice of a part and what a provider needs back stay on the block, in a message and in a result\"" },
  { n: 85, leg: "claude-unknown", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: one that a tool's server sends goes out whole with the tool's result, and no notice says that it was left out\" and \"…: one that the provider or the framework sends leaves a notice, and nothing of what it held\"" },
  { n: 85, leg: "openai-unknown", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: one that a tool's server sends goes out whole with the tool's result, and no notice says that it was left out\" and \"…: one that the provider or the framework sends leaves a notice, and nothing of what it held\"" },
  { n: 85, leg: "adk-unknown", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: one that a tool's server sends goes out whole with the tool's result, and no notice says that it was left out\" and \"…: one that the provider or the framework sends leaves a notice, and nothing of what it held\"" },
  { n: 85, leg: "vercel-unknown", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: one that a tool's server sends goes out whole with the tool's result, and no notice says that it was left out\" and \"…: one that the provider or the framework sends leaves a notice, and nothing of what it held\"" },
  { n: 85, leg: "pi-unknown", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: one that a tool's server sends goes out whole with the tool's result, and no notice says that it was left out\" and \"…: one that the provider or the framework sends leaves a notice, and nothing of what it held\"" },
  { n: 85, leg: "claude-cleaned", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: such a part with a secret taken out is still the part, and nothing says that it is a notice\"" },
  { n: 85, leg: "adk-cleaned", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: such a part with a secret taken out is still the part, and nothing says that it is a notice\"" },
  { n: 85, leg: "vercel-cleaned", title: "What a `provider-raw` block carries (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: such a part with a secret taken out is still the part, and nothing says that it is a notice\"" },
  { n: 85, leg: "reduced-parts", title: "What a `provider-raw` block carries (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: leg (c), a part out of which a rule removes a value against the same part without it, for each package" },
  { n: 86, leg: "claude", title: "MCP embedded resources (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/other-blocks.test.ts \"a resource, with what belongs to it\" and \"a member the block can't hold follows alone\" and \"one that does not fit goes out whole, as it came\"" },
  { n: 86, leg: "adk", title: "MCP embedded resources (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/mcp-media.test.ts \"an embedded resource is a resource block, and what the block can't hold rides right after it\" and \"an embedded resource that AgJSON's block can't hold stays whole\"" },
  { n: 86, leg: "vercel", title: "MCP embedded resources (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"each part of content is its own block, in order\" and \"a link's member that the block can't hold rides one provider-raw block right after it\"" },
  { n: 86, leg: "pi", title: "MCP embedded resources (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "pi/src/index.test.ts \"a part that is no object leaves a notice, and MCP's own parts of a result go out whole\"" },
  { n: 86, leg: "openai", title: "MCP embedded resources (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 86's binding sentence: the item binds a normalizer that emits a native MCP resource part, and none reaches this one as such: a local server's result arrives as one text, a hosted call's output is a string" },
  { n: 87, leg: "ingest", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "ingest.test.ts \"a snapshot keeps all that can be read, and says what is missing and where\" and \"a tool result keeps its other blocks\"" },
  { n: 87, leg: "reducer", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "omitted.test.ts \"names each with the records it lies in, and never what it was\" and \"another snapshot drops what lay in the messages, and the rest only when it carries that list\"" },
  { n: 87, leg: "entries", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "reader-vectors.contract.test.ts \"a reader with a gap, a doubt or an omission\", the vectors on an omitted part" },
  { n: 87, leg: "claude", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 87's binding sentence: no reference normalizer emits a messages.snapshot" },
  { n: 87, leg: "openai", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 87's binding sentence: no reference normalizer emits a messages.snapshot" },
  { n: 87, leg: "adk", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 87's binding sentence: no reference normalizer emits a messages.snapshot" },
  { n: 87, leg: "vercel", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 87's binding sentence: no reference normalizer emits a messages.snapshot" },
  { n: 87, leg: "pi", title: "A snapshot or a tool result with an element the reader does not define (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 87's binding sentence: no reference normalizer emits a messages.snapshot" },
  { n: 88, leg: "vectors", title: "A gap and shared state (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "reader-vectors.contract.test.ts \"a reader with a gap, a doubt or an omission\", the vectors on a gap" },
  { n: 88, leg: "conditions", title: "A gap and shared state (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "resync.test.ts \"a fold that holds shared state waits for both snapshots, in either order\" and \"one that comes twice takes no number the second time\"" },
  { n: 88, leg: "corpus", title: "A gap and shared state (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "reader-streams.contract.test.ts \"a snapshot of the messages alone leaves either a wait or the right state\"" },
  { n: 89, title: "OpenAI run turn and synthesized final output", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-one-turn-fixtures.test.ts \"%s: one turn, which ends as the run did, when the app's word is waited for\" and \"%s: without a word, a success only from a reply that looks like the last one\"" },
  { n: 89, leg: "usage", title: "OpenAI run turn and synthesized final output", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/run-turn.test.ts \"has the sum of its replies' usage, and the last one's finish reason\"" },
  { n: 89, leg: "no-id", title: "OpenAI run turn and synthesized final output", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"a message without an id that repeats a text of the last reply is not sent again\"" },
  { n: 89, leg: "host-error", title: "OpenAI run turn and synthesized final output", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"host error while a call waits for its result, with no question ⇒ the run's turn closes as that error\"" },
  { n: 89, leg: "refusal-then-host-error", title: "OpenAI run turn and synthesized final output", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"a refusal alone, then the host's failure: the turn closes as refused, with the failure and what was counted\"" },
  { n: 90, leg: "claude", title: "Finish reason of a paused close (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a turn that waits does not close as stopped at will or for a tool\"" },
  { n: 90, leg: "openai", title: "Finish reason of a paused close (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a turn that waits does not close as stopped at will or for a tool\"" },
  { n: 90, leg: "adk", title: "Finish reason of a paused close (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a turn that waits does not close as stopped at will or for a tool\"" },
  { n: 90, leg: "vercel", title: "Finish reason of a paused close (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a turn that waits does not close as stopped at will or for a tool\"" },
  { n: 90, leg: "pi", title: "Finish reason of a paused close (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a turn that waits does not close as stopped at will or for a tool\"" },
  { n: 90, leg: "reducer", title: "Finish reason of a paused close (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "output-rules.contract.test.ts \"a turn that waits and names an ordinary reason is valid, and its record keeps it\"" },
  { n: 90, leg: "openai-approval", title: "Finish reason of a paused close (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"§10.26 leg: the approval interruption flushes EXACTLY one terminal…\"" },
  { n: 90, leg: "openai-refusal", title: "Finish reason of a paused close (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"a refused and cut reply that also called a tool waits for the result, then closes as the error\"" },
  { n: 90, leg: "openai-reasons", title: "Finish reason of a paused close (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"a reply blocked for safety while an approval waits closes paused, and says why\"" },
  { n: 90, leg: "chat-completions", title: "Finish reason of a paused close (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: the pause of a model on the Chat Completions form of the OpenAI Agents SDK" },
  { n: 91, leg: "cut", title: "One close for a held close and the error after it (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"a refused and cut reply that also called a tool waits for the result, then closes as the error\"" },
  { n: 91, leg: "host-error", title: "One close for a held close and the error after it (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: held back, and then one close that says it, with the host's error or at the end\" and \"without such a reason the host's error closes the turn as an error\"" },
  { n: 92, leg: "claude", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a nested turn names a turn that is there, and the call that started it\"" },
  { n: 92, leg: "openai", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a nested turn names a turn that is there, and the call that started it\"" },
  { n: 92, leg: "adk", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a nested turn names a turn that is there, and the call that started it\"" },
  { n: 92, leg: "vercel", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a nested turn names a turn that is there, and the call that started it\"" },
  { n: 92, leg: "pi", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: a nested turn names a turn that is there, and the call that started it\"" },
  { n: 92, leg: "claude-nested", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/nested-parent.test.ts \"holds the call, also when the subagent starts another one\" and \"opens where the run has none, and the run's own messages join it\"" },
  { n: 92, leg: "claude-name", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/calls-and-errors.test.ts \"is on its start: from its own message, else from the task, else from the call\"" },
  { n: 92, leg: "owner", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "reader-vectors.contract.test.ts \"a reader with a gap, a doubt or an omission\", the vectors on the owner after a nested turn" },
  { n: 92, leg: "reducer", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "reader-streams.contract.test.ts \"the call, the agent and its name are on the turn's record, and a second start changes none of them\" and \"a turn whose thread is not known yet has them once it is\"" },
  { n: 92, leg: "two-nested", title: "Nested-turn parent, starting call and name (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "open-calls-and-nested-work.contract.test.ts \"both are held with their parent, their call and their own outcome, and each message lands in its own turn\"" },
  { n: 93, leg: "claude", title: "View data carry (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\"" },
  { n: 93, leg: "openai", title: "View data carry (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\"" },
  { n: 93, leg: "adk", title: "View data carry (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\"" },
  { n: 93, leg: "vercel", title: "View data carry (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\"" },
  { n: 93, leg: "pi", title: "View data carry (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\"" },
  { n: 93, leg: "adk-view", title: "View data carry (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/tool-view.test.ts \"the data of a result whose view only the app names is in uiData too, on a failed result as well, and not without a view\"" },
  { n: 93, leg: "pi-view", title: "View data carry (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "pi/src/index.test.ts \"finds the result's data in uiData, and only a call with a view has it there\"" },
  { n: 93, leg: "core-view", title: "View data carry (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "tool-views.test.ts \"a result's structured data stands where the view looks for it too, and nothing else of the result changes\"" },
  { n: 93, leg: "vercel-view", title: "View data carry (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-mcp-view-fixtures.gen.test.ts \"the data for a view stands in one place, whether the tool or the result names the view\"" },
  { n: 93, leg: "kept-open", title: "View data carry (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: leg (c), a kept-open result and the final one after it" },
  { n: 94, leg: "vercel", title: "A tool's declared view (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"that the server declares on its tool is on the call and on its result, the address alone\" and \"leaves alone what a result says of its own view\" and \"is not taken from a tool that is no MCP tool, or from no address\"" },
  { n: 94, leg: "capture", title: "A tool's declared view (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-mcp-view-fixtures.gen.test.ts \"this package names the view that stands on the tool, and only that one\"" },
  { n: 94, leg: "claude", title: "A tool's declared view (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\", leg (e)" },
  { n: 94, leg: "openai", title: "A tool's declared view (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\", leg (e)" },
  { n: 94, leg: "adk", title: "A tool's declared view (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\", leg (e)" },
  { n: 94, leg: "vercel-recorded", title: "A tool's declared view (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\", leg (e)" },
  { n: 94, leg: "pi", title: "A tool's declared view (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no result has a view that its native did not carry, and the data of one that did is view data\", leg (e)" },
  { n: 95, leg: "claude", title: "The step-limit code (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/step-limit.test.ts \"closes the turn whose result says that the limit on turns was reached, with the turn's usage\" and \"%s keeps the SDK's own word\" and \"the end reason names it where nothing else does, and an error that came first decides\"" },
  { n: 95, leg: "vercel", title: "The step-limit code (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"finish stoppedBy (ai>=7.0.181) rides ext.vercel.stopped-by on every close arm\"" },
  { n: 95, leg: "adk", title: "The step-limit code (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/abort.test.ts \"the same rate-limit error at @google/adk 2.7.0, whose code is UNKNOWN_ERROR, emits one error and closes turn.error UNKNOWN_ERROR\", the code; not the call-limit sentence" },
  { n: 95, leg: "openai-end", title: "The step-limit code (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"openai: a run that a tool's result ended says nothing of a limit\"" },
  { n: 95, leg: "adk-limit", title: "The step-limit code (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"adk: ADK's own error keeps its code, and the host's word names the limit on the close alone\"" },
  { n: 96, leg: "claude", title: "Values an option leaves out (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 96's binding sentence: the normalizer offers no option of §8.0 item 45" },
  { n: 96, leg: "openai", title: "Values an option leaves out (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 96's binding sentence: the normalizer offers no option of §8.0 item 45" },
  { n: 96, leg: "adk", title: "Values an option leaves out (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 96's binding sentence: the normalizer offers no option of §8.0 item 45" },
  { n: 96, leg: "vercel", title: "Values an option leaves out (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 96's binding sentence: the normalizer offers no option of §8.0 item 45" },
  { n: 96, leg: "pi", title: "Values an option leaves out (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 96's binding sentence: the normalizer offers no option of §8.0 item 45" },
  { n: 97, leg: "claude", title: "Values emitted on request (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/listed-members.test.ts \"stays on the server by default, whole\" and \"carryAccountState: the limits of the account\"" },
  { n: 97, leg: "openai", title: "Values emitted on request (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/kept-out.test.ts \"%s: out by default, sent with carryToolList\" and \"sent with carryCost\"" },
  { n: 97, leg: "pi", title: "Values emitted on request (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "pi/src/index.test.ts \"%s lets out its own kind and no other\" and \"a cost, the thinking level and diagnostics, on every event that can hold them\"" },
  { n: 97, leg: "adk", title: "Values emitted on request (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/context-compaction.test.ts \"in the run: a sign in a message of its own, the times, and the agent's answer (hostCompletion %s)\"" },
  { n: 97, leg: "vercel", title: "Values emitted on request (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/index.test.ts \"stays on the server, whatever else the part holds; clients get the sign and the server's name\" and \"only the members that name a cost go; what the provider reads back goes whole, with what is in it\"" },
  { n: 97, leg: "claude-listed", title: "Values emitted on request (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"on request, …: nothing of it without the options, and with them it stands at the named places alone\", read from the package's mapping.json" },
  { n: 97, leg: "openai-listed", title: "Values emitted on request (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"on request, …: nothing of it without the options, and with them it stands at the named places alone\", read from the package's mapping.json" },
  { n: 97, leg: "adk-listed", title: "Values emitted on request (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"on request, …: nothing of it without the options, and with them it stands at the named places alone\", read from the package's mapping.json" },
  { n: 97, leg: "vercel-listed", title: "Values emitted on request (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"on request, …: nothing of it without the options, and with them it stands at the named places alone\", read from the package's mapping.json" },
  { n: 97, leg: "pi-listed", title: "Values emitted on request (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"on request, …: nothing of it without the options, and with them it stands at the named places alone\", read from the package's mapping.json" },
  { n: 98, leg: "claude", title: "Claude framework-written failure messages (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/notice.test.ts \"is a notice of the framework without a model, with the same words, and the turn ends as an error\" and \"is one in a subagent's turn too, and the subagent's report stays a tool result\" and \"has a refusal's details on its first block, or on the message if it has none\" and \"both signs are needed\"" },
  { n: 98, leg: "claude-choice", title: "Claude framework-written failure messages (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"claude: a failure that the framework writes as a message is a notice with the fixed sentence, and with its words on the host's choice\"" },
  { n: 99, leg: "claude", title: "Mapping change (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "mapping-changes.contract.test.ts \"the changes to a mapping that $name lists\", the triple leg over the package's mapping-changes.json" },
  { n: 99, leg: "openai", title: "Mapping change (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "mapping-changes.contract.test.ts \"the changes to a mapping that $name lists\", the triple leg over the package's mapping-changes.json" },
  { n: 99, leg: "adk", title: "Mapping change (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "mapping-changes.contract.test.ts \"the changes to a mapping that $name lists\", the triple leg over the package's mapping-changes.json" },
  { n: 99, leg: "vercel", title: "Mapping change (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "mapping-changes.contract.test.ts \"the changes to a mapping that $name lists\", the triple leg over the package's mapping-changes.json" },
  { n: 99, leg: "pi", title: "Mapping change (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "mapping-changes.contract.test.ts \"the changes to a mapping that $name lists\", the triple leg over the package's mapping-changes.json" },
  { n: 99, leg: "pi-withholding", title: "Mapping change (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "withheld-parts.contract.test.ts \"pi, %s: nothing of it goes out, and the rest is as without it\" and \"pi: what an answer or a provider needs back goes out as it came, a key in it included\", the withholding leg" },
  { n: 99, leg: "told-apart", title: "Mapping change (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: the test by which an entry says the earlier events are told from the later, which the entries state in words; and the later events against every other item that binds the normalizer for that input; and the whole later sequence, since an entry lists the events that differ and the rest of what goes out is compared with nothing" },
  { n: 100, leg: "claude", title: "A cut reply's finish reason, whatever the outcome (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"%s: one turn.done that says token_limit, and the same reply uncut says something else\"" },
  { n: 100, leg: "adk", title: "A cut reply's finish reason, whatever the outcome (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"%s: one turn.done that says token_limit, and the same reply uncut says something else\"" },
  { n: 100, leg: "vercel", title: "A cut reply's finish reason, whatever the outcome (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"%s: one turn.done that says token_limit, and the same reply uncut says something else\"" },
  { n: 100, leg: "pi", title: "A cut reply's finish reason, whatever the outcome (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"%s: one turn.done that says token_limit, and the same reply uncut says something else\"" },
  { n: 100, leg: "openai", title: "A cut reply's finish reason, whatever the outcome (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"openai: a response that ends incomplete, by its event or by its status\"" },
  { n: 101, leg: "reducer", title: "A tool call's input before and without assembled arguments (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"(a) the reducer seeds {} and lands no result\"" },
  { n: 101, leg: "claude", title: "A tool call's input before and without assembled arguments (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"%s: the call has no result, its input comes before the message ends if at all, and a cut stream assembles nothing\"" },
  { n: 101, leg: "openai", title: "A tool call's input before and without assembled arguments (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"%s: the call has no result, its input comes before the message ends if at all, and a cut stream assembles nothing\"" },
  { n: 101, leg: "pi", title: "A tool call's input before and without assembled arguments (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"%s: the call has no result, its input comes before the message ends if at all, and a cut stream assembles nothing\"" },
  { n: 101, leg: "vercel", title: "A tool call's input before and without assembled arguments (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"(b) vercel: arguments that the cut left in pieces are no result, and the flush assembles nothing\"" },
  { n: 101, leg: "adk-pieces", title: "A tool call's input before and without assembled arguments (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: leg (b) for ADK, whose arguments can stream in pieces" },
  { n: 102, leg: "vercel", title: "A tool call not run because its reply was cut (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"vercel: a whole call beside a length reason, and no result of the framework: no tool.done\"" },
  { n: 102, leg: "claude", title: "A tool call not run because its reply was cut (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"claude: the framework's own error result for the call is an error and not a refusal\"" },
  { n: 102, leg: "openai", title: "A tool call not run because its reply was cut (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: whether a native of such a call is known for the OpenAI Agents SDK, and what goes out for it" },
  { n: 102, leg: "adk", title: "A tool call not run because its reply was cut (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: whether a native of such a call is known for ADK, and what goes out for it" },
  { n: 102, leg: "pi", title: "A tool call not run because its reply was cut (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: whether a native of such a call is known for Pi, and what goes out for it" },
  { n: 103, leg: "flush", title: "A stream a normalizer ends early (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "core/src/atomic-push.test.ts \"flush() that throws: error, then the wrapper closes what the consumer saw open (INV-FLUSH), no throw\", the closing that every reference normalizer uses" },
  { n: 103, leg: "ends-early", title: "A stream a normalizer ends early (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "core/src/atomic-push.limit.test.ts \"at the third fault past the limit the stream ends: the error, the closes, and nothing more\", the closing that every reference normalizer uses" },
  { n: 104, leg: "message-and-state", title: "What a reducer does while a part of its condition is set (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"(a) the state part alone: messages go on, a state change waits, a snapshot ends it\" and \"(c) the caller can tell which part is set\" and \"(d) a sign that arrives on the stream sets nothing\"" },
  { n: 105, leg: "recordings", title: "What a fold holds of a framework's own values (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "endings-and-reader.contract.test.ts \"(a) no ext event of a recording folds\"" },
  { n: 105, leg: "late-value", title: "What a fold holds of a framework's own values (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "endings-and-reader.contract.test.ts \"(b) a late value goes to its message, and is kept in storage\"" },
  { n: 106, title: "The form of an input (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-form.contract.test.ts \"the form of an input\" and \"two deliveries with one id\" and \"a receipt\"" },
  { n: 107, leg: "check", title: "An input of an earlier revision (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-form.contract.test.ts \"whatever a package can still write for, the check can serve\"" },
  { n: 107, leg: "host", title: "An input of an earlier revision (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on answers of an earlier revision (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 108, title: "The receipt, and what a sender is told (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on the settings of an input, a part of a message and the record of an input (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 108, leg: "refusal-text", title: "The receipt, and what a sender is told (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: leg (e): the refusals of the sample host carry no message" },
  { n: 109, title: "One input, applied once (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on the record of an input and held inputs (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 110, title: "An input ends once (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on a death at every write, the turns of a hand-over and the error of a take-over (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 111, title: "The answers of a pause (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on answers and the questions of a pause (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 111, leg: "client-call", title: "The answers of a pause (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on a call that the framework leaves to the caller and on one that a question names and the client runs (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 112, title: "A message while an ask is open (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on answers and the questions of a pause (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 113, title: "A call that may have run (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on answers, when the server stops or the run goes on (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 114, title: "A message into a running run (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on a message into a running run (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 115, title: "A stop (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on a stop (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 115, leg: "stop-ends-open-call", title: "A stop (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: a stop for an input that waits on a question and whose paused turn also lists a call, and the result for that call that comes after the receipt" },
  { n: 116, leg: "claude", title: "The host's stop, told to the Normalizer (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the turn closes once, as cancelled, and without the app's word it reads as cut off\", with a call open" },
  { n: 116, leg: "openai", title: "The host's stop, told to the Normalizer (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the turn closes once, as cancelled, and without the app's word it reads as cut off\", with a call open" },
  { n: 116, leg: "adk", title: "The host's stop, told to the Normalizer (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the turn closes once, as cancelled, and without the app's word it reads as cut off\", with a call open" },
  { n: 116, leg: "vercel", title: "The host's stop, told to the Normalizer (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the turn closes once, as cancelled, and without the app's word it reads as cut off\", with a call open" },
  { n: 116, leg: "pi", title: "The host's stop, told to the Normalizer (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the turn closes once, as cancelled, and without the app's word it reads as cut off\", with a call open" },
  { n: 117, title: "The standing a host reports (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on the host's reports (§10 preamble: the reference SDK ships no host and runs the item through a sample host)" },
  { n: 117, leg: "after-flush", title: "The standing a host reports (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: leg (h), no native event after flush()" },
  { n: 117, leg: "own-run-listed", title: "The standing a host reports (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: legs (i) and (j), the run that the host lists itself" },
  { n: 118, leg: "reducer", title: "Folding `input.update` and reading a standing (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-reading.contract.test.ts \"the reports on an input\" and \"how an input stands\" and \"a receipt that gets into a stream\" and \"an older client\"" },
  { n: 118, leg: "core", title: "Folding `input.update` and reading a standing (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-standing.test.ts \"the greater number counts, not the later event, and a report replaces the whole record\"" },
  { n: 118, leg: "between-turns", title: "Folding `input.update` and reading a standing (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"between two runs it changes neither of them\"" },
  { n: 118, leg: "open-call", title: "Folding `input.update` and reading a standing (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "open-calls-and-nested-work.contract.test.ts \"a standing says nothing of a call left to the caller\"" },
  { n: 119, leg: "reducer", title: "Input ids on the stream (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-reading.contract.test.ts \"the ids of inputs on a turn\"" },
  { n: 119, leg: "host", title: "Input ids on the stream (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "input-host.test.ts \"a sample host for the input side\", the cases on the turns of a hand-over (§10 preamble)" },
  { n: 119, leg: "result-turn", title: "Input ids on the stream (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: the turn whose first message is a handed-over result names the input that carried it" },
  { n: 119, leg: "claude", title: "Input ids on the stream (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 119's binding sentence: the normalizer takes no input ids at construction" },
  { n: 119, leg: "openai", title: "Input ids on the stream (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 119's binding sentence: the normalizer takes no input ids at construction" },
  { n: 119, leg: "adk", title: "Input ids on the stream (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 119's binding sentence: the normalizer takes no input ids at construction" },
  { n: 119, leg: "vercel", title: "Input ids on the stream (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 119's binding sentence: the normalizer takes no input ids at construction" },
  { n: 119, leg: "pi", title: "Input ids on the stream (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 119's binding sentence: the normalizer takes no input ids at construction" },
  { n: 120, leg: "claude", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no report on an input is in any output, and no late result comes from the end of the stream\"" },
  { n: 120, leg: "openai", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no report on an input is in any output, and no late result comes from the end of the stream\"" },
  { n: 120, leg: "adk", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no report on an input is in any output, and no late result comes from the end of the stream\"" },
  { n: 120, leg: "vercel", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no report on an input is in any output, and no late result comes from the end of the stream\"" },
  { n: 120, leg: "pi", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "output-rules.contract.test.ts \"%s: no report on an input is in any output, and no late result comes from the end of the stream\"" },
  { n: 120, leg: "reducer", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-reading.contract.test.ts \"a result that comes late\"" },
  { n: 120, leg: "claude-fed", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"control: a stream without a report holds none\" and \"before any run, and while a run's turn is open, it is refused and never sent later\"" },
  { n: 120, leg: "openai-fed", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"control: a stream without a report holds none\" and \"before any run, and while a run's turn is open, it is refused and never sent later\"" },
  { n: 120, leg: "adk-fed", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"control: a stream without a report holds none\" and \"before any run, and while a run's turn is open, it is refused and never sent later\"" },
  { n: 120, leg: "vercel-fed", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"control: a stream without a report holds none\" and \"before any run, and while a run's turn is open, it is refused and never sent later\"" },
  { n: 120, leg: "pi-fed", title: "Late results (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"control: a stream without a report holds none\" and \"before any run, and while a run's turn is open, it is refused and never sent later\"" },
  { n: 120, leg: "claude-made", title: "Late results (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/late-results.test.ts \"finds the call by the task, and names no message for a call of an earlier run\" and \"is not sent while the call has no result yet, nor where the notice closes a subagent's turn\"" },
  { n: 121, leg: "claude", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"a question that the host reports\"" },
  { n: 121, leg: "openai", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"a question that the host reports\"" },
  { n: 121, leg: "adk", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"a question that the host reports\"" },
  { n: 121, leg: "vercel", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"a question that the host reports\"" },
  { n: 121, leg: "pi", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"a question that the host reports\"" },
  { n: 121, leg: "shown-twice", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"%s: a host that reports it too, whenever it does, gets no second question and no second turn\", the packages whose framework shows such a question" },
  { n: 121, leg: "claude-stopped", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: a question reported after the stop is not asked, and leaves one sign without its words\"" },
  { n: 121, leg: "openai-stopped", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: a question reported after the stop is not asked, and leaves one sign without its words\"" },
  { n: 121, leg: "adk-stopped", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: a question reported after the stop is not asked, and leaves one sign without its words\"" },
  { n: 121, leg: "vercel-stopped", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: a question reported after the stop is not asked, and leaves one sign without its words\"" },
  { n: 121, leg: "pi-stopped", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: a question reported after the stop is not asked, and leaves one sign without its words\"" },
  { n: 121, leg: "unread-end", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "question-ends-and-main-agent.contract.test.ts \"…: it leaves one sign that holds nothing of it, and the question stays open\" and \"…: one that can be read and names no open question gives nothing\"" },
  { n: 121, leg: "claude-between-runs", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "question-ends-and-main-agent.contract.test.ts \"after a run that %s, the main agent's question is asked, in the turn of the run that starts\" and \"%s it is refused, with one sign\" and \"after a paused run a new question is asked, and one under a used id is not\", a subagent's question reaches the package as one without the host's statement" },
  { n: 121, leg: "claude-no-turn", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-question.contract.test.ts \"a question of a run that comes before it is asked in the run's turn\" and \"a question of its own before a run has a turn of its own, and the run says what it says without it\" and \"between two runs a question has a turn of its own, and the second run keeps its close\" and \"a question of its own, then one of the run: the first stands alone, the second is the run's\" and \"after a run that failed the question is not asked, and leaves one sign without its words\" and \"after a run that failed, a question in the next run's turn is asked there, with no sign\" and \"a run that the host says has failed closes its one turn as failed, whatever is being asked in it\" and \"a failure that the host reports after a question of its own, with no run between, has a turn of its own\" and \"a question of its own that has ended before the run leaves a turn that closes well and counts nothing\"" },
  { n: 121, leg: "openai-no-turn", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-question.contract.test.ts \"a question of a run that comes before it is asked in the run's turn\" and \"a question of its own before a run has a turn of its own, and the run says what it says without it\" and \"between two runs a question has a turn of its own, and the second run keeps its close\" and \"a question of its own, then one of the run: the first stands alone, the second is the run's\" and \"after a run that failed the question is not asked, and leaves one sign without its words\" and \"after a run that failed, a question in the next run's turn is asked there, with no sign\" and \"a run that the host says has failed closes its one turn as failed, whatever is being asked in it\" and \"a failure that the host reports after a question of its own, with no run between, has a turn of its own\" and \"a question of its own that has ended before the run leaves a turn that closes well and counts nothing\"" },
  { n: 121, leg: "adk-no-turn", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-question.contract.test.ts \"a question of a run that comes before it is asked in the run's turn\" and \"a question of its own before a run has a turn of its own, and the run says what it says without it\" and \"between two runs a question has a turn of its own, and the second run keeps its close\" and \"a question of its own, then one of the run: the first stands alone, the second is the run's\" and \"after a run that failed the question is not asked, and leaves one sign without its words\" and \"after a run that failed, a question in the next run's turn is asked there, with no sign\" and \"a run that the host says has failed closes its one turn as failed, whatever is being asked in it\" and \"a failure that the host reports after a question of its own, with no run between, has a turn of its own\" and \"a question of its own that has ended before the run leaves a turn that closes well and counts nothing\"" },
  { n: 121, leg: "vercel-no-turn", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-question.contract.test.ts \"a question of a run that comes before it is asked in the run's turn\" and \"a question of its own before a run has a turn of its own, and the run says what it says without it\" and \"between two runs a question has a turn of its own, and the second run keeps its close\" and \"a question of its own, then one of the run: the first stands alone, the second is the run's\" and \"after a run that failed the question is not asked, and leaves one sign without its words\" and \"after a run that failed, a question in the next run's turn is asked there, with no sign\" and \"a run that the host says has failed closes its one turn as failed, whatever is being asked in it\" and \"a failure that the host reports after a question of its own, with no run between, has a turn of its own\"" },
  { n: 121, leg: "pi-no-turn", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-question.contract.test.ts \"a question of a run that comes before it is asked in the run's turn\" and \"a question of its own before a run has a turn of its own, and the run says what it says without it\" and \"between two runs a question has a turn of its own, and the second run keeps its close\" and \"a question of its own, then one of the run: the first stands alone, the second is the run's\" and \"after a run that failed the question is not asked, and leaves one sign without its words\" and \"after a run that failed, a question in the next run's turn is asked there, with no sign\" and \"a run that the host says has failed closes its one turn as failed, whatever is being asked in it\" and \"a failure that the host reports after a question of its own, with no run between, has a turn of its own\" and \"a question of its own that has ended before the run leaves a turn that closes well and counts nothing\"" },
  { n: 121, leg: "vercel-c5", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 121's binding sentence: the question's turn closes paused from the push, as host obligation 12 allows (§10 item 121 (c5)); host-question.contract.test.ts \"a question of its own that has ended before the run leaves a turn that closes well and counts nothing\" asserts that close" },
  { n: 121, leg: "claude-event", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: an end of a question that can't be read leaves the same sign where the original was asked for, and the close names the question\" and \"…: a member of the question event that nobody reads changes nothing\"" },
  { n: 121, leg: "openai-event", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: an end of a question that can't be read leaves the same sign where the original was asked for, and the close names the question\" and \"…: a member of the question event that nobody reads changes nothing\"" },
  { n: 121, leg: "adk-event", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: an end of a question that can't be read leaves the same sign where the original was asked for, and the close names the question\" and \"…: a member of the question event that nobody reads changes nothing\"" },
  { n: 121, leg: "vercel-event", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: an end of a question that can't be read leaves the same sign where the original was asked for, and the close names the question\" and \"…: a member of the question event that nobody reads changes nothing\"" },
  { n: 121, leg: "pi-event", title: "One ask for a question, and a question the stream does not carry (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: an end of a question that can't be read leaves the same sign where the original was asked for, and the close names the question\" and \"…: a member of the question event that nobody reads changes nothing\"" },
  { n: 122, leg: "vercel", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the turn waits, asks nothing, and names the call as open\"" },
  { n: 122, leg: "vercel-result", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the app reports the result to the next run, and one conversation holds the call and one result\"" },
  { n: 122, leg: "adk", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the turn waits, asks nothing, and names the call as open\"" },
  { n: 122, leg: "adk-result", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: the app reports the result to the next run, and one conversation holds the call and one result\"" },
  { n: 122, leg: "vercel-approval", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"vercel: with an approval beside it, the approval is asked and the other call is open\"" },
  { n: 122, leg: "vercel-input", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"vercel: a result in a later run says the arguments the call ran with; one in the same run with the same arguments does not\"" },
  { n: 122, leg: "claude-no-ran-input", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "host-events.contract.test.ts \"%s: a result says nothing of the arguments the call ran with\" and \"%s: no recorded result says what a call ran with\"" },
  { n: 122, leg: "openai-no-ran-input", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "host-events.contract.test.ts \"%s: a result says nothing of the arguments the call ran with\" and \"%s: no recorded result says what a call ran with\"" },
  { n: 122, leg: "adk-no-ran-input", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "host-events.contract.test.ts \"%s: a result says nothing of the arguments the call ran with\" and \"%s: no recorded result says what a call ran with\"" },
  { n: 122, leg: "pi-no-ran-input", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "host-events.contract.test.ts \"%s: a result says nothing of the arguments the call ran with\" and \"%s: no recorded result says what a call ran with\"" },
  { n: 122, leg: "adk-reported-no-ran-input", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: a result that the app reports says nothing of the arguments the call ran with, also where the report holds such a member\", which also runs for the Vercel AI SDK package; the packages for the Claude Agent SDK, the OpenAI Agents SDK and Pi read no such report: \"%s: reads no result that the app reports, so such a report gives no result at all\"" },
  { n: 122, leg: "vercel-no-ran-input", title: "Calls left to the caller (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 122's binding sentence: leg (f) binds a normalizer whose framework's result event does not state the arguments a call ran with, and the Vercel AI SDK's states them (leg (d), the row vercel-input)" },
  { n: 122, leg: "adk-input", title: "Calls left to the caller (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 122's binding sentence: leg (d) binds a normalizer whose framework's result event states the arguments a call ran with, and ADK's does not (leg (f), the row adk-no-ran-input)" },
  { n: 122, leg: "claude", title: "Calls left to the caller (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 122's binding sentence: legs (a) and (b) bind a normalizer targeting the Vercel AI SDK or ADK, and leg (d) one whose framework states the arguments of a result" },
  { n: 122, leg: "openai", title: "Calls left to the caller (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 122's binding sentence: legs (a) and (b) bind a normalizer targeting the Vercel AI SDK or ADK, and leg (d) one whose framework states the arguments of a result" },
  { n: 122, leg: "pi", title: "Calls left to the caller (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 122's binding sentence: legs (a) and (b) bind a normalizer targeting the Vercel AI SDK or ADK, and leg (d) one whose framework states the arguments of a result" },
  { n: 122, leg: "claude-stays-an-ask", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "client-tool-stays-an-ask.contract.test.ts \"…: a request for the tool %s is asked, and the paused close lists no open call\" and \"claude: also where the app has named the tool as its client's\", no package has a means of naming a call, so the sentence on such a means is N/A" },
  { n: 122, leg: "openai-stays-an-ask", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "client-tool-stays-an-ask.contract.test.ts \"…: a request for the tool %s is asked, and the paused close lists no open call\" and \"openai: also where the app has named the tool as its client's, with the real SDK\", no package has a means of naming a call, so the sentence on such a means is N/A" },
  { n: 122, leg: "count", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "open-calls-and-nested-work.contract.test.ts \"a call left to the caller: what ends the count\"" },
  { n: 122, leg: "host-written-result", title: "Calls left to the caller (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: a result that the host wrote for a call it ended, fed before a run's natives to a normalizer for the Vercel AI SDK and for ADK" },
  { n: 122, leg: "host-ends-call", title: "Calls left to the caller (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: a host that ends such a call, refuses its result and records the end, and a stop for an input whose only open item is such a call; the sample host has no such path" },
  { n: 122, leg: "so-far-vercel", title: "Calls left to the caller (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/result-so-far.test.ts \"a call with a result so far is not left to the app\"" },
  { n: 122, leg: "so-far-adk", title: "Calls left to the caller (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/open-calls.test.ts \"one that got a response is not named, whatever ADK says about more to come\"" },
  { n: 122, leg: "paused-close", title: "Calls left to the caller (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "open-calls-and-nested-work.contract.test.ts \"a paused close and a result so far\"" },
  { n: 122, leg: "host-names-so-far", title: "Calls left to the caller (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: a host's own paused turn that names a call whose result so far stands in an earlier turn; the sample host has no such path" },
  { n: 123, title: "A person's words (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"a person's words that the framework repeats on its stream\"" },
  { n: 123, leg: "recordings", title: "A person's words (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "input-reading.contract.test.ts \"no stream opens a message for a person's words, but in a live session\"" },
  { n: 123, leg: "adk-live", title: "A person's words (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/persons-words.test.ts \"is a message of the person, with all its pieces; the agent's answer is the next one\" and \"the count of tokens is never on it, also when the turn ends right after\"" },
  { n: 123, leg: "reducer", title: "A person's words (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-reading.contract.test.ts \"a snapshot that holds a person's message\"" },
  { n: 123, leg: "claude-places", title: "A person's words (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: it changes nothing else, and its words are in no event of ours\"" },
  { n: 123, leg: "pi-places", title: "A person's words (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"%s: it changes nothing else, and its words are in no event of ours\"" },
  { n: 124, leg: "adk-ask", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/index.test.ts \"(d) plain requireConfirmation: the confirmation-request event closes paused with ONE approval ask…\"" },
  { n: 124, leg: "adk-choice", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/questions.test.ts \"its call is a card and a question with its options, and the turn waits\"" },
  { n: 124, leg: "adk-waiting", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/held-response.test.ts \"the turn pauses for the call: it has no result, whatever the tool returned beside its request\" and \"the turn ends well: the response is the call's one result, before the words that the model wrote after it\" and \"the stream is cut: nothing goes out for the call\"" },
  { n: 124, leg: "adk-both-runs", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "input-side-packages.contract.test.ts \"an ADK call that waits for a person\"" },
  { n: 124, leg: "claude-host-error", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: two servers with the same ids give the same failed turn, and it holds no block\"" },
  { n: 124, leg: "openai-host-error", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: two servers with the same ids give the same failed turn, and it holds no block\"" },
  { n: 124, leg: "adk-host-error", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: two servers with the same ids give the same failed turn, and it holds no block\"" },
  { n: 124, leg: "vercel-host-error", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: two servers with the same ids give the same failed turn, and it holds no block\"" },
  { n: 124, leg: "pi-host-error", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-events.contract.test.ts \"%s: two servers with the same ids give the same failed turn, and it holds no block\"" },
  { n: 124, leg: "claude-form", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/question-form.test.ts \"is a form with one property for each question, in order, and its choices\" and \"is answered by the filled form, or by the tool's own form of it\" and \"is an approval where no question can be read, or two have the same text, and so is every other call\"" },
  { n: 124, leg: "claude-own-words", title: "Asks, waiting calls and results of single frameworks (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "package-rules.contract.test.ts \"is a form that offers each choice and, last, the person's own words\" and \"is a plain approval where two questions have the same text\"" },
  { n: 125, title: "ADK retrieved documents off the `source` event (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/grounding-sources.test.ts \"stays out by default, whatever its form, and so does everything but the title and the page number\" and \"with carryDocumentAddress it goes out: a link, or beside the document; nothing else does\" and \"a title stays as it is given, also where it equals the address\" and \"a chunk with a web page beside the document is the page; one whose member is no object is an empty document\" and \"the option moves nothing else: the same events, ids and citations, and a tool's result as it came\"" },
  { n: 126, title: "OpenAI hosted-tool connection settings off carries (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/index.test.ts \"createOpenaiNormalizer — a hosted MCP entry is carried as its listing members\" and \"an object of another type beside a server label, in both spellings of every member\" and \"a container network policy, in both spellings\"" },
  { n: 127, title: "Vercel approval-request signatures off the wire (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/failure-text.test.ts \"near misses in a tool's data stay: a signature of anything else, an approval of the app's own, a credit token\" and \"another signature with the same name stays\", and the cases beside them" },
  { n: 128, leg: "claude", title: "Failure text: a fixed string by default (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/failure-words.test.ts \"the code of a failure and its place stay\" and \"no other copy holds the key\"" },
  { n: 128, leg: "openai", title: "Failure text: a fixed string by default (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "openai-agents/src/failures.test.ts \"the error of a hosted call keeps its codes, and the fixed text stands for its message unless asked for\" and \"the SDK's own fixed sentences stay\"" },
  { n: 128, leg: "adk", title: "Failure text: a fixed string by default (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/public-failures.test.ts \"%s: stay on the server, and a fixed text goes out\" and \"%s: go out without the key when the app asks for them\"" },
  { n: 128, leg: "vercel", title: "Failure text: a fixed string by default (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "vercel-ai/src/failure-text.test.ts \"a tool that throws: the error text and its copy in the content; the outcome stays\" and \"this package's own text for a file that could not be loaded\"" },
  { n: 128, leg: "pi", title: "Failure text: a fixed string by default (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "pi/src/index.test.ts \"an error inside the original of an event this package does not know, and nothing else of it\"" },
  { n: 128, leg: "claude-listed", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"a failure, …: … by default\", read from the package's mapping.json" },
  { n: 128, leg: "openai-listed", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"a failure, …: … by default\", read from the package's mapping.json" },
  { n: 128, leg: "adk-listed", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"a failure, …: … by default\", read from the package's mapping.json" },
  { n: 128, leg: "vercel-listed", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"a failure, …: … by default\", read from the package's mapping.json" },
  { n: 128, leg: "pi-listed", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"a failure, …: … by default\", read from the package's mapping.json" },
  { n: 128, leg: "claude-made", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"%s: a fixed sentence by default, and the words on the host's choice\"" },
  { n: 128, leg: "openai-made", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"%s: a fixed sentence by default, and the words on the host's choice\"" },
  { n: 128, leg: "adk-made", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"%s: a fixed sentence by default, and the words on the host's choice\"" },
  { n: 128, leg: "vercel-made", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"%s: a fixed sentence by default, and the words on the host's choice\"" },
  { n: 128, leg: "pi-made", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "refusal-and-failure-text.contract.test.ts \"%s: a fixed sentence by default, and the words on the host's choice\"" },
  { n: 128, leg: "claude-copies", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: a text with the form of a code stays, and any other gives way to the fixed one\" and \"%s, %s: every text stays where the package can tell that it is the app's, and else the rule holds\"" },
  { n: 128, leg: "openai-copies", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: a text with the form of a code stays, and any other gives way to the fixed one\" and \"%s, %s: every text stays where the package can tell that it is the app's, and else the rule holds\"" },
  { n: 128, leg: "adk-copies", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: a text with the form of a code stays, and any other gives way to the fixed one\" and \"%s, %s: every text stays where the package can tell that it is the app's, and else the rule holds\"" },
  { n: 128, leg: "vercel-copies", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: a text with the form of a code stays, and any other gives way to the fixed one\" and \"%s, %s: every text stays where the package can tell that it is the app's, and else the rule holds\"" },
  { n: 128, leg: "pi-copies", title: "Failure text: a fixed string by default (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: a text with the form of a code stays, and any other gives way to the fixed one\" and \"%s, %s: every text stays where the package can tell that it is the app's, and else the rule holds\"" },
  { n: 129, leg: "adk", title: "Published list (rc.10)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "google-adk/src/fixed-sentences.test.ts \"are nine\" and \"%s: stands in ADK's code, and goes out as it is\"" },
  { n: 129, leg: "claude-listed", title: "Published list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"are there, and every entry has a run that reaches each of its places\" and \"the package's own words are in its source, word for word\", read from the package's mapping.json" },
  { n: 129, leg: "openai-listed", title: "Published list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"are there, and every entry has a run that reaches each of its places\" and \"the package's own words are in its source, word for word\", read from the package's mapping.json" },
  { n: 129, leg: "adk-listed", title: "Published list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"are there, and every entry has a run that reaches each of its places\" and \"the package's own words are in its source, word for word\", read from the package's mapping.json" },
  { n: 129, leg: "vercel-listed", title: "Published list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"are there, and every entry has a run that reaches each of its places\" and \"the package's own words are in its source, word for word\", read from the package's mapping.json" },
  { n: 129, leg: "pi-listed", title: "Published list (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "published-lists.contract.test.ts \"are there, and every entry has a run that reaches each of its places\" and \"the package's own words are in its source, word for word\", read from the package's mapping.json" },
  { n: 130, title: "The writer mark decides nothing; `agjson/` keys (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "writer-mark-and-removal.contract.test.ts \"item 130 (a) to (d): the writer's mark is kept as it came, and changes nothing else\"" },
  { n: 130, leg: "recordings", title: "The writer mark decides nothing; `agjson/` keys (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "writer-mark-and-removal.contract.test.ts \"item 130 (e): no recording holds a reserved key that the text does not name\"" },
  { n: 131, leg: "reducer", title: "What a removal and a snapshot reach (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "writer-mark-and-removal.contract.test.ts \"item 131 (a) (b): a removal reaches messages only, and a snapshot only the lists that it carries\"" },
  { n: 131, leg: "schema", title: "What a removal and a snapshot reach (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "reader-streams.contract.test.ts \"each member of the result but the messages and the state is an optional one of the snapshot\"" },
  { n: 132, leg: "claude", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"after the run's close it goes out at once, alone, as it was fed, and changes nothing else\" and \"two of them go out in the order in which they came, whatever their numbers\" and \"before any run, and while a run's turn is open, it is refused and never sent later\" and \"in the turn of a run that waits in a question it is refused, and the turn stays as it is\" and \"one that is no report is refused as malformed\" and \"after a question of its own it closes that question's turn first\" and \"after a question of its own that has ended, that turn closes well and counts nothing\" and \"members that nobody knows are left out, and one sign names no more than the first of them\"" },
  { n: 132, leg: "openai", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"after the run's close it goes out at once, alone, as it was fed, and changes nothing else\" and \"two of them go out in the order in which they came, whatever their numbers\" and \"before any run, and while a run's turn is open, it is refused and never sent later\" and \"in the turn of a run that waits in a question it is refused, and the turn stays as it is\" and \"one that is no report is refused as malformed\" and \"after a question of its own it closes that question's turn first\" and \"after a question of its own that has ended, that turn closes well and counts nothing\" and \"members that nobody knows are left out, and one sign names no more than the first of them\"" },
  { n: 132, leg: "adk", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"after the run's close it goes out at once, alone, as it was fed, and changes nothing else\" and \"two of them go out in the order in which they came, whatever their numbers\" and \"before any run, and while a run's turn is open, it is refused and never sent later\" and \"in the turn of a run that waits in a question it is refused, and the turn stays as it is\" and \"one that is no report is refused as malformed\" and \"after a question of its own it closes that question's turn first\" and \"after a question of its own that has ended, that turn closes well and counts nothing\" and \"members that nobody knows are left out, and one sign names no more than the first of them\"" },
  { n: 132, leg: "vercel", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"after the run's close it goes out at once, alone, as it was fed, and changes nothing else\" and \"two of them go out in the order in which they came, whatever their numbers\" and \"before any run, and while a run's turn is open, it is refused and never sent later\" and \"in the turn of a run that waits in a question it is refused, and the turn stays as it is\" and \"one that is no report is refused as malformed\" and \"after a question of its own it closes that question's turn first\" and \"after a question of its own that has ended, that turn closes well and counts nothing\" and \"members that nobody knows are left out, and one sign names no more than the first of them\"" },
  { n: 132, leg: "pi", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "host-report.contract.test.ts \"after the run's close it goes out at once, alone, as it was fed, and changes nothing else\" and \"two of them go out in the order in which they came, whatever their numbers\" and \"before any run, and while a run's turn is open, it is refused and never sent later\" and \"in the turn of a run that waits in a question it is refused, and the turn stays as it is\" and \"one that is no report is refused as malformed\" and \"after a question of its own it closes that question's turn first\" and \"after a question of its own that has ended, that turn closes well and counts nothing\" and \"members that nobody knows are left out, and one sign names no more than the first of them\"" },
  { n: 132, leg: "claude-signs", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: the sign of a refused report names no member that wasn't there\"" },
  { n: 132, leg: "openai-signs", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: the sign of a refused report names no member that wasn't there\"" },
  { n: 132, leg: "adk-signs", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: the sign of a refused report names no member that wasn't there\"" },
  { n: 132, leg: "vercel-signs", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: the sign of a refused report names no member that wasn't there\"" },
  { n: 132, leg: "pi-signs", title: "A report a host feeds (rc.10)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "carried-parts-and-words.contract.test.ts \"…: the sign of a refused report names no member that wasn't there\"" },
  { n: 132, leg: "nested-and-early", title: "A report a host feeds (rc.10)", disposition: "NO TEST YET", evidence: "none", citation: "no test yet: leg (d), a report while a nested turn is open, and leg (f), one after a stream that ended early" },
  { n: 133, leg: "openai", title: "OpenAI thinking and text in stream order (rc.10)", disposition: "RUNNABLE", evidence: "corpus", citation: "carried-parts-and-words.contract.test.ts \"in every recording in which a reply thinks before it speaks, the thinking starts first, and each part starts once\" and \"thinking and text start in the order in which the stream starts them, and wait for nothing\"" },
  { n: 133, leg: "claude", title: "OpenAI thinking and text in stream order (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 133 binds normalizers targeting the OpenAI Agents SDK" },
  { n: 133, leg: "adk", title: "OpenAI thinking and text in stream order (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 133 binds normalizers targeting the OpenAI Agents SDK" },
  { n: 133, leg: "vercel", title: "OpenAI thinking and text in stream order (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 133 binds normalizers targeting the OpenAI Agents SDK" },
  { n: 133, leg: "pi", title: "OpenAI thinking and text in stream order (rc.10)", disposition: "N/A", evidence: "none", citation: "§10 item 133 binds normalizers targeting the OpenAI Agents SDK" },
  { n: 134, leg: "same-events", title: "The `askId` of an ask that names a call (rc.11)", disposition: "RUNNABLE", evidence: "corpus", citation: "open-calls-and-nested-work.contract.test.ts \"%s: two instances built for different threads give the same ids for the same native events\"" },
  { n: 134, leg: "distinct", title: "The `askId` of an ask that names a call (rc.11)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/ask-id.test.ts \"is another one for other arguments, another tool, another session and another call\" and openai-agents/src/ask-id.test.ts \"is another one for another tool, action or argument\"" },
  { n: 134, leg: "saved-state", title: "The `askId` of an ask that names a call (rc.11)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "claude-agent-sdk/src/ask-id.test.ts \"both sides agree where a call's id has a sign of the form, and on arguments that a text can't hold plainly\" and \"both sides agree on arguments so deep that the event is cut\" (Claude Agent SDK); openai-call-ids.test.ts \"a question is on the card of its call, and the converter lists it under the same id\" (OpenAI Agents, with the installed framework)" },
  { n: 134, leg: "receiver", title: "The `askId` of an ask that names a call (rc.11)", disposition: "N/A", evidence: "none", citation: "§10 preamble: leg (d) binds an implementation that accepts answers and dispatches them to a framework, and the reference SDK ships none (item 72)" },
  { n: 135, leg: "pi", title: "Pi messages of an application's own type (rc.11)", disposition: "COVERED-BY", evidence: "fixture-only", citation: "pi/src/index.test.ts \"a message type that the app named\"" },
  { n: 135, leg: "claude", title: "Pi messages of an application's own type (rc.11)", disposition: "N/A", evidence: "none", citation: "§10 item 135 binds normalizers targeting Pi" },
  { n: 135, leg: "openai", title: "Pi messages of an application's own type (rc.11)", disposition: "N/A", evidence: "none", citation: "§10 item 135 binds normalizers targeting Pi" },
  { n: 135, leg: "adk", title: "Pi messages of an application's own type (rc.11)", disposition: "N/A", evidence: "none", citation: "§10 item 135 binds normalizers targeting Pi" },
  { n: 135, leg: "vercel", title: "Pi messages of an application's own type (rc.11)", disposition: "N/A", evidence: "none", citation: "§10 item 135 binds normalizers targeting Pi" },
  { n: 136, leg: "core", title: "A turn's usage that lacks a reply (rc.11)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "open-calls-and-nested-work.contract.test.ts \"the fold keeps the turn's usage as it came, a member it does not know included, and adds nothing to it\" and \"with no usage on the turn's end the turn's record has none\"" },
  { n: 136, leg: "corpus", title: "A turn's usage that lacks a reply (rc.11)", disposition: "RUNNABLE", evidence: "corpus", citation: "open-calls-and-nested-work.contract.test.ts \"in the recordings of the packages whose messages carry each reply's counts, no reply under a counted turn lacks them\"" },
  { n: 137, leg: "reducer", title: "Two calls of a thread under one `toolCallId`, and an ask that names it (rc.11)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "open-calls-and-nested-work.contract.test.ts \"two calls of a thread under one id, and a question that names it\"" },
  { n: 138, leg: "claude", title: "A Claude Agent SDK call's input with and without partial messages (rc.11)", disposition: "RUNNABLE", evidence: "fixture-only", citation: "claude-call-input.contract.test.ts \"the input of a Claude Agent SDK call, with partial messages and without\"" },
  { n: 138, leg: "claude-corpus", title: "A Claude Agent SDK call's input with and without partial messages (rc.11)", disposition: "RUNNABLE", evidence: "corpus", citation: "claude-call-input.contract.test.ts \"the recorded runs with partial messages\", over every corpus/*/claude.native.json that holds stream events" },
  { n: 138, leg: "others", title: "A Claude Agent SDK call's input with and without partial messages (rc.11)", disposition: "N/A", evidence: "none", citation: "\u00a710 item 138's binding sentence: the item binds a normalizer that targets the Claude Agent SDK, and every other normalizer records it N/A" },
];

// §10 item numbers as SPEC.md declares them: the numbered `N. **Title**` lines
// between the "## 10. Conformance" heading and the next "## " heading, read
// from the SDK's follower SPEC.md (sdks/typescript/SPEC.md — the copy the SDK
// mirror publishes; sync-spec.mjs --check keeps it byte-identical to
// protocol/SPEC.md).
// The test files a manifest citation may name, resolved from this file. A
// COVERED-BY citation quotes the covering it()/describe() title; the
// accounting test greps these files for it.
const CITED_TEST_FILES: Record<string, string> = {
  "reduce.test.ts": "../../core/src/reduce.test.ts",
  "agjson.test.ts": "../../core/src/agjson.test.ts",
  "replay.test.ts": "./replay.test.ts",
  "spec-conformance.test.ts": "./spec-conformance.test.ts",
  "claude-agent-sdk/src/index.test.ts": "../../claude-agent-sdk/src/index.test.ts",
  "openai-agents/src/index.test.ts": "../../openai-agents/src/index.test.ts",
  "openai-hosted.test.ts": "./openai-hosted.test.ts",
  "google-adk/src/index.test.ts": "../../google-adk/src/index.test.ts",
  "google-adk/src/relay-echo.test.ts": "../../google-adk/src/relay-echo.test.ts",
  "google-adk/src/in-band-errors.test.ts": "../../google-adk/src/in-band-errors.test.ts",
  "google-adk/src/abort.test.ts": "../../google-adk/src/abort.test.ts",
  "google-adk/src/oauth-state-keys.test.ts": "../../google-adk/src/oauth-state-keys.test.ts",
  "adk-pause.test.ts": "./adk-pause.test.ts",
  "vercel-ai/src/index.test.ts": "../../vercel-ai/src/index.test.ts",
  "stream-assembler.test.ts": "../../core/src/stream-assembler.test.ts",
  "wire.test.ts": "../../core/src/wire.test.ts",
  "json-patch.test.ts": "../../core/src/json-patch.test.ts",
  "ingest.test.ts": "../../core/src/ingest.test.ts",
  "input-check.test.ts": "../../core/src/input-check.test.ts",
  "record.test.ts": "../../core/src/record.test.ts",
  "native-member-copy.test.ts": "./native-member-copy.test.ts",
  "broken-natives.contract.test.ts": "./broken-natives.contract.test.ts",
  "carried-parts-and-words.contract.test.ts": "./carried-parts-and-words.contract.test.ts",
  "claude-agent-sdk/src/calls-and-errors.test.ts": "../../claude-agent-sdk/src/calls-and-errors.test.ts",
  "claude-agent-sdk/src/failure-words.test.ts": "../../claude-agent-sdk/src/failure-words.test.ts",
  "claude-agent-sdk/src/late-results.test.ts": "../../claude-agent-sdk/src/late-results.test.ts",
  "claude-agent-sdk/src/listed-members.test.ts": "../../claude-agent-sdk/src/listed-members.test.ts",
  "claude-agent-sdk/src/nested-parent.test.ts": "../../claude-agent-sdk/src/nested-parent.test.ts",
  "claude-agent-sdk/src/notice.test.ts": "../../claude-agent-sdk/src/notice.test.ts",
  "claude-agent-sdk/src/other-blocks.test.ts": "../../claude-agent-sdk/src/other-blocks.test.ts",
  "claude-agent-sdk/src/question-form.test.ts": "../../claude-agent-sdk/src/question-form.test.ts",
  "claude-agent-sdk/src/step-limit.test.ts": "../../claude-agent-sdk/src/step-limit.test.ts",
  "client-tool-stays-an-ask.contract.test.ts": "./client-tool-stays-an-ask.contract.test.ts",
  "core/src/atomic-push.limit.test.ts": "../../core/src/atomic-push.limit.test.ts",
  "core/src/atomic-push.test.ts": "../../core/src/atomic-push.test.ts",
  "endings-and-reader.contract.test.ts": "./endings-and-reader.contract.test.ts",
  "google-adk/src/approval-texts.test.ts": "../../google-adk/src/approval-texts.test.ts",
  "google-adk/src/context-compaction.test.ts": "../../google-adk/src/context-compaction.test.ts",
  "google-adk/src/fixed-sentences.test.ts": "../../google-adk/src/fixed-sentences.test.ts",
  "google-adk/src/grounding-sources.test.ts": "../../google-adk/src/grounding-sources.test.ts",
  "google-adk/src/open-calls.test.ts": "../../google-adk/src/open-calls.test.ts",
  "google-adk/src/google-run-tools.test.ts": "../../google-adk/src/google-run-tools.test.ts",
  "vercel-ai/src/result-so-far.test.ts": "../../vercel-ai/src/result-so-far.test.ts",
  "claude-agent-sdk/src/ask-id.test.ts": "../../claude-agent-sdk/src/ask-id.test.ts",
  "openai-agents/src/ask-id.test.ts": "../../openai-agents/src/ask-id.test.ts",
  "google-adk/src/held-response.test.ts": "../../google-adk/src/held-response.test.ts",
  "google-adk/src/mcp-media.test.ts": "../../google-adk/src/mcp-media.test.ts",
  "google-adk/src/part-signature.test.ts": "../../google-adk/src/part-signature.test.ts",
  "google-adk/src/persons-words.test.ts": "../../google-adk/src/persons-words.test.ts",
  "google-adk/src/public-failures.test.ts": "../../google-adk/src/public-failures.test.ts",
  "google-adk/src/questions.test.ts": "../../google-adk/src/questions.test.ts",
  "google-adk/src/tool-view.test.ts": "../../google-adk/src/tool-view.test.ts",
  "google-adk/src/unread-notice.test.ts": "../../google-adk/src/unread-notice.test.ts",
  "host-events.contract.test.ts": "./host-events.contract.test.ts",
  "host-question.contract.test.ts": "./host-question.contract.test.ts",
  "host-report.contract.test.ts": "./host-report.contract.test.ts",
  "input-form.contract.test.ts": "./input-form.contract.test.ts",
  "input-host.test.ts": "./input-host/input-host.test.ts",
  "openai-call-ids.test.ts": "./openai-call-ids.test.ts",
  "mapping-changes.contract.test.ts": "./mapping-changes.contract.test.ts",
  "claude-call-input.contract.test.ts": "./claude-call-input.contract.test.ts",
  "input-reading.contract.test.ts": "./input-reading.contract.test.ts",
  "input-side-packages.contract.test.ts": "./input-side-packages.contract.test.ts",
  "input-standing.test.ts": "../../core/src/input-standing.test.ts",
  "omitted.test.ts": "../../core/src/omitted.test.ts",
  "openai-agents/src/failures.test.ts": "../../openai-agents/src/failures.test.ts",
  "openai-agents/src/kept-out.test.ts": "../../openai-agents/src/kept-out.test.ts",
  "openai-agents/src/run-turn.test.ts": "../../openai-agents/src/run-turn.test.ts",
  "openai-failed-tool.test.ts": "./openai-failed-tool.test.ts",
  "openai-one-turn-fixtures.test.ts": "./openai-one-turn-fixtures.test.ts",
  "openai-refused-fixtures.test.ts": "./openai-refused-fixtures.test.ts",
  "openai-refused.test.ts": "./openai-refused.test.ts",
  "output-rules.contract.test.ts": "./output-rules.contract.test.ts",
  "package-rules.contract.test.ts": "./package-rules.contract.test.ts",
  "pi/src/index.test.ts": "../../pi/src/index.test.ts",
  "published-lists.contract.test.ts": "./published-lists.contract.test.ts",
  "question-ends-and-main-agent.contract.test.ts": "./question-ends-and-main-agent.contract.test.ts",
  "reader-streams.contract.test.ts": "./reader-streams.contract.test.ts",
  "reader-vectors.contract.test.ts": "./reader-vectors.contract.test.ts",
  "refusal-and-failure-text.contract.test.ts": "./refusal-and-failure-text.contract.test.ts",
  "resync.test.ts": "../../core/src/resync.test.ts",
  "tool-views.test.ts": "../../core/src/tool-views.test.ts",
  "vercel-ai/src/failure-text.test.ts": "../../vercel-ai/src/failure-text.test.ts",
  "vercel-mcp-view-fixtures.gen.test.ts": "./vercel-mcp-view-fixtures.gen.test.ts",
  "withheld-parts.contract.test.ts": "./withheld-parts.contract.test.ts",
  "writer-mark-and-removal.contract.test.ts": "./writer-mark-and-removal.contract.test.ts",
};

function specSection10ItemNumbers(): number[] {
  const spec = readFileSync(new URL("../../../SPEC.md", import.meta.url), "utf8");
  const start = spec.indexOf("\n## 10. Conformance");
  if (start < 0) throw new Error("SPEC.md: no '## 10. Conformance' heading");
  const rest = spec.slice(start + 1);
  const end = rest.indexOf("\n## ", 1);
  const section = end < 0 ? rest : rest.slice(0, end);
  return Array.from(section.matchAll(/^(\d+)\. \*\*/gm), (m) => Number(m[1]));
}

describe("§10 conformance accounting", () => {
  it("item 122: each package has one of the two legs on the arguments a call ran with", () => {
    // The rows are named here by hand: a row's `leg` is a free label, so nothing else says which two belong together.
    // First the row for the leg that binds a package whose framework's result states the arguments, then the row for the leg that binds the others.
    const pairs: Record<string, [string, string]> = { vercel: ["vercel-input", "vercel-no-ran-input"], adk: ["adk-input", "adk-no-ran-input"], claude: ["claude", "claude-no-ran-input"], openai: ["openai", "openai-no-ran-input"], pi: ["pi", "pi-no-ran-input"] };
    for (const [name, legs] of Object.entries(pairs)) {
      const found = legs.map((leg) => SPEC_10_MANIFEST.filter((row) => row.n === 122 && row.leg === leg));
      expect(found.map((rows) => rows.length), `${name}: one row for each of the two legs`).toEqual([1, 1]);
      expect(found.map((rows) => rows[0]?.disposition).sort(), `${name}: one leg runs and the other is N/A`).toEqual(["N/A", "RUNNABLE"]);
    }
  });
  it("SPEC.md §10 numbers its items 1..N with no gap or repeat (N derived, never pinned)", () => {
    const declared = specSection10ItemNumbers();
    expect(declared.length).toBeGreaterThan(0);
    expect(declared).toEqual(Array.from({ length: declared.length }, (_, i) => i + 1));
  });

  it("covers every SPEC.md §10 item 1..N at least once, each row disposed RUNNABLE | COVERED-BY | N/A | NO TEST YET", () => {
    const declared = specSection10ItemNumbers();
    const nums = new Set(SPEC_10_MANIFEST.map((i) => i.n));
    expect(Array.from(nums).sort((a, b) => a - b)).toEqual(declared);
    for (const item of SPEC_10_MANIFEST) {
      expect(["RUNNABLE", "COVERED-BY", "N/A", "NO TEST YET"]).toContain(item.disposition);
      expect(item.citation.length).toBeGreaterThan(0);
    }
  });

  it("every row states its evidence (corpus | fixture-only | none); an N/A row's evidence is none and its citation names §8, the §10 preamble or a binding sentence; a NO TEST YET row's evidence is none, and another row of its item is run", () => {
    for (const item of SPEC_10_MANIFEST) {
      const tag = `§10.${item.n}${item.leg ? `(${item.leg})` : ""}`;
      expect(["corpus", "fixture-only", "none"], tag).toContain(item.evidence);
      if (item.disposition === "N/A") {
        expect(item.evidence, tag).toBe("none");
        expect(item.citation, tag).toMatch(/§8|§10 preamble|binding sentence|binds/);
      } else if (item.disposition === "NO TEST YET") {
        expect(item.evidence, tag).toBe("none");
        expect(item.citation, tag).toMatch(/^no test yet: /);
        expect(SPEC_10_MANIFEST.some((row) => row.n === item.n && (row.disposition === "RUNNABLE" || row.disposition === "COVERED-BY")), tag).toBe(true);
      } else {
        expect(item.evidence, tag).not.toBe("none");
      }
    }
  });

  it("every cited test title exists in the cited file (it | describe | test, .skip/.only/.each included); a COVERED-BY row names its file", () => {
    const cache = new Map<string, string[]>();
    const titlesIn = (rel: string): string[] => {
      let t = cache.get(rel);
      if (!t) {
        const src = readFileSync(new URL(rel, import.meta.url), "utf8");
        const re = /\b(?:it|describe|test)(?:\.skip|\.only|\.each\([^)]*\))?\(\s*(["'`])/g;
        t = [];
        for (let m = re.exec(src); m; m = re.exec(src)) {
          let end = src.indexOf(m[1]!, re.lastIndex);
          while (end > 0 && src[end - 1] === "\\") end = src.indexOf(m[1]!, end + 1); // an escaped quote inside the title
          if (end > re.lastIndex) t.push(src.slice(re.lastIndex, end).replace(/\\(["'`])/g, "$1"));
        }
        cache.set(rel, t);
      }
      return t;
    };
    // a "…" inside a cited fragment is an elision: the pieces must occur in order inside one title
    const matches = (titles: string[], frag: string): boolean => {
      if (!frag.includes("…")) return titles.includes(frag);
      const parts = frag.split("…").map((x) => x.trim()).filter(Boolean);
      return titles.some((t) => {
        let pos = 0;
        for (const p of parts) {
          const i = t.indexOf(p, pos);
          if (i < 0) return false;
          pos = i + p.length;
        }
        return true;
      });
    };
    for (const item of SPEC_10_MANIFEST) {
      const tag = `§10.${item.n}${item.leg ? `(${item.leg})` : ""}`;
      const files = Object.keys(CITED_TEST_FILES).filter((f) => item.citation.includes(f));
      if (item.disposition === "COVERED-BY") expect(files.length, `${tag}: a COVERED-BY row names the covering test file`).toBeGreaterThan(0);
      if (files.length === 0) continue;
      const titles = files.flatMap((f) => titlesIn(CITED_TEST_FILES[f]!));
      for (const [, frag] of item.citation.matchAll(/"([^"]+)"/g)) {
        expect(matches(titles, frag!), `${tag}: "${frag}" is an it()/describe() title in ${files.join(" | ")}`).toBe(true);
      }
    }
  });
});

// Shared reduce-level event helpers (mirrors core/src/reduce.test.ts's own
// TURN_START/MSG_START convention).
const TURN_START = { type: "turn.start" as const, seq: 0, threadId: "th1", turnId: "t1" };
const MSG_START = {
  type: "message.start" as const,
  seq: 1,
  id: "m1",
  role: "assistant" as const,
  turnId: "t1",
  threadId: "th1",
};

// ─────────────────────────────────────────────────────────────────────────────
// §10.1 — reduce() invariant (COVERED-BY)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.1 — reduce() invariant: stream → reduce == AgReduceResult (full §5 fold table incl. block insertion order)", () => {
  it("COVERED-BY reduce.test.ts \"reduce — R10 capstone: byte-identity + live-SSE↔history invariant\" (byte-identity against a hand-spelled EXPECTED_RESULT + interleaved-block-kind ordering over the FULL folding table); thin confirming re-assertion below", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      { type: "text.start", seq: 2, id: "b1", turnId: "t1" },
      { type: "text.delta", seq: 3, id: "b1", delta: "hi" },
      { type: "text.end", seq: 4, id: "b1" },
      { type: "reasoning.start", seq: 5, id: "b2", turnId: "t1" },
      { type: "reasoning.delta", seq: 6, id: "b2", delta: "thinking" },
      { type: "reasoning.end", seq: 7, id: "b2" },
      { type: "tool.start", seq: 8, toolCallId: "tc1", name: "calc", turnId: "t1", threadId: "th1" },
      { type: "tool.args.assembled", seq: 9, toolCallId: "tc1", input: { x: 1 } },
      { type: "turn.done", seq: 10, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
    ]).result;
    const content = r.messages[0]?.content ?? [];
    expect(content.map((b) => b.type)).toEqual(["text", "reasoning", "tool-call"]); // insertion order preserved
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  it("§5 message.start row (draft.4 editorial correction): threadId and every present extensions/candidateIndex/agentId/agentName/agentRole/noticeSource/model fold verbatim onto the AgMessage", () => {
    const r = reduce([
      TURN_START,
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1", candidateIndex: 0, extensions: ["urn:x-ext:a"], agentId: "ag1", agentName: "Planner", agentRole: "planner", model: "model-x" },
      { type: "message.end", seq: 2, id: "m1" },
      { type: "message.start", seq: 3, id: "m2", role: "notice", turnId: "t1", threadId: "th1", noticeSource: "host" },
      { type: "message.end", seq: 4, id: "m2" },
      { type: "turn.done", seq: 5, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.result.messages[0]).toMatchObject({ id: "m1", threadId: "th1", candidateIndex: 0, extensions: ["urn:x-ext:a"], agentId: "ag1", agentName: "Planner", agentRole: "planner", model: "model-x" });
    expect(r.result.messages[1]).toMatchObject({ id: "m2", role: "notice", threadId: "th1", noticeSource: "host" });
  });
});

// §10.1 leg rows (rc.1 corrections to §5 rows, each stated as the reducer folds):
// the turn.done row's `safety` REPLACES the turn's safety[] as a whole value; the
// prompt.blocked row merges safety[] into the turn's and records promptBlocked
// whole on every record; the tool.args.assembled row merges providerMetadata
// (REPLACE-by-key) onto the tool-call block.
describe("§10.1 — §5 rows (rc.1 corrections): turn.done safety replaces, prompt.blocked merges safety and records promptBlocked whole, tool.args.assembled merges providerMetadata", () => {
  const A = { category: "HARM_CATEGORY_A", blocked: true };
  const B = { category: "HARM_CATEGORY_B", probability: "LOW" };

  it("turn.done row: prompt.blocked{safety:[A]} then turn.done{safety:[B]} on one turn lands turn.safety deep-equal [B] and promptBlocked.safety deep-equal [A]", () => {
    const r = reduce([
      TURN_START,
      { type: "prompt.blocked", seq: 1, turnId: "t1", reason: "safety", safety: [A] },
      { type: "turn.done", seq: 2, turnId: "t1", outcome: { type: "success" }, finishReason: "safety_blocked", safety: [B] },
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.result.turns[0]?.safety).toEqual([B]);
    expect(r.result.turns[0]?.promptBlocked).toEqual({ reason: "safety", safety: [A] });
  });

  it("prompt.blocked row: prompt.blocked{safety:[A]} then prompt.blocked{safety:[B]} on one turn lands promptBlocked equal to the second record and turn.safety deep-equal [A, B]; a third record without safety records promptBlocked with no safety and leaves turn.safety [A, B]", () => {
    const two = reduce([
      TURN_START,
      { type: "prompt.blocked", seq: 1, turnId: "t1", reason: "safety", safety: [A] },
      { type: "prompt.blocked", seq: 2, turnId: "t1", reason: "other", reasonRaw: "JAILBREAK", safety: [B] },
      { type: "turn.done", seq: 3, turnId: "t1", outcome: { type: "success" }, finishReason: "safety_blocked" },
    ]);
    expect(two.needsResync).toBe(false);
    expect(two.result.turns[0]?.promptBlocked).toEqual({ reason: "other", reasonRaw: "JAILBREAK", safety: [B] });
    expect(two.result.turns[0]?.safety).toEqual([A, B]);
    const three = reduce([
      TURN_START,
      { type: "prompt.blocked", seq: 1, turnId: "t1", reason: "safety", safety: [A] },
      { type: "prompt.blocked", seq: 2, turnId: "t1", reason: "other", reasonRaw: "JAILBREAK", safety: [B] },
      { type: "prompt.blocked", seq: 3, turnId: "t1", reason: "prohibited" },
      { type: "turn.done", seq: 4, turnId: "t1", outcome: { type: "success" }, finishReason: "safety_blocked" },
    ]);
    expect(three.needsResync).toBe(false);
    expect(three.result.turns[0]?.promptBlocked).toEqual({ reason: "prohibited" });
    expect(three.result.turns[0]?.safety).toEqual([A, B]);
  });

  it("tool.args.assembled row: tool.start{providerMetadata:{a:1}} then tool.args.assembled{providerMetadata:{b:2}} lands the tool-call block's providerMetadata deep-equal {a:1, b:2}, and a repeated key takes the later value", () => {
    const vector = (startMeta: Record<string, number>, assembledMeta: Record<string, number>) =>
      reduce([
        TURN_START,
        MSG_START,
        { type: "tool.start", seq: 2, toolCallId: "c1", name: "calc", turnId: "t1", threadId: "th1", providerMetadata: startMeta },
        { type: "tool.args.assembled", seq: 3, toolCallId: "c1", input: {}, providerMetadata: assembledMeta },
        { type: "turn.done", seq: 4, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
      ] as AgEvent[]);
    const toolCall = (r: ReturnType<typeof reduce>) => r.result.messages[0]?.content.find((b) => b.type === "tool-call") as unknown as { providerMetadata?: unknown } | undefined;
    const merged = vector({ a: 1 }, { b: 2 });
    expect(merged.needsResync).toBe(false);
    expect(toolCall(merged)?.providerMetadata).toEqual({ a: 1, b: 2 });
    expect(toolCall(vector({ a: 1, k: 1 }, { k: 2 }))?.providerMetadata).toEqual({ a: 1, k: 2 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.1 — §5 subagent.start row + INV-OWNER (rc.1 fold rules): a nested turn's
// thread is its parent's known thread, else the fold's root thread; a nested
// record whose thread is not known is held and result() omits it; a terminal
// folded while held is kept; a turns-carrying messages.snapshot discards a held
// nested record, keeping only its held display.required landings. §8.0 item
// 16: a reducer tolerates an unopened parentTurnId and fabricates no record
// for it. Batch and incremental folds are compared as JSON text.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.1 — §5 subagent.start row and INV-OWNER (rc.1 fold rules): a nested turn's thread, the held nested record and the snapshot's discard", () => {
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const both = (evs: AgEvent[]) => {
    const live = new Reducer();
    for (const e of evs) live.push(e);
    const batch = reduce(evs);
    expect(live.needsResync).toBe(batch.needsResync);
    expect(JSON.stringify(live.result())).toBe(JSON.stringify(batch.result));
    return batch;
  };
  const rec = (r: ReturnType<typeof reduce>, id: string) => r.result.turns.find((t) => t.turnId === id);

  it("(a) a lone subagent.start whose parent never opened, after a root turn.start, takes the fold's root thread, records its parentTurnId, and fabricates no record for the parent (§8.0 item 16)", () => {
    const r = both(P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "subagent.start", seq: 1, turnId: "S", parentTurnId: "turn_toolcall_9" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(rec(r, "S")).toMatchObject({ turnId: "S", parentTurnId: "turn_toolcall_9", threadId: "th1" });
    expect(rec(r, "turn_toolcall_9")).toBeUndefined();
    expect(r.result.turns.map((t) => t.threadId)).not.toContain("turn_toolcall_9");
  });
  it("(b) a subagent.start before any thread is known is held — result() omits it, no resync — and appears on the root thread once a turn.start carries one", () => {
    const held = both(P([{ type: "subagent.start", seq: 0, turnId: "S", parentTurnId: "P" }]));
    expect(held.needsResync).toBe(false);
    expect(held.result.turns).toEqual([]);
    const released = both(P([
      { type: "subagent.start", seq: 0, turnId: "S", parentTurnId: "P" },
      { type: "turn.start", seq: 1, threadId: "th1", turnId: "t1" },
    ]));
    expect(released.needsResync).toBe(false);
    expect(rec(released, "S")).toMatchObject({ threadId: "th1", parentTurnId: "P" });
  });
  it("(c) a terminal folded while the nested record is held is kept: the released record carries its outcome", () => {
    const r = both(P([
      { type: "subagent.start", seq: 0, turnId: "S", parentTurnId: "P" },
      { type: "turn.done", seq: 1, turnId: "S", outcome: { type: "success" }, finishReason: "stop" },
      { type: "subagent.done", seq: 2, turnId: "S", parentTurnId: "P" },
      { type: "turn.start", seq: 3, threadId: "th1", turnId: "t1" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(rec(r, "S")).toMatchObject({ threadId: "th1", outcome: { type: "success" } });
  });
  it("(d) a parent known only through a message.start carrying a threadId gives its nested turn that thread, not the root thread", () => {
    const r = both(P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "mp", role: "assistant", turnId: "P", threadId: "thP" },
      { type: "subagent.start", seq: 2, turnId: "S", parentTurnId: "P" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(rec(r, "S")?.threadId).toBe("thP");
  });
  it("(e) a messages.snapshot carrying turns discards a held nested record, keeping only its held display.required landings: they join the carried record once (matched by provider and html), stay held for a turn the snapshot omits, and land when that turn is opened again", () => {
    const DR = { provider: "p", html: "<b>x</b>" };
    const prefix = P([
      { type: "subagent.start", seq: 0, turnId: "S", parentTurnId: "P" },
      { type: "display.required", seq: 1, turnId: "S", ...DR },
      { type: "turn.done", seq: 2, turnId: "S", outcome: { type: "success" }, finishReason: "stop" },
    ]);
    const carried = both([...prefix, ...P([{ type: "messages.snapshot", seq: 3, messages: [], turns: [{ turnId: "S", threadId: "th1", parentTurnId: "P" }] }])]);
    expect(carried.needsResync).toBe(false);
    expect(rec(carried, "S")).toMatchObject({ turnId: "S", threadId: "th1", parentTurnId: "P" });
    expect(rec(carried, "S")?.outcome).toBeUndefined(); // the held terminal went with the discarded record
    expect(rec(carried, "S")?.displayRequired).toHaveLength(1);
    expect(rec(carried, "S")?.displayRequired?.[0]).toMatchObject(DR);
    const matched = both([...prefix, ...P([{ type: "messages.snapshot", seq: 3, messages: [], turns: [{ turnId: "S", threadId: "th1", displayRequired: [DR] }] }])]);
    expect(rec(matched, "S")?.displayRequired).toHaveLength(1);
    const omitted = both([...prefix, ...P([{ type: "messages.snapshot", seq: 3, messages: [], turns: [{ turnId: "t1", threadId: "th1" }] }])]);
    expect(omitted.needsResync).toBe(false);
    expect(rec(omitted, "S")).toBeUndefined();
    const reopened = both([...prefix, ...P([
      { type: "messages.snapshot", seq: 3, messages: [], turns: [{ turnId: "t1", threadId: "th1" }] },
      { type: "subagent.start", seq: 4, turnId: "S", parentTurnId: "t1" },
    ])]);
    expect(reopened.needsResync).toBe(false);
    expect(rec(reopened, "S")).toMatchObject({ threadId: "th1" });
    expect(rec(reopened, "S")?.displayRequired).toHaveLength(1);
    expect(rec(reopened, "S")?.displayRequired?.[0]).toMatchObject(DR);
  });
  it("(f) on every corpus golden carrying a subagent.start, the fold needs no resync, every nested record's threadId is a thread some event carried, never its parentTurnId, and equals its parent's when the parent has a record", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    let nested = 0;
    for (const dir of readdirSync(corpus).sort()) {
      for (const f of readdirSync(new URL(`${dir}/`, corpus)).filter((x) => x.endsWith(".agjson.json")).sort()) {
        const evs = JSON.parse(readFileSync(new URL(`${dir}/${f}`, corpus), "utf8")) as Array<Record<string, unknown>>;
        if (!evs.some((e) => e["type"] === "subagent.start")) continue;
        const threads = new Set(evs.map((e) => e["threadId"]).filter((x): x is string => typeof x === "string"));
        const r = new Reducer();
        for (const e of evs) r.push(AgEvent.parse(e));
        expect(r.needsResync, `${dir}/${f}`).toBe(false);
        const turns = r.result().turns;
        for (const t of turns) {
          if (t.parentTurnId === undefined) continue;
          nested++;
          expect(threads.has(t.threadId), `${dir}/${f}: ${t.turnId} on ${t.threadId}`).toBe(true);
          expect(t.threadId, `${dir}/${f}: ${t.turnId}`).not.toBe(t.parentTurnId);
          const parent = turns.find((p) => p.turnId === t.parentTurnId);
          if (parent) expect(t.threadId, `${dir}/${f}: ${t.turnId}`).toBe(parent.threadId);
        }
      }
    }
    expect(nested).toBeGreaterThanOrEqual(4);
  });
  // INV-OWNER (SPEC :783): "A reducer MUST NOT emit a turn record, or create a
  // message for a turn, whose threadId is not that turn's known thread." The
  // message.start row (:810) closes the resync list at a closed turn and a held
  // id, and the turn's thread is sticky ("sets that record's thread when the
  // record has none"; only a later turn.start replaces it, INV-TURN), so a
  // message.start whose threadId differs from its turn's known thread folds the
  // message on the KNOWN thread: no park, no resync, the record unchanged.
  it("(g) a message.start for a nested turn carrying a thread other than the turn's known (derived) thread folds the message on the turn's thread, no resync", () => {
    const r = both(P([
      { type: "turn.start", seq: 0, threadId: "th_top", turnId: "t1" },
      { type: "subagent.start", seq: 1, turnId: "S", parentTurnId: "t1" },
      { type: "message.start", seq: 2, id: "m", role: "assistant", turnId: "S", threadId: "th_sub" },
      { type: "text.start", seq: 3, id: "b1", turnId: "S" },
      { type: "text.delta", seq: 4, id: "b1", delta: "hi" },
      { type: "text.end", seq: 5, id: "b1" },
      { type: "message.end", seq: 6, id: "m", turnId: "S" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(rec(r, "S")).toMatchObject({ turnId: "S", parentTurnId: "t1", threadId: "th_top" });
    const m = r.result.messages.find((x) => x.id === "m");
    expect(m).toMatchObject({ id: "m", turnId: "S", threadId: "th_top" });
    expect(m?.content.map((b) => b.type)).toEqual(["text"]);
    expect(JSON.stringify(r.result)).not.toContain("th_sub");
  });
  it("(h) a message.start for a top-level turn carrying a thread other than the turn.start's folds the message on the turn's thread, no resync", () => {
    const r = both(P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "t1", threadId: "th2" },
      { type: "message.end", seq: 2, id: "m", turnId: "t1" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(rec(r, "t1")).toMatchObject({ turnId: "t1", threadId: "th1" });
    expect(r.result.messages.find((x) => x.id === "m")).toMatchObject({ id: "m", turnId: "t1", threadId: "th1" });
    expect(JSON.stringify(r.result)).not.toContain("th2");
  });
  it("(j) the fold's root thread is not the turn's: a message.start off its turn's thread folds on the turn's known thread, not the root", () => {
    const r = both(P([
      { type: "turn.start", seq: 0, threadId: "R", turnId: "t0" },
      { type: "turn.start", seq: 1, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 2, id: "m", role: "assistant", turnId: "t1", threadId: "th2" },
      { type: "message.end", seq: 3, id: "m", turnId: "t1" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(rec(r, "t0")).toMatchObject({ turnId: "t0", threadId: "R" });
    expect(rec(r, "t1")).toMatchObject({ turnId: "t1", threadId: "th1" });
    expect(r.result.messages.find((x) => x.id === "m")).toMatchObject({ id: "m", turnId: "t1", threadId: "th1" });
    expect(JSON.stringify(r.result)).not.toContain("th2");
  });
  it("(i) controls: the first message.start for an unopened turn gives the turn its thread, and a held nested record with no thread takes its first message.start's thread", () => {
    const first = both(P([
      { type: "message.start", seq: 0, id: "m", role: "assistant", turnId: "t2", threadId: "thX" },
      { type: "message.end", seq: 1, id: "m", turnId: "t2" },
      { type: "turn.done", seq: 2, turnId: "t2", outcome: { type: "success" }, finishReason: "stop" },
    ]));
    expect(first.needsResync).toBe(false);
    expect(first.result.messages.find((x) => x.id === "m")).toMatchObject({ threadId: "thX" });
    expect(rec(first, "t2")).toMatchObject({ turnId: "t2", threadId: "thX" });
    const held = both(P([
      { type: "subagent.start", seq: 0, turnId: "S", parentTurnId: "P" },
      { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "S", threadId: "th_sub" },
      { type: "message.end", seq: 2, id: "m", turnId: "S" },
    ]));
    expect(held.needsResync).toBe(false);
    expect(held.result.messages.find((x) => x.id === "m")).toMatchObject({ threadId: "th_sub" });
    expect(rec(held, "S")).toMatchObject({ turnId: "S", parentTurnId: "P", threadId: "th_sub" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.1 — §5 artifact rows (rc.1 fold rules): name and description on the
// record; a second artifact.start replaces whole; append:true concatenates
// only a text delta onto a last text part; a delta for an unheld artifact
// folds to nothing and occupies its seq slot; a delta after artifact.end lands.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.1 — §5 artifact rows (rc.1 fold rules): name and description on the record, a second artifact.start replaces whole, text-only concatenation, a delta for an unheld artifact folds to nothing", () => {
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const both = (evs: AgEvent[]) => {
    const live = new Reducer();
    for (const e of evs) live.push(e);
    const batch = reduce(evs);
    expect(live.needsResync).toBe(batch.needsResync);
    expect(JSON.stringify(live.result())).toBe(JSON.stringify(batch.result));
    return batch;
  };
  const A = (seq: number, extra: Record<string, unknown> = {}) => ({ type: "artifact.start", seq, artifactId: "a1", turnId: "t1", threadId: "th1", ...extra });
  const D = (seq: number, part: Record<string, unknown>, append: boolean) => ({ type: "artifact.delta", seq, artifactId: "a1", part, append });
  const text = (t: string) => ({ type: "text", text: t });
  const code = (c: string) => ({ type: "code", language: "ts", code: c });

  it("(v1) artifact.start lands name and description on the record; a second artifact.start for the held artifactId replaces it whole, parts included", () => {
    const r = both(P([TURN_START, A(1, { name: "n", description: "d" }), D(2, text("a"), false)]));
    expect(r.needsResync).toBe(false);
    expect(r.result.artifacts).toHaveLength(1);
    expect(r.result.artifacts[0]).toMatchObject({ artifactId: "a1", turnId: "t1", threadId: "th1", name: "n", description: "d", parts: [text("a")] });
    const replaced = both(P([TURN_START, A(1, { name: "n", description: "d" }), D(2, text("a"), false), A(3, { name: "n2" })]));
    expect(replaced.needsResync).toBe(false);
    expect(replaced.result.artifacts).toHaveLength(1);
    expect(replaced.result.artifacts[0]).toMatchObject({ artifactId: "a1", name: "n2", parts: [] });
    expect(replaced.result.artifacts[0]?.description).toBeUndefined();
  });
  it("(w1) append:true concatenates only a text delta onto a last part that is text; a code part after a code part, code after text, and text after code each start a new part", () => {
    const r = both(P([TURN_START, A(1), D(2, text("a"), false), D(3, text("b"), true), D(4, code("x"), true), D(5, code("y"), true), D(6, text("c"), true), D(7, text("d"), true)]));
    expect(r.needsResync).toBe(false);
    expect(r.result.artifacts[0]?.parts).toEqual([text("ab"), code("x"), code("y"), text("cd")]);
  });
  it("(w2) a delta for an artifactId the fold does not hold folds to nothing and occupies its seq slot; after artifact.end a later delta still lands (§10 item 16)", () => {
    const r = both(P([TURN_START, { type: "artifact.delta", seq: 1, artifactId: "a9", part: text("z"), append: false }, A(2), D(3, text("a"), false), { type: "artifact.end", seq: 4, artifactId: "a1", lastChunk: true }, D(5, text("b"), true)]));
    expect(r.needsResync).toBe(false);
    expect(r.result.artifacts.map((a) => a.artifactId)).toEqual(["a1"]);
    expect(r.result.artifacts[0]?.parts).toEqual([text("ab")]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.2 — Reconnect (COVERED-BY)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.2 — Reconnect: stream-with-gap + messages.snapshot → reduce == AgReduceResult", () => {
  it("COVERED-BY reduce.test.ts \"reduce — R9 new-ops + resync + snapshot + live-only\" ((e1)-(e6) forward-gap/park/snapshot-recovery; (d1)-(d4) messages.snapshot conditional-replace); thin confirming re-assertion: forward gap parks, snapshot resyncs, backward jump (new-invoke 0-restart) folds normally", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "text.start", seq: 5, id: "b1", turnId: "t1" }); // forward gap (skipped seq 1-4)
    expect(acc.needsResync).toBe(true);
    acc.push({
      type: "messages.snapshot",
      seq: 6,
      messages: [{ id: "recovered", role: "assistant", content: [], turnId: "t1", threadId: "th1" }],
    });
    expect(acc.needsResync).toBe(false); // snapshot-resync clears the park

    // A backward seq jump — a new invoke's 0-restart — folds normally, no park.
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t2" });
    expect(acc.needsResync).toBe(false);
    expect(acc.result().turns.find((t) => t.turnId === "t2")).toBeDefined();
  });

  it("(draft.4 amended item 2) a repeated or backward seq above 0 parks (seq 3 after lastSeq 7); only seq 0 lowers lastSeq", () => {
    const evs = [
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "text.start", seq: 2, id: "b1", turnId: "t1" },
      ...[3, 4, 5, 6, 7].map((seq) => ({ type: "text.delta", seq, id: "b1", delta: String(seq) })),
    ].map((e) => AgEvent.parse(e));
    const prefix = reduce(evs);
    expect(prefix.needsResync).toBe(false);
    const back = reduce([...evs, AgEvent.parse({ type: "text.delta", seq: 3, id: "b1", delta: "again" })]);
    expect(back.needsResync).toBe(true);
    expect(back.result).toEqual(prefix.result);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.3 — Tool-result routing matrix (RUNNABLE)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.3 — tool-result routing matrix: content→model, structuredContent→model(structured), uiData→surface(model-hidden), sideData→app-only (SPEC §2.1)", () => {
  it("all four channels survive the fold independently, verbatim, with no cross-channel bleed", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      { type: "tool.start", seq: 2, toolCallId: "tc1", name: "search", turnId: "t1", threadId: "th1" },
      {
        type: "tool.done",
        seq: 3,
        toolCallId: "tc1",
        turnId: "t1",
        threadId: "th1",
        content: [{ type: "text", text: "3 results" }], // → model (content)
        structuredContent: { rows: [1, 2, 3] }, // → model, structured (structuredContent)
        uiData: { view: "table", rows: [1, 2, 3] }, // → surface/view, model-HIDDEN (uiData)
        sideData: { cacheKey: "internal-only" }, // → app-only (sideData)
        outcome: "ok",
      },
    ]).result;
    const block = r.messages[0]?.content[1];
    expect(block?.type).toBe("tool-result");
    if (block?.type === "tool-result") {
      expect(block.content).toEqual([{ type: "text", text: "3 results" }]);
      expect(block.structuredContent).toEqual({ rows: [1, 2, 3] });
      expect(block.uiData).toEqual({ view: "table", rows: [1, 2, 3] });
      expect(block.sideData).toEqual({ cacheKey: "internal-only" });
    }
    // Routing semantics (SPEC §2.1): reduce() has no "audience" flag — the
    // audience is ENCODED by which field a consumer reads. This fixture
    // proves the four channels are independently addressable and never
    // conflated (e.g. sideData never leaks into content/structuredContent).
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.4 — Gemini signature loop + OpenAI stateless reasoning loop (mixed)
// ─────────────────────────────────────────────────────────────────────────────

function adkEvent(parts: AdkPart[], extra: Partial<AdkEvent> = {}): AdkEvent {
  return { content: { role: "model", parts }, invocationId: "inv_s10_4", ...extra };
}

describe("§10.4 — Gemini signature loop + OpenAI stateless reasoning loop", () => {
  it("(a) a tool-call's thoughtSignature survives the ingest leg — functionCall part's thoughtSignature lands on the tool-call block's signature field (facet-driven via createAdkNormalizer)", () => {
    const n = createAdkNormalizer();
    const native = adkEvent([{ functionCall: { name: "echo", args: { x: 1 }, id: "adk-s10-4a" }, thoughtSignature: "SIG_TOOL_CALL" }], {
      partial: true,
    });
    const out = n.push(toJsonValue(native)).concat(n.flush());

    const r = new Reducer();
    for (const ev of out) r.push(ev);
    const block = r.result().messages[0]?.content.find((b) => b.type === "tool-call");
    expect(block?.type === "tool-call" && block.signature).toBe("SIG_TOOL_CALL");
  });

  it.skip(
    "(a-reinput) tool-call signature re-input leg — N/A: no facet in this repo ships an AgJSON→native emit/re-input surface (§10 preamble: \"ingest-only normalizers record them N/A\"; §8 item 7 scoping)",
    () => {},
  );

  it("(b) a thinking-only turn's thoughtSignature lands on the reasoning block's opaque carrier — message/reasoning-targeted, NOT tool-call-targeted (ingest leg; facet-driven via createAdkNormalizer)", () => {
    const n = createAdkNormalizer();
    const native = adkEvent([{ text: "pondering…", thought: true, thoughtSignature: "SIG_THINK_ONLY" }], {
      partial: true,
    });
    const out = n.push(toJsonValue(native)).concat(n.flush());
    const opaque = out.find((e) => e.type === "reasoning.opaque");
    expect(opaque).toMatchObject({ kind: "signature", value: "SIG_THINK_ONLY", provider: "google" });
    expect(out.find((e) => e.type === "tool.args.assembled")).toBeUndefined(); // NOT a tool-call target

    const r = new Reducer();
    for (const ev of out) r.push(ev);
    const block = r.result().messages[0]?.content.find((b) => b.type === "reasoning");
    expect(block?.type === "reasoning" && block.opaque?.value).toBe("SIG_THINK_ONLY");
    // Re-input (echoing this signature back to Gemini on turn N+1 to avoid a
    // 400) is OUT OF SCOPE for this ingest-only SDK — see legs (a)/(c) above.
  });

  it.skip(
    "(c) a Google-Search-grounded turn's signature survives emit→reduce→re-input — N/A: google-adk has no built-in-tool-step (google_search_call/result) signature carrier, and no facet in this repo ships a re-input surface (§10 preamble)",
    () => {},
  );

  it.skip(
    "(d) OpenAI stateless reasoning loop — N/A: the item's claim is emit→reduce→re-input survival; no facet in this repo ships an AgJSON→native emit/re-input surface (§10 preamble). The ingest-capture sub-claim (rs_ id + summary text + encrypted_content handling; exhaustive: no-summary, no-encrypted-content, late-arrival edge cases) is already COVERED by openai-agents/src/index.test.ts \"createOpenaiNormalizer — reasoning_item_created (Task 3, audit M48)\" + \"createOpenaiNormalizer — reasoning sourced from the response.completed output\" (its fold case is the §10.4 stateless-replay order)",
    () => {},
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.5 — Source round-trips (RUNNABLE)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.5 — source round-trips: MCP base64 and Anthropic url/file both survive (AgSource merge)", () => {
  it("an MCP base64 source and an Anthropic file source both fold byte-identical onto turn.sources[]", () => {
    const r = reduce([
      TURN_START,
      {
        type: "source",
        seq: 1,
        turnId: "t1",
        sourceId: "src-mcp",
        source: { type: "base64", mediaType: "image/png", data: "iVBORw0KGgo=" },
      },
      {
        type: "source",
        seq: 2,
        turnId: "t1",
        sourceId: "src-anthropic",
        source: { type: "file", fileId: "file_abc123", mediaType: "application/pdf" },
      },
    ]).result;
    const turn = r.turns[0];
    expect(turn?.sourceIds).toEqual(["src-mcp", "src-anthropic"]);
    expect(turn?.sources?.[0]).toMatchObject({
      sourceId: "src-mcp",
      source: { type: "base64", mediaType: "image/png", data: "iVBORw0KGgo=" },
    });
    expect(turn?.sources?.[1]).toMatchObject({
      sourceId: "src-anthropic",
      source: { type: "file", fileId: "file_abc123", mediaType: "application/pdf" },
    });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.6 — Mandatory display (COVERED-BY)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.6 — Mandatory display: a display.required event is not dropped (ToS)", () => {
  it("COVERED-BY reduce.test.ts:1065 \"(h) display.required appends to AgTurnRecord.displayRequired[]\"; thin confirming re-assertion", () => {
    const r = reduce([
      TURN_START,
      { type: "display.required", seq: 1, turnId: "t1", provider: "google", html: "<p>Required notice</p>" },
    ]).result;
    expect(r.turns[0]?.displayRequired).toEqual([{ provider: "google", html: "<p>Required notice</p>" }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.7 — safety_blocked category (COVERED-BY)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.7 — safety_blocked category: finishReason:\"safety_blocked\" SHOULD carry populated safety[].category when the source provides it; MAY be empty otherwise", () => {
  it("COVERED-BY openai-agents/src/index.test.ts \"content_filter incomplete → turn.done error outcome + safety (NOT turn.error)\" (facet-driven, createOpenaiNormalizer, proves the populated-category leg); thin schema-level confirming re-assertion that turn.done accepts BOTH shapes the spec sanctions", () => {
    // AgClosedEvent (not AgEvent) — discriminant narrowing on the plain
    // discriminatedUnion, avoiding the AgExtEvent.catchall(JsonValue) field
    // widening AgEvent carries (see agjson.ts's AgClosedEventType doc comment).
    const populated = AgClosedEvent.parse({
      type: "turn.done",
      seq: 1,
      turnId: "t1",
      outcome: { type: "error", message: "blocked" },
      finishReason: "safety_blocked",
      safety: [{ category: "content_filter", blocked: true }],
    });
    const bare = AgClosedEvent.parse({
      type: "turn.done",
      seq: 1,
      turnId: "t1",
      outcome: { type: "error", message: "blocked" },
      finishReason: "safety_blocked",
      safety: [],
    });
    expect(populated.type === "turn.done" && populated.safety?.[0]?.category).toBe("content_filter");
    expect(bare.type === "turn.done" && bare.safety).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.8 — Cumulative-usage verbatim fold (COVERED-BY)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.8 — cumulative-usage verbatim fold: a cumulative Anthropic usage stream folds with running totals preserved verbatim, cumulative:true intact (INV-DELTA)", () => {
  it("COVERED-BY reduce.test.ts:791-826 \"(a) turn.done sets finishReason/usage(verbatim)/safety/outcome\" + :91 \"(b2) message.end.usage lands verbatim\"; thin confirming re-assertion", () => {
    const r = reduce([
      TURN_START,
      {
        type: "turn.done",
        seq: 1,
        turnId: "t1",
        outcome: { type: "success" },
        finishReason: "stop",
        usage: { inputTokens: 500, outputTokens: 200, cumulative: true },
      },
    ]).result;
    // VERBATIM — nothing in the pipeline subtracts or de-cumulates.
    expect(r.turns[0]?.usage).toEqual({ inputTokens: 500, outputTokens: 200, cumulative: true });
  });

  it("(turn-terminal, draft.5) a Claude turn terminal's per-turn counters fold with cumulative false and its costUsd, costScope and byModel verbatim", () => {
    const usage = {
      inputTokens: 7047, cacheReadTokens: 6858, cacheWriteTokens: 187, outputTokens: 73,
      costUsd: 0.0166347, costScope: "query", cumulative: false,
      byModel: { "claude-sonnet-5": { inputTokens: 17783, cacheReadTokens: 13716, cacheWriteTokens: 4061, outputTokens: 275, costUsd: 0.0156577, cumulative: true } },
    };
    const wire = [TURN_START, { type: "turn.done", seq: 1, turnId: "t1", outcome: { type: "success" }, finishReason: "stop", usage }];
    const r = reduce(ingestAgEvents(wire as unknown as JsonValue[])).result;
    expect(r.turns[0]?.usage).toEqual(usage);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.9 — ADK aggregate suppression (RUNNABLE, facet-driven)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.9 — ADK aggregate suppression: a partial:false aggregate re-send reduces without double-render", () => {
  it("a partial:true tool call followed by its partial:false aggregate re-send yields exactly ONE tool-call block", () => {
    const n = createAdkNormalizer();
    const fc: AdkPart = { functionCall: { name: "echo", args: { text: "hi" }, id: "adk-s10-9" } };
    const out = n
      .push(toJsonValue(adkEvent([fc], { partial: true, finishReason: "STOP" })))
      .concat(n.push(toJsonValue(adkEvent([fc], { partial: false, finishReason: "STOP" })))) // aggregate re-send
      .concat(n.flush());
    expect(out.filter((e) => e.type === "tool.start")).toHaveLength(1);

    const r = new Reducer();
    for (const ev of out) r.push(ev);
    const toolCalls = r.result().messages[0]?.content.filter((b) => b.type === "tool-call") ?? [];
    expect(toolCalls).toHaveLength(1); // no double-render through the fold
    expect(r.needsResync).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.10 / §10.11 — LangChain/Pydantic index→id re-key; LangGraph positional pause (N/A)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.10 — index→id re-key (LangChain/Pydantic index-keyed delta stream)", () => {
  it.skip(
    "tool-call leg — N/A: §10 item 10 binding sentence; the reference SDK ships none for that leg (the content-block leg is COVERED-BY the claude-agent-sdk suite: the index-minted ids of a split-frame stream)",
    () => {},
  );
});

describe("§10.11 — LangGraph positional pause (two interrupt()s in one node)", () => {
  it.skip("N/A: §10 item 11 binding sentence — no positional-resume normalizer in the reference SDK (claude-agent-sdk, google-adk, openai-agents, vercel-ai)", () => {});
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.12 — Interleaved subagent + parent (RUNNABLE, reduce-level)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.12 — interleaved subagent + parent: an interleaved stream folds to the correct per-turn messages (each block routed by its event turnId)", () => {
  it("content interleaved between a parent turn and a nested subagent turn lands in the right per-turn message, never bleeding across turns", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "parent" },
      { type: "message.start", seq: 1, id: "m-parent", role: "assistant", turnId: "parent", threadId: "th1" },
      { type: "text.start", seq: 2, id: "b-parent-1", turnId: "parent" },
      { type: "text.delta", seq: 3, id: "b-parent-1", delta: "before subagent" },
      { type: "text.end", seq: 4, id: "b-parent-1" },
      { type: "subagent.start", seq: 5, turnId: "child", parentTurnId: "parent", agentName: "helper" },
      { type: "message.start", seq: 6, id: "m-child", role: "assistant", turnId: "child", threadId: "th1" },
      { type: "text.start", seq: 7, id: "b-child-1", turnId: "child" },
      { type: "text.delta", seq: 8, id: "b-child-1", delta: "subagent work" },
      { type: "text.end", seq: 9, id: "b-child-1" },
      { type: "subagent.done", seq: 10, turnId: "child", parentTurnId: "parent" },
      { type: "text.start", seq: 11, id: "b-parent-2", turnId: "parent" },
      { type: "text.delta", seq: 12, id: "b-parent-2", delta: "after subagent" },
      { type: "text.end", seq: 13, id: "b-parent-2" },
    ]).result;

    expect(r.turns).toHaveLength(2);
    const parentMsg = r.messages.find((m) => m.id === "m-parent");
    const childMsg = r.messages.find((m) => m.id === "m-child");
    expect(parentMsg?.content).toHaveLength(2);
    expect(childMsg?.content).toHaveLength(1);
    if (parentMsg?.content[0]?.type === "text") expect(parentMsg.content[0].text).toBe("before subagent");
    if (parentMsg?.content[1]?.type === "text") expect(parentMsg.content[1].text).toBe("after subagent");
    if (childMsg?.content[0]?.type === "text") expect(childMsg.content[0].text).toBe("subagent work");
    const childTurn = r.turns.find((t) => t.turnId === "child");
    expect(childTurn?.parentTurnId).toBe("parent");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.13 — Replay-blob round-trips (N/A)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.13 — replay-blob round-trips (Anthropic reasoning opaque, web-search encrypted_content, Pydantic CompactionPart, bare-key _meta / flat metadata)", () => {
  it.skip(
    "N/A: the item's claim is emit→reduce→re-input survival; no facet in this repo ships an AgJSON→native emit/re-input surface (§10 preamble: \"ingest-only normalizers record them N/A\"). The ingest-capture half of the opaque-value sub-claim (signature/redacted byte-identical through the fold) is already COVERED by reduce.test.ts:280 \"(b) reasoning.start + delta + opaque + end → reasoning block; opaque.value round-trips\"",
    () => {},
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.14 — A2UI RPC round-trips (COVERED-BY)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.14 — A2UI RPC round-trips (per-arm)", () => {
  it("COVERED-BY agjson.test.ts \"AgSurfaceInteraction (§3 / §6 / §11.8 un-merge)\" (exhaustive per-arm schema coverage); thin confirming re-assertion of the specific §10.14 claims", () => {
    // callFunction → AgA2uiFunctionResponse round-trips BOTH functionCallId AND call.
    const fr = AgA2uiFunctionResponse.parse({
      surface: "a2ui",
      surfaceId: "s1",
      a2uiMessage: "function-response",
      functionCallId: "fc1",
      call: "getWeather",
      value: { temp: 72 },
    });
    expect(fr.functionCallId).toBe("fc1");
    expect(fr.call).toBe("getWeather");

    // AgA2uiError: both-fields and neither-fields shapes are REJECTED (upstream XOR).
    expect(() =>
      AgA2uiError.parse({
        surface: "a2ui",
        surfaceId: "s1",
        functionCallId: "fc1",
        a2uiMessage: "error",
        code: "SOME_ERROR",
        message: "boom",
      }),
    ).toThrow();
    expect(() =>
      AgA2uiError.parse({ surface: "a2ui", a2uiMessage: "error", code: "SOME_ERROR", message: "boom" }),
    ).toThrow();

    // VALIDATION_FAILED.path (JSON-Pointer) reaches ui.result.error.path (surface-scoped arm).
    const err = AgA2uiError.parse({
      surface: "a2ui",
      surfaceId: "s1",
      a2uiMessage: "error",
      code: "VALIDATION_FAILED",
      message: "bad value",
      path: "/form/field-a",
    });
    expect(err.path).toBe("/form/field-a");

    // The reply to a callTool action has no event of this revision (§12, Kinds that left the schema): the item's
    // last clause is the action's own `callId`, asserted above.
    expect(AgEvent.safeParse({ type: "ui.widget.result", seq: 1, surfaceId: "s1", callId: "call1", result: "42" }).success).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.15 — Gemini parallel ordering (N/A)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.15 — Gemini parallel ordering: a 2-call parallel turn's grouped FC1,FC2,FR1,FR2 ordering survives emit→reduce→re-input", () => {
  it.skip(
    "N/A: the claim is specifically about the emit-side re-input ordering rule (§8 item 7 — group ALL tool-calls AHEAD of ALL tool-results when emitting to Gemini contents[]); no facet in this repo implements that re-input direction (§10 preamble)",
    () => {},
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.16 — A2A initial-Task (RUNNABLE, reduce-level)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.16 — A2A initial-Task: an initial Task carrying an artifact + a later artifact-update for the same artifactId yields exactly ONE artifact", () => {
  it("a seeded artifact followed by a LATER same-artifactId update (no second artifact.start) yields ONE artifact record with the seed preserved, not lost or duplicated", () => {
    const r = reduce([
      TURN_START,
      // ── initial Task snapshot: ONE artifact.start + seed parts ──
      { type: "artifact.start", seq: 1, artifactId: "art-a2a-1", turnId: "t1", threadId: "th1", name: "report" },
      {
        type: "artifact.delta",
        seq: 2,
        artifactId: "art-a2a-1",
        part: { type: "text", text: "initial section" },
        append: false,
      },
      { type: "artifact.end", seq: 3, artifactId: "art-a2a-1", lastChunk: true },
      // ── a LATER TaskArtifactUpdateEvent for the SAME artifactId — lands as an
      //    ADDITIONAL delta, never a second artifact.start (which would wipe
      //    parts[] — structurally identical to the ADK-aggregate hazard, §8
      //    item 11) ──
      {
        type: "artifact.delta",
        seq: 4,
        artifactId: "art-a2a-1",
        part: { type: "text", text: "updated section" },
        append: false,
      },
    ]).result;
    expect(r.artifacts).toHaveLength(1); // exactly ONE artifact, never a duplicate record
    const art = r.artifacts[0];
    expect(art?.artifactId).toBe("art-a2a-1");
    expect(art?.parts).toHaveLength(2); // the initial seed is NOT lost by the later update
    if (art?.parts[0]?.type === "text") expect(art.parts[0].text).toBe("initial section");
    if (art?.parts[1]?.type === "text") expect(art.parts[1].text).toBe("updated section");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.17 — Signature reassembly (mixed)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.17 — signature reassembly", () => {
  it("(a) a signature in two native fragments leaves the Anthropic normalizer as one reasoning.opaque whose value is the fragments joined in order, and no other event carries signature bytes; the fold sets the value that event carries", () => {
    const frame = (type: string, more: Record<string, JsonValue>): JsonValue => ({ type, uuid: "u1", session_id: "s1", parent_tool_use_id: null, ...more });
    const part = (event: JsonValue): JsonValue => frame("stream_event", { event });
    const usage = { input_tokens: 1, output_tokens: 1 };
    const message = (content: JsonValue[]): JsonValue => ({ id: "m1", type: "message", role: "assistant", model: "m", content, stop_reason: null, usage });
    const natives: JsonValue[] = [
      part({ type: "message_start", message: message([]) }),
      part({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
      part({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "th" } }),
      part({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "FRAG_ONE_" } }),
      part({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "FRAG_TWO" } }),
      frame("assistant", { message: message([{ type: "thinking", thinking: "th", signature: "FRAG_ONE_FRAG_TWO" }]) }),
      part({ type: "content_block_stop", index: 0 }),
      part({ type: "message_stop" }),
      frame("result", { subtype: "success", is_error: false, result: "r", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] }),
    ];
    const n = createClaudeNormalizer({ ...CARRY_ALL, invokeId: "claude" });
    const events = [...natives.flatMap((f) => n.push(f)), ...n.flush()];
    const opaque = events.filter((e) => e.type === "reasoning.opaque");
    expect(opaque).toHaveLength(1);
    expect(opaque[0]).toMatchObject({ kind: "signature", value: "FRAG_ONE_FRAG_TWO" });
    // No other event carries signature bytes, whole or in part.
    for (const e of events) if (e.type !== "reasoning.opaque") expect(JSON.stringify(e)).not.toMatch(/FRAG_ONE_|FRAG_TWO/);
    const block = reduce(events).result.messages.flatMap((m) => m.content).find((b) => b.type === "reasoning");
    expect(block?.type === "reasoning" && block.opaque).toMatchObject({ kind: "signature", value: "FRAG_ONE_FRAG_TWO" });
    // A fragment event of an earlier revision is an event of a type this revision does not know (§12).
    expect(AgEvent.safeParse({ type: "reasoning.opaque.delta", seq: 3, id: "r1", delta: "FRAG_ONE_" }).success).toBe(false);
  });

  it.skip(
    "(b) an id-fragmented tool call (Pydantic AI: tool_name_delta / args_delta before tool_call_id) assembles to a single stable toolCallId — N/A: §10 item 17 binding sentence (id-fragmented leg); the reference SDK ships none",
    () => {},
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.18 — MCP MRTR requestState round-trip (RUNNABLE, wire/schema-level)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.18 — MCP MRTR: requestState survives emit→reduce→re-input byte-identical; resume is a fresh AgInput carrying the echoed requestState", () => {
  it("requestState on hitl.ask survives byte-identical into the echoed AgHitlAnswer inside a fresh AgInput — a wire/schema-level round trip every implementation performs directly (AgInput is a first-party consumer contract, not a framework-specific emit surface, so it is NOT gated by the §10 preamble's emit-surface carve-out)", () => {
    const ask = AgEvent.parse({
      type: "hitl.ask",
      seq: 1,
      askId: "ask-mrtr-1",
      kind: "form",
      turnId: "t1",
      threadId: "th1",
      toolCallId: "tc1",
      requestState: "MRTR_OPAQUE_BLOB_DO_NOT_INSPECT",
      inputKey: "field-a",
    });
    if (ask.type !== "hitl.ask") throw new Error("expected hitl.ask");

    // The app echoes requestState BYTE-IDENTICAL — it MUST NOT inspect/decode it (SPEC §13).
    // The current spec version (never a pinned draft string, which went stale
    // at draft.1 through two bumps); same-major acceptance of an OLDER draft
    // is §12's rule and is not what this item tests.
    const resume = AgInput.parse({
      protocol: "agjson",
      version: AGJSON_VERSION,
      threadId: "th1",
      turnId: "t2",
      kind: "send",
      inputId: "in-2",
      forInputId: "in-1",
      answers: [
        {
          askId: ask.askId,
          status: "resolved",
          reply: { value: "user answer" },
          requestState: ask.requestState, // the echo
        },
      ],
    });
    // The answers are read off the parsed input as plain data, without
    // narrowing on `kind`: what is tested is the echo, whichever kind of input
    // carries the answers.
    const answers = (resume as { answers?: Array<{ requestState?: unknown }> }).answers;
    expect(answers?.[0]?.requestState).toBe("MRTR_OPAQUE_BLOB_DO_NOT_INSPECT");
    expect(answers?.[0]?.requestState).toBe(ask.requestState); // byte-identical, not re-derived
  });

  it.skip(
    "live MCP re-input (the echoed requestState actually resuming a real MCP server call) is N/A — no facet in this repo consumes AgInput to drive a live MCP session",
    () => {},
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.19 — A2UI component streaming (RUNNABLE, wire round-trip)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.19 — withdrawn: the event types that left the schema are, for a consumer of this revision, events of a type it does not know (§12, Kinds that left the schema)", () => {
  const WITHDRAWN: Array<Record<string, unknown>> = [
    { type: "reasoning.opaque.delta", id: "r1", delta: "x" },
    { type: "host.context", theme: "dark" },
    { type: "ui.call", surfaceId: "s1", functionCallId: "f1", call: "c" },
    { type: "ui.result", surfaceId: "s1", functionCallId: "f1", result: 1 },
    { type: "ui.action-result", surfaceId: "s1", actionId: "a1", result: 1 },
    { type: "ui.widget.result", surfaceId: "s1", callId: "c1", result: 1 },
    { type: "ui.display-mode", surfaceId: "s1", mode: "inline" },
    { type: "ui.surface.start", surfaceId: "s1", catalogId: "cat", components: [] },
    { type: "ui.surface.update", surfaceId: "s1", components: [] },
    { type: "ui.surface.end", surfaceId: "s1" },
    { type: "ui.data-model", surfaceId: "s1", path: "/a", value: 1 },
  ];

  for (const w of WITHDRAWN) {
    it(`${String(w["type"])} is no event type of this revision: a consuming ingest passes over it in its seq slot and the fold equals the fold of the stream without it, the resync condition false`, () => {
      const x = { ...w, seq: 2 };
      const foldS = reduce(ingestAgEvents([...S_HEAD, ...S_TAIL(2)] as unknown as JsonValue[]));
      expect(AgEvent.safeParse(x).success).toBe(false);
      const out = ingestAgEvents([...S_HEAD, x, ...S_TAIL(3)] as unknown as JsonValue[]);
      const ignored = out.filter((e) => e.type === "ext.agjson.ignored") as unknown as Array<Record<string, unknown>>;
      expect(ignored).toHaveLength(1);
      expect(ignored[0]).toMatchObject({ seq: 2, ignoredType: w["type"] });
      const r = reduce(out);
      expect(r.needsResync).toBe(false);
      expect(r.result).toEqual(foldS.result);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.20 — Malformed input at a trust boundary (RUNNABLE)
// ─────────────────────────────────────────────────────────────────────────────

// The baseline stream S of §10 items 20 and 22: turn.start(0), message.start(1),
// text.start/delta/end, message.end, turn.done. S_TAIL(n) starts the tail at seq n,
// so a frame inserted at seq 2 shifts the tail by one.
const S_HEAD: Array<Record<string, unknown>> = [
  { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
  { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
];
const S_TAIL = (n: number): Array<Record<string, unknown>> => [
  { type: "text.start", seq: n, id: "b1", turnId: "t1" },
  { type: "text.delta", seq: n + 1, id: "b1", delta: "hello" },
  { type: "text.end", seq: n + 2, id: "b1" },
  { type: "message.end", seq: n + 3, id: "m1" },
  { type: "turn.done", seq: n + 4, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
];

describe("§10.20 — malformed input at a trust boundary (draft.4): a non-envelope input is a typed error and occupies no seq slot; a well-formed envelope that fails validation is reported and not folded, and the stream folds as if it were absent", () => {
  it("(draft.4 amended item 20) a well-formed envelope that fails validation, mid-stream at seq 2, is reported in place and not folded, and the stream folds — resync false — to the same result as the stream with it removed and later seqs renumbered; a non-envelope input is a typed error (onReject) and advances nothing", () => {
    // Malformed per the AgEvent superRefine invariant (message.remove REMOVE_ALL
    // id="*" requires turnId). Schema-shape rejection itself stays COVERED-BY
    // agjson.test.ts ("rejects message.remove REMOVE_ALL ('*') without a turnId").
    const malformed = { type: "message.remove", seq: 2, id: "*" }; // missing turnId
    expect(AgEvent.safeParse(malformed).success).toBe(false);

    const withIt = ingestAgEvents([...S_HEAD, malformed, ...S_TAIL(3)] as unknown as JsonValue[]);
    const without = ingestAgEvents([...S_HEAD, ...S_TAIL(2)] as unknown as JsonValue[]);
    const ignored = withIt.filter((e) => e.type === "ext.agjson.ignored") as unknown as Array<Record<string, unknown>>;
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatchObject({ seq: 2, ignoredType: "message.remove", raw: malformed });
    // The report is itself a well-formed event: a consumer that re-validates
    // ingest output strictly meets the stub first (second read).
    expect(AgEvent.safeParse(ignored[0]).success).toBe(true);

    const a = reduce(withIt);
    const b = reduce(without);
    expect(a.needsResync).toBe(false);
    expect(a.result).toEqual(b.result);

    const rejects: Array<{ reason: string }> = [];
    const out = ingestAgEvents([[1, 2] as unknown as JsonValue], { onReject: (r) => rejects.push({ reason: r.reason }) });
    expect(out).toHaveLength(0);
    expect(rejects).toEqual([{ reason: "not-object" }]);
  });

  it("a VALID event carrying an own `__proto__` key is not silently skipped: the consumer ingest (ingestAgEvents) returns a plain event whose prototype the wire cannot choose, so no unvalidated field is inherited and the block folds (SPEC.md:759 'never a silent skip', :27 pass-through; core fix 7ede731)", () => {
    // JSON.parse keeps "__proto__" as an OWN data property, which is the shape
    // a wire frame arrives in. An inherited `transient: true` would make
    // reduce() skip the content.block (reduce.ts `if (ev.transient === true)`).
    const wire = JSON.parse(
      "[" +
        '{"type":"turn.start","seq":0,"threadId":"th1","turnId":"t1"},' +
        '{"type":"message.start","seq":1,"id":"m1","role":"assistant","turnId":"t1","threadId":"th1"},' +
        '{"type":"content.block","seq":2,"turnId":"t1","block":{"type":"text","text":"kept"},"__proto__":{"transient":true}},' +
        '{"type":"message.end","seq":3,"id":"m1"}' +
        "]",
    ) as JsonValue[];
    expect(Object.prototype.hasOwnProperty.call(wire[2], "__proto__")).toBe(true); // the hazard is really on the wire

    const events = ingestAgEvents(wire);
    expect(events).toHaveLength(4);
    const block = events[2] as unknown as Record<string, unknown>;
    expect(Object.getPrototypeOf(block)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(block, "__proto__")).toBe(false);
    expect(block["transient"]).toBeUndefined();

    const { result, needsResync } = reduce(events);
    expect(needsResync).toBe(false);
    expect(result.messages[0]?.content).toEqual([expect.objectContaining({ type: "text", text: "kept" })]);
  });

  it("unknown fields pass through at EVERY depth, not only the top level (SPEC.md:27 'pass unknown fields through untouched'; core fix 9bd3100, workspace#20 stage 1): nested unknown keys survive ingest into the fold", () => {
    const wire = JSON.parse(
      "[" +
        '{"type":"turn.start","seq":0,"threadId":"th1","turnId":"t1"},' +
        '{"type":"message.start","seq":1,"id":"m1","role":"assistant","turnId":"t1","threadId":"th1"},' +
        '{"type":"content.block","seq":2,"turnId":"t1","block":{"type":"text","text":"x","zzKey":"k"}},' +
        '{"type":"message.end","seq":3,"id":"m1"},' +
        '{"type":"turn.done","seq":4,"turnId":"t1","outcome":{"type":"success"},"finishReason":"stop",' +
        '"usage":{"inputTokens":1,"outputTokens":2,"zzCounter":7,"byModel":{"m":{"inputTokens":1,"zzPerModel":9}}}}' +
        "]",
    ) as JsonValue[];

    const events = ingestAgEvents(wire);
    expect(events).toHaveLength(5);
    const block = (events[2] as unknown as { block: Record<string, unknown> }).block;
    expect(block["zzKey"]).toBe("k"); // depth 2
    const usage = (events[4] as unknown as { usage: Record<string, unknown> }).usage;
    expect(usage["zzCounter"]).toBe(7); // depth 2
    expect((usage["byModel"] as Record<string, Record<string, unknown>>)["m"]?.["zzPerModel"]).toBe(9); // depth 4

    const { result, needsResync } = reduce(events);
    expect(needsResync).toBe(false);
    expect((result.messages[0]?.content[0] as unknown as Record<string, unknown>)["zzKey"]).toBe("k");
    expect((result.turns[0]?.usage as unknown as Record<string, unknown>)["zzCounter"]).toBe(7);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.21 — Reasoning-inclusive usage identity (draft.3)
// (fold leg RUNNABLE, facet-driven; replay leg COVERED-BY replay.test.ts:331)
// ─────────────────────────────────────────────────────────────────────────────

function adkUsageTurn(usageMetadata: NonNullable<AdkEvent["usageMetadata"]>): Record<string, unknown> | undefined {
  const n = createAdkNormalizer();
  const native = adkEvent([{ text: "x" }], { finishReason: "STOP", usageMetadata });
  const out = n.push(toJsonValue(native)).concat(n.flush());
  const done = out.find((e) => e.type === "turn.done");
  return done?.type === "turn.done" ? (done.usage as Record<string, unknown> | undefined) : undefined;
}

describe("§10.21 — reasoning-inclusive usage identity (draft.3)", () => {
  it("(fold) the spec's literal example folds as written: {109, 22, 125, 256} → inputTokens 109, outputTokens 147, reasoningTokens 125, totalTokens 256", () => {
    const usage = adkUsageTurn({ promptTokenCount: 109, candidatesTokenCount: 22, thoughtsTokenCount: 125, totalTokenCount: 256 });
    expect(usage).toMatchObject({ inputTokens: 109, outputTokens: 147, reasoningTokens: 125, totalTokens: 256 });
  });

  it("(fold) the same object without thoughtsTokenCount folds byte-identically to draft.2: outputTokens = candidatesTokenCount, no reasoningTokens key", () => {
    const usage = adkUsageTurn({ promptTokenCount: 109, candidatesTokenCount: 22, totalTokenCount: 131 });
    expect(usage).toMatchObject({ inputTokens: 109, outputTokens: 22, totalTokens: 131 });
    expect(usage !== undefined && "reasoningTokens" in usage).toBe(false);
  });

  it("(fold) an already-inclusive shape (prompt + candidates == total with thoughtsTokenCount > 0) is NOT double-added", () => {
    const usage = adkUsageTurn({ promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 30, totalTokenCount: 150 });
    expect(usage).toMatchObject({ inputTokens: 100, outputTokens: 50, reasoningTokens: 30, totalTokens: 150 });
  });

  it("(replay) COVERED-BY replay.test.ts \"usage obeys the draft.3 inclusion identity (input + output (+ toolUseInput) == total; reasoning <= output)\" (assertUsageIdentity, in each of the four replay CI gates); thin confirming re-assertion of the identity on the folded example", () => {
    const usage = adkUsageTurn({ promptTokenCount: 109, candidatesTokenCount: 22, thoughtsTokenCount: 125, totalTokenCount: 256 });
    const num = (k: string): number => (typeof usage?.[k] === "number" ? (usage[k] as number) : Number.NaN);
    const toolUse = typeof usage?.["toolUseInputTokens"] === "number" ? (usage["toolUseInputTokens"] as number) : 0;
    expect(num("inputTokens") + num("outputTokens") + toolUse).toBe(num("totalTokens"));
  });

  // draft.5 — the Gemini Live API (§4 inclusion note, §8.0 item 24): the output
  // counter is `responseTokenCount` and excludes reasoning, so the sibling
  // always folds; totalTokens is derived and a differing provider total rides
  // totalTokensRaw. Fed at the JSON boundary: the Live counter is not on this
  // tree's AdkEvent type until the google-adk facet's Live commit lands.
  type LiveUsage = { promptTokenCount: number; responseTokenCount: number; thoughtsTokenCount: number; totalTokenCount: number };
  const live = (u: LiveUsage) => adkUsageTurn(u as unknown as NonNullable<AdkEvent["usageMetadata"]>);
  const EXCLUSIVE: LiveUsage = { promptTokenCount: 609, responseTokenCount: 25, thoughtsTokenCount: 256, totalTokenCount: 634 };
  const INCLUSIVE: LiveUsage = { promptTokenCount: 6037, responseTokenCount: 248, thoughtsTokenCount: 490, totalTokenCount: 6775 };

  it("(live-fold) {609, responseTokenCount 25, thoughts 256, total 634} folds the sibling unconditionally and derives the total: {609, 281, 256, totalTokens 890, totalTokensRaw 634}", () => {
    const usage = live(EXCLUSIVE);
    expect(usage).toMatchObject({ inputTokens: 609, outputTokens: 281, reasoningTokens: 256, totalTokens: 890, totalTokensRaw: 634 });
    expect(609 + 281).toBe(890);
    expect(usage?.["cumulative"]).not.toBe(true);
  });

  it("(live-inclusive) a Live report whose total already counts thoughts {6037, 248, 490, 6775} derives to itself and carries no totalTokensRaw", () => {
    const usage = live(INCLUSIVE);
    expect(usage).toMatchObject({ inputTokens: 6037, outputTokens: 738, reasoningTokens: 490, totalTokens: 6775 });
    expect(usage !== undefined && "totalTokensRaw" in usage).toBe(false);
  });

  it("(live-mixed) the exclusive and inclusive reports summed into one turn fold to {6646, 1019, 746, totalTokens 7665, totalTokensRaw 7409}", () => {
    const n = createAdkNormalizer();
    const first = adkEvent([{ text: "a" }], { usageMetadata: EXCLUSIVE as unknown as NonNullable<AdkEvent["usageMetadata"]> });
    const second = adkEvent([{ text: "b" }], { finishReason: "STOP", usageMetadata: INCLUSIVE as unknown as NonNullable<AdkEvent["usageMetadata"]> });
    const out = [...n.push(toJsonValue(first)), ...n.push(toJsonValue(second)), ...n.flush()];
    const dones = out.filter((e) => e.type === "turn.done");
    expect(dones).toHaveLength(1);
    const usage = dones[0]?.type === "turn.done" ? (dones[0].usage as Record<string, unknown> | undefined) : undefined;
    expect(usage).toMatchObject({ inputTokens: 6646, outputTokens: 1019, reasoningTokens: 746, totalTokens: 7665, totalTokensRaw: 7409 });
    expect(634 + 6775).toBe(7409);
  });

  it("(no-raw-on-candidates) none of the draft.3 candidatesTokenCount vectors yields totalTokensRaw", () => {
    for (const u of [
      { promptTokenCount: 109, candidatesTokenCount: 22, thoughtsTokenCount: 125, totalTokenCount: 256 },
      { promptTokenCount: 109, candidatesTokenCount: 22, totalTokenCount: 131 },
      { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 30, totalTokenCount: 150 },
    ]) {
      const usage = adkUsageTurn(u);
      expect(usage !== undefined && "totalTokensRaw" in usage).toBe(false);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §5.0 INV-MSG — a straggler delta into a sealed message parks (SPEC.md:745)
// Contract case for core 31f7bab (conformance, no bar). Scope is the literal
// text: "a block-creating or delta event targeting a sealed message ... is a
// reduce()-error → snapshot-resync, never a silent attach". The four
// block-finalizing events (text.end, reasoning.end, reasoning.opaque,
// tool.args.assembled) and the closed-turn half are asserted by §10.35 below.
// ─────────────────────────────────────────────────────────────────────────────

describe("§5.0 INV-MSG — a delta event into a sealed message is a reduce()-error → resync, never a silent attach (SPEC.md:745)", () => {
  const open = [
    { type: "turn.start" as const, seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start" as const, seq: 1, id: "m1", role: "assistant" as const, turnId: "t1", threadId: "th1" },
  ];
  const cases: Array<{ name: string; opener: Record<string, unknown>; delta: Record<string, unknown> }> = [
    { name: "text.delta", opener: { type: "text.start", id: "b1", turnId: "t1" }, delta: { type: "text.delta", id: "b1", delta: "late" } },
    { name: "reasoning.delta", opener: { type: "reasoning.start", id: "r1", turnId: "t1" }, delta: { type: "reasoning.delta", id: "r1", delta: "late" } },
    { name: "tool.args.delta", opener: { type: "tool.start", toolCallId: "c1", name: "echo", turnId: "t1" }, delta: { type: "tool.args.delta", toolCallId: "c1", delta: "{}" } },
  ];

  for (const c of cases) {
    it(`${c.name} after message.end parks (needsResync true); the same delta before message.end folds cleanly`, () => {
      const sealedFirst = [...open, { ...c.opener, seq: 2 }, { type: "message.end", seq: 3, id: "m1" }, { ...c.delta, seq: 4 }].map((e) => AgEvent.parse(e));
      expect(reduce(sealedFirst).needsResync).toBe(true);

      const openFirst = [...open, { ...c.opener, seq: 2 }, { ...c.delta, seq: 3 }, { type: "message.end", seq: 4, id: "m1" }].map((e) => AgEvent.parse(e));
      expect(reduce(openFirst).needsResync).toBe(false);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.22 — Forward-compatible ingest (draft.4) (RUNNABLE, reference ingest → reduce)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.22 — forward-compatible ingest (draft.4): an ignored well-formed event occupies its seq slot, is reported in place as ext.agjson.ignored, and the fold equals the fold of S", () => {
  const cases: Array<{ name: string; x: Record<string, unknown> }> = [
    { name: "(a) an undefined event type named per §0.3 (zz.start)", x: { type: "zz.start", seq: 2 } },
    { name: "(a') an event whose final segment is outside §0.3's closed set (zz.probe)", x: { type: "zz.probe", seq: 2 } },
    { name: "(b) reasoning.start with an unknown mode", x: { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1", mode: "zz" } },
    { name: "(c) content.block whose block type is unknown", x: { type: "content.block", seq: 2, turnId: "t1", block: { type: "zz" } } },
    { name: "(d) tool.done with an unknown outcome", x: { type: "tool.done", seq: 2, toolCallId: "c1", content: [], outcome: "zz" } },
    { name: "(e) message.remove with id '*' and no turnId", x: { type: "message.remove", seq: 2, id: "*" } },
  ];
  const foldS = reduce(ingestAgEvents([...S_HEAD, ...S_TAIL(2)] as unknown as JsonValue[]));

  for (const c of cases) {
    it(`${c.name}: resync false, fold equals S, exactly one ignored report at seq 2 carrying the frame verbatim`, () => {
      const out = ingestAgEvents([...S_HEAD, c.x, ...S_TAIL(3)] as unknown as JsonValue[]);
      const ignored = out.filter((e) => e.type === "ext.agjson.ignored") as unknown as Array<Record<string, unknown>>;
      expect(ignored).toHaveLength(1);
      expect(ignored[0]).toMatchObject({ seq: 2, ignoredType: c.x["type"] });
      expect(ignored[0]?.["raw"]).toEqual(c.x);
      expect(AgEvent.safeParse(ignored[0]).success).toBe(true);
      const r = reduce(out);
      expect(r.needsResync).toBe(false);
      expect(r.result).toEqual(foldS.result);
    });
  }

  // (f) the content[] of a tool.done is read element by element (§0.2): an element of an unknown block type is
  // omitted and the event's body does not fail by it; every other member is kept as received.
  it("(f) a tool.done whose content holds an unknown block type beside a known one keeps its seq and its outcome with the known block alone: no ext.agjson.ignored, no resync", () => {
    const start = { type: "tool.start", seq: 2, turnId: "t1", toolCallId: "c1", name: "t" };
    const done = { type: "tool.done", seq: 3, turnId: "t1", toolCallId: "c1", content: [{ type: "zz" }, { type: "text", text: "kept" }], outcome: "ok" };
    const out = ingestAgEvents([...S_HEAD, start, done, ...S_TAIL(4)] as unknown as JsonValue[]);
    expect(out.filter((e) => e.type === "ext.agjson.ignored")).toHaveLength(0);
    expect(out.find((e) => e.type === "tool.done")).toMatchObject({ seq: 3, toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "kept" }] });
    const r = reduce(out);
    expect(r.needsResync).toBe(false);
    const blocks = r.result.messages.flatMap((m) => m.content as Array<Record<string, unknown>>);
    expect(blocks.find((b) => b["type"] === "tool-result" && b["toolCallId"] === "c1")).toMatchObject({ outcome: "ok", content: [{ type: "text", text: "kept" }] });
  });
  // The control of (f): a failure in another member of the same event leaves the event rule in force.
  it("(f, control) the same tool.done with an undefined outcome is passed over whole: one ext.agjson.ignored at its seq, no result lands", () => {
    const start = { type: "tool.start", seq: 2, turnId: "t1", toolCallId: "c1", name: "t" };
    const done = { type: "tool.done", seq: 3, turnId: "t1", toolCallId: "c1", content: [{ type: "zz" }], outcome: "zz" };
    const out = ingestAgEvents([...S_HEAD, start, done, ...S_TAIL(4)] as unknown as JsonValue[]);
    const ignored = out.filter((e) => e.type === "ext.agjson.ignored") as unknown as Array<Record<string, unknown>>;
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatchObject({ seq: 3, ignoredType: "tool.done" });
    expect(ignored[0]?.["raw"]).toEqual(done);
    const r = reduce(out);
    expect(r.needsResync).toBe(false);
    const blocks = r.result.messages.flatMap((m) => m.content as Array<Record<string, unknown>>);
    expect(blocks.some((b) => b["type"] === "tool-result" && b["toolCallId"] === "c1"), "no result landed").toBe(false);
  });
  // (g) an undefined value in a closed set nested in the terminal stubs the terminal; the turn does not close.
  it("(g) a turn.done whose paused ask carries an undefined kind is stubbed and the turn stays open, no resync", () => {
    const tail = S_TAIL(2);
    const done = tail[tail.length - 1] as Record<string, unknown>;
    expect(done["type"]).toBe("turn.done");
    done["outcome"] = { type: "paused", asks: [{ askId: "a1", kind: "zz", toolCallId: "c9" }] };
    done["finishReason"] = "paused";
    const out = ingestAgEvents([...S_HEAD, ...tail] as unknown as JsonValue[]);
    const ignored = out.filter((e) => e.type === "ext.agjson.ignored") as unknown as Array<Record<string, unknown>>;
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatchObject({ ignoredType: "turn.done" });
    const r = reduce(out);
    expect(r.needsResync).toBe(false);
    expect(r.result.turns[0]?.outcome, "the turn did not close").toBeUndefined();
  });

  // §5 "What a built record carries": an unknown TOP-LEVEL member of a record-building event reaches no record, block or
  // turn the fold builds; the same member inside a whole-carried messages.snapshot memory record survives.
  it("built-record rule: zzEvt on every event of S reaches no record, block or turn; zzTop inside a snapshot memory record survives", () => {
    const withZz = [...S_HEAD, ...S_TAIL(2)].map((e) => ({ ...(e as Record<string, unknown>), zzEvt: 1 }));
    const r = reduce(ingestAgEvents(withZz as unknown as JsonValue[]));
    expect(r.needsResync).toBe(false);
    const seen: string[] = [];
    const walk = (v: unknown, path: string): void => {
      if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
      else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (k === "zzEvt") seen.push(path); walk(x, `${path}.${k}`); }
    };
    walk(r.result, "result");
    expect(seen, "no built record, block or turn carries zzEvt").toEqual([]);
    const snap = [
      { type: "turn.start", seq: 0, threadId: "th22", turnId: "t1" },
      { type: "messages.snapshot", seq: 1, turnId: "t1", messages: [], memory: [{ scope: "thread", key: "k", value: 1, zzTop: 7 }] },
      { type: "turn.done", seq: 2, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
    ];
    const rs = reduce(ingestAgEvents(snap as unknown as JsonValue[]));
    expect(rs.needsResync).toBe(false);
    expect((rs.result.memory[0] as unknown as Record<string, unknown>)["zzTop"], "a whole-carried snapshot record keeps its unknown member").toBe(7);
  });

  it("nested pass-through: an unknown key inside turn.done.usage survives into the fold", () => {
    const tail = S_TAIL(2);
    (tail[4] as Record<string, unknown>)["usage"] = { inputTokens: 1, outputTokens: 2, zzCounter: 7 };
    const r = reduce(ingestAgEvents([...S_HEAD, ...tail] as unknown as JsonValue[]));
    expect((r.result.turns[0]?.usage as unknown as Record<string, unknown>)["zzCounter"]).toBe(7);
  });

  it("controls: a seq jump of 5 still parks; non-envelope inputs go to onReject and advance nothing; an own __proto__ key does not select the prototype (§13.7)", () => {
    const jumped = [...S_HEAD, ...S_TAIL(7)];
    expect(reduce(ingestAgEvents(jumped as unknown as JsonValue[])).needsResync).toBe(true);

    const reasons: string[] = [];
    const out = ingestAgEvents(["x", { type: 5, seq: 2 }, { type: "zz.start" }] as unknown as JsonValue[], { onReject: (r) => reasons.push(r.reason) });
    expect(out).toHaveLength(0);
    expect(reasons).toEqual(["not-object", "type-not-string", "seq-not-number"]);

    const proto = JSON.parse('{"type":"zz.start","seq":2,"__proto__":{"transient":true}}') as JsonValue;
    const ignored = ingestAgEvents([proto])[0] as unknown as Record<string, unknown>;
    expect(Object.getPrototypeOf(ignored)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(ignored["raw"] as object, "__proto__")).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.24 — Tool-result error scoping (draft.4)
// (scan leg RUNNABLE; ADK leg N/A-pending the google-adk item-25 flip)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.24 — tool-result errorText scoping (draft.4): on every replay golden, no tool.done carries errorText unless its outcome is error", () => {
  it("(scan) every corpus/*/*.agjson.json: count of tool.done events with errorText and outcome !== 'error' is 0", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    let files = 0;
    const violations: string[] = [];
    for (const dir of readdirSync(corpus)) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${dir}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        files++;
        const events = JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>;
        events.forEach((e, i) => {
          if (e["type"] === "tool.done" && "errorText" in e && e["outcome"] !== "error") violations.push(`${dir}/${fw}[${i}]`);
        });
      }
    }
    expect(files).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.25 — Framework pause and completion closure (draft.4; §8.0 item 26 +
// host obligation 4). The fold leg is RUNNABLE at google-adk step-1 scope over
// the REAL-engine fixtures; the answer-id, host-completion and
// replay legs are N/A-pending the google-adk step 2 (manifest rows above).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.25 — framework pause and completion closure: a pause closes paused at the invocation's end (from push() on the completion signal, else from flush()), a completed Workflow invoke without the completion signal, or one cut short, closes turn.abort from flush(), never success; no park", () => {
  const DIR = new URL("../fixtures/adk-pause/", import.meta.url);
  const TERMINALS = new Set(["turn.done", "turn.error", "turn.abort"]);
  type Tagged = { ev: AgEvent; from: "push" | "flush" };
  const natives = (name: string): JsonValue[] => JSON.parse(readFileSync(new URL(`${name}.native.json`, DIR), "utf8")) as JsonValue[];
  const runOne = (name: string, hostCompletion: boolean, out: Tagged[]): void => {
    const n = createAdkNormalizer(hostCompletion ? { hostCompletion: true } : {}); // one Normalizer per invoke (§8.0 obligation 3)
    for (const f of natives(name)) for (const ev of n.push(f as unknown as AdkEvent)) out.push({ ev, from: "push" });
    // §8.0 obligation 4: the host feeds the completion event after a normal return, before flush().
    if (hostCompletion) for (const ev of n.push({ type: ADK_HOST_COMPLETE_TYPE } as unknown as AdkEvent)) out.push({ ev, from: "push" });
    for (const ev of n.flush()) out.push({ ev, from: "flush" });
  };
  const run = (...names: string[]): Tagged[] => {
    const out: Tagged[] = [];
    for (const name of names) runOne(name, false, out);
    return out;
  };
  const runCompleted = (name: string): Tagged[] => {
    const out: Tagged[] = [];
    runOne(name, true, out);
    return out;
  };
  const turnOf = (ev: AgEvent): string | undefined => (ev as { turnId?: string }).turnId;
  const assertClosure = (tagged: Tagged[]): Tagged[] => {
    expect(reduce(tagged.map((t) => t.ev)).needsResync).toBe(false);
    const opened = new Set(tagged.filter((t) => t.ev.type === "turn.start").map((t) => turnOf(t.ev)));
    const terms = tagged.filter((t) => TERMINALS.has(t.ev.type));
    for (const id of opened) expect(terms.filter((t) => turnOf(t.ev) === id)).toHaveLength(1);
    const closed = new Set<string>();
    for (const t of tagged) {
      const id = turnOf(t.ev);
      if (id !== undefined) expect(closed.has(id), `${t.ev.type} after ${id}'s terminal`).toBe(false);
      if (TERMINALS.has(t.ev.type) && id !== undefined) closed.add(id);
    }
    return terms;
  };

  const PAUSE = ["wf-pause", "plain-confirmation", "plain-credential", "plain-request-input", "wf-functionnode-credential"];
  const COMPLETED = ["wf-complete", "wf-terminal-llm", "wf-functionnode-only"];
  for (const name of PAUSE) {
    it(`${name}: turn.done {outcome:"paused", finishReason:"paused"} from flush() without the completion signal, one ask per pending request`, () => {
      const tagged = run(name);
      const [term] = assertClosure(tagged);
      expect(term).toMatchObject({ from: "flush", ev: { type: "turn.done", finishReason: "paused", outcome: { type: "paused" } } });
      expect(tagged[tagged.length - 1], "the paused close is the turn's last event").toBe(term);
      const asks = (term!.ev as { outcome: { asks?: unknown[] } }).outcome.asks ?? [];
      expect(asks).toHaveLength(tagged.filter((t) => t.ev.type === "hitl.ask").length);
      expect(asks.length).toBeGreaterThan(0);
    });
  }

  for (const name of [...COMPLETED, "truncated-after-classify", "truncated-after-spike-final"]) {
    it(`${name}: a completed Workflow run without the completion signal (or cut short) closes turn.abort from flush(), never success`, () => {
      // the scope premise, self-checking: every event of these fixtures carries ADK node info (§8.0 item 26)
      expect(natives(name).every((e) => (e as unknown as { nodeInfo?: unknown }).nodeInfo !== undefined)).toBe(true);
      const tagged = run(name);
      const [term] = assertClosure(tagged);
      expect(term).toMatchObject({ from: "flush", ev: { type: "turn.abort" } });
      expect(tagged.some((t) => t.ev.type === "turn.done" && (t.ev as { outcome?: { type?: string } }).outcome?.type === "success")).toBe(false);
    });
  }

  // A pause the invocation outlives: an ADK event follows the pause end in the
  // same invocation and carries state and content. With or without the
  // completion signal, one paused terminal closes the turn as the stream's last
  // event, and the fold does not park.
  const AFTER_PAUSE = ["after-pause-usage-tail", "after-pause-callback", "after-pause-sequential", "after-pause-input-callback", "after-pause-sequential-confirmation", "after-pause-sse-credential"];
  for (const name of AFTER_PAUSE) {
    for (const completed of [false, true]) {
      it(`${name}${completed ? " (host-completion)" : ""}: one paused terminal, the stream's last event, no park`, () => {
        const tagged = completed ? runCompleted(name) : run(name);
        const [term] = assertClosure(tagged);
        expect(term).toMatchObject({ from: completed ? "push" : "flush", ev: { type: "turn.done", outcome: { type: "paused" } } });
        expect(tagged[tagged.length - 1]).toBe(term);
      });
    }
  }

  // The M26 carve-out (§8.0 item 26; INV-FLUSH (2)): a stream cut after the adk_request_* call, before any pause
  // signal, closes turn.abort from flush() and never turn.done — bare, and with hostCompletion configured but no
  // completion event fed (an abnormal end).
  const runNatives = (ns: JsonValue[], hostCompletion: boolean): Tagged[] => {
    const out: Tagged[] = [];
    const n = createAdkNormalizer(hostCompletion ? { hostCompletion: true } : {});
    for (const f of ns) for (const ev of n.push(f as unknown as AdkEvent)) out.push({ ev, from: "push" });
    for (const ev of n.flush()) out.push({ ev, from: "flush" });
    return out;
  };
  const cutAfter = (name: string, pred: (e: JsonValue) => boolean): JsonValue[] => {
    const ns = natives(name);
    const i = ns.findIndex(pred);
    expect(i, `${name}: cut point`).toBeGreaterThan(-1);
    return ns.slice(0, i + 1);
  };
  const isReservedCall = (e: JsonValue) => JSON.stringify(e).includes('"adk_request_');
  const isPauseSignal = (e: JsonValue) => {
    const a = ((e as { actions?: Record<string, unknown> }).actions ?? {}) as Record<string, unknown>;
    const nonEmpty = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v !== null && typeof v === "object" && Object.keys(v as object).length > 0);
    return nonEmpty(a["requestedAuthConfigs"]) || nonEmpty(a["requestedToolConfirmations"]) || a["skipSummarization"] === true;
  };
  for (const hostCompletion of [false, true]) {
    it(`(no-pause-signal) after-pause-usage-tail cut after the adk_request_credential call${hostCompletion ? ", hostCompletion configured and no completion event fed" : ""}: turn.abort from flush(), never turn.done`, () => {
      const tagged = runNatives(cutAfter("after-pause-usage-tail", isReservedCall), hostCompletion);
      expect(tagged.some((t) => t.ev.type === "hitl.ask"), "the ask is on the wire before the cut").toBe(true);
      expect(tagged.some((t) => t.ev.type === "turn.done")).toBe(false);
      const aborts = tagged.filter((t) => t.ev.type === "turn.abort");
      expect(aborts).toHaveLength(1);
      expect(aborts[0]).toMatchObject({ from: "flush", ev: { type: "turn.abort", reason: "stream-truncated" } });
      expect(reduce(tagged.map((t) => t.ev)).needsResync).toBe(false);
    });
  }

  // Stub usage (the engine fixtures run a stub model): the paused close carries the invocation's usage — the
  // field-wise sum of every non-partial ADK event's usageMetadata — and no message.end of that turn carries
  // usage. after-pause-sse-credential is excluded from the equality: ADK's StreamingResponseAggregator
  // re-surfaces the closed stream's usage on its content-less tail (which also carries the finish reason), so
  // the sum double-counts the first model call (§8.0 item 24's pending dedupe, its own bar); it is asserted
  // only to carry usage on the terminal.
  const usageSum = (name: string): { inputTokens: number; outputTokens: number; totalTokens: number } | undefined => {
    let seen = false; const sum = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    for (const e of natives(name) as Array<{ partial?: boolean; usageMetadata?: Record<string, number> }>) {
      const u = e.usageMetadata;
      if (e.partial === true || !u || Object.keys(u).length === 0) continue;
      seen = true;
      sum.inputTokens += u["promptTokenCount"] ?? 0; sum.outputTokens += u["candidatesTokenCount"] ?? 0; sum.totalTokens += u["totalTokenCount"] ?? 0;
    }
    return seen ? sum : undefined;
  };
  for (const name of AFTER_PAUSE) {
    for (const completed of [false, true]) {
      it(`(stub usage) ${name}${completed ? " (host-completion)" : ""}: the paused close carries the invocation's usage; no message.end of the turn carries usage`, () => {
        const tagged = completed ? runCompleted(name) : run(name);
        const [term] = assertClosure(tagged);
        const usage = (term!.ev as { usage?: Record<string, number> }).usage;
        const expected = usageSum(name);
        if (expected === undefined) expect(usage, "a fixture with no usageMetadata closes without usage").toBeUndefined();
        else if (name === "after-pause-sse-credential") expect(usage, "carries usage (the sum is item 24's known overcount)").toBeDefined();
        else expect(usage).toMatchObject(expected);
        const turnId = turnOf(term!.ev);
        for (const t of tagged) if (t.ev.type === "message.end" && turnOf(t.ev) === turnId) expect((t.ev as { usage?: unknown }).usage, "message.end carries no usage").toBeUndefined();
      });
    }
  }

  // §10 item 40 (adk leg): a stream cut mid-turn AFTER a pause signal flushes exactly one paused turn.done and
  // no turn.abort for that turn — INV-FLUSH (2)'s paused release is the only turn.done a flush may emit.
  it("(§10.40 adk) after-pause-callback cut after the pause signal, before the callback: flush() emits exactly one paused turn.done, the turn's last event, and no turn.abort", () => {
    const tagged = runNatives(cutAfter("after-pause-callback", isPauseSignal), false);
    const [term] = assertClosure(tagged);
    expect(term).toMatchObject({ from: "flush", ev: { type: "turn.done", finishReason: "paused", outcome: { type: "paused" } } });
    expect(tagged.filter((t) => t.ev.type === "turn.done")).toHaveLength(1);
    expect(tagged.some((t) => t.ev.type === "turn.abort")).toBe(false);
    expect(tagged[tagged.length - 1]).toBe(term);
  });

  it("the pause and its resume (two invokes, one Normalizer each) fold together without a park; the resume is its own turn", () => {
    const tagged = run("wf-pause-resume.invoke1", "wf-pause-resume.invoke2");
    const terms = assertClosure(tagged);
    expect(terms.map((t) => [t.ev.type, t.from])).toEqual([["turn.done", "flush"], ["turn.abort", "flush"]]);
    expect(new Set(terms.map((t) => turnOf(t.ev))).size).toBe(2);
  });

  // answer-id leg (§8.0 item 26): one ask per pending adk_request_* call, which holds that call's id, kind per the family.
  type HeldAsk = { toolCallId?: string; metadata?: { requestCallId?: string } };
  const requestId = (a: HeldAsk): string | undefined => a.metadata?.requestCallId ?? a.toolCallId;
  const reservedCalls = (v: unknown, acc: Map<string, { name: string; args: Record<string, unknown> }> = new Map()) => {
    if (Array.isArray(v)) v.forEach((x) => reservedCalls(x, acc));
    else if (v !== null && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const fc = o["functionCall"] as { id?: string; name?: string; args?: Record<string, unknown> } | undefined;
      if (fc && typeof fc.name === "string" && fc.name.startsWith("adk_request_") && typeof fc.id === "string") acc.set(fc.id, { name: fc.name, args: fc.args ?? {} });
      Object.values(o).forEach((x) => reservedCalls(x, acc));
    }
    return acc;
  };
  const kindFor = (c: { name: string; args: Record<string, unknown> }): string => {
    if (c.name === "adk_request_credential") return "auth";
    if (c.name === "adk_request_confirmation") return "approval";
    const schema = c.args["response_schema"] ?? c.args["responseSchema"];
    return schema !== null && typeof schema === "object" ? "form" : "text";
  };
  for (const name of PAUSE) {
    it(`(answer-id) ${name}: one hitl.ask per pending adk_request_* call, with that call's id; kind per §8.0 item 26; the paused asks[] name the same ids`, () => {
      const reserved = reservedCalls(natives(name));
      expect(reserved.size).toBeGreaterThan(0);
      const tagged = run(name);
      const asks = tagged.filter((t) => t.ev.type === "hitl.ask").map((t) => t.ev as unknown as HeldAsk & { kind: string });
      expect(asks.map(requestId).sort()).toEqual([...reserved.keys()].sort());
      for (const a of asks) expect(a.kind, requestId(a)).toBe(kindFor(reserved.get(requestId(a)!)!));
      const [term] = assertClosure(tagged);
      const paused = ((term!.ev as { outcome: { asks?: HeldAsk[] } }).outcome.asks ?? []).map(requestId).sort();
      expect(paused).toEqual([...reserved.keys()].sort());
    });
  }

  // host-completion leg (§8.0 host obligation 4): with the completion event fed after the natives and before flush().
  for (const name of PAUSE) {
    it(`(host-completion) ${name}: with the completion event fed, a pause closes paused from push() on it, the turn's last event`, () => {
      const tagged = runCompleted(name);
      const [term] = assertClosure(tagged);
      expect(term).toMatchObject({ from: "push", ev: { type: "turn.done", finishReason: "paused", outcome: { type: "paused" } } });
      expect(tagged[tagged.length - 1]).toBe(term);
    });
  }
  for (const name of COMPLETED) {
    // The engine-built fixtures come from a stub model with no usageMetadata, so usage is not asserted here;
    // the replay leg below proves a sentinel-fed close equals each golden's close, usage included.
    it(`(host-completion) ${name}: with the completion event fed, the completed invoke closes turn.done success from push()`, () => {
      const [term] = assertClosure(runCompleted(name));
      expect(term).toMatchObject({ from: "push", ev: { type: "turn.done", outcome: { type: "success" } } });
    });
  }

  // replay leg: a golden whose run ends on an in-band terminal folds unchanged with and without the
  // completion event; a golden whose run has none (a live Workflow) closes turn.done from push() with
  // the event and turn.abort from flush() without it. "In-band" is read mechanically: replayed without
  // the event, the run's close is not the flush abort. The flush abort is INV-TURN's
  // `turn.abort` (reason: stream-truncated). Any other abort closed its turn in band (a Live
  // barge-in's `interrupted`, the live-bargein-gemini38live capture), and only the run's last turn can
  // be left to flush, so the event touches that close alone.
  it("(replay) every corpus/*/adk golden: in-band close → unchanged with and without the event; no in-band terminal → done with it, abort without it", async () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const FLUSH_ABORT = "abort:stream-truncated";
    type Ev = { type: string; outcome?: { type: string }; reason?: string; toolCallId?: string; usage?: unknown };
    const terminals = (agjson: JsonValue[]) =>
      (agjson as Ev[]).map((e, i) => ({ e, i })).filter(({ e }) => TERMINALS.has(e.type));
    const closes = (agjson: JsonValue[]) =>
      terminals(agjson).map(({ e }) => (e.type === "turn.done" ? `done:${e.outcome?.type}` : e.type === "turn.abort" ? `abort:${e.reason}` : e.type));
    let inBand = 0;
    let markerClosed = 0;
    // OPEN: without host completion a run that goes on after a final response continues in further turns,
    // and with it the run is one turn. The item's sentence "folds unchanged either way" does not allow that
    // for a golden, and it is under review. Until it is settled the difference is accepted for the recording
    // named below and for no other, with what still holds asserted; a new recording that differs fails here.
    const furtherTurns: string[] = [];
    type Any = { type: string; turnId?: string; parentTurnId?: string; delta?: string; usage?: Record<string, unknown> };
    const topTurns = (agjson: JsonValue[]) => (agjson as Any[]).filter((e) => e.type === "turn.start" && e.parentTurnId === undefined).map((e) => e.turnId as string);
    const textOf = (agjson: JsonValue[]) => (agjson as Any[]).filter((e) => e.type === "text.delta").map((e) => e.delta).join("");
    const tokens = (agjson: JsonValue[]) => {
      const sum: Record<string, number> = {};
      for (const e of agjson as Any[]) if (TERMINALS.has(e.type) && e.usage) for (const [k, v] of Object.entries(e.usage)) if (typeof v === "number") sum[k] = (sum[k] ?? 0) + v;
      return sum;
    };
    for (const dir of readdirSync(corpus)) {
      const nat = new URL(`${dir}/adk.native.json`, corpus);
      if (!existsSync(nat)) continue;
      const recorded = JSON.parse(readFileSync(nat, "utf8")) as JsonValue[];
      const last = recorded[recorded.length - 1] as { type?: string } | undefined;
      const bare = last?.type === HOST_COMPLETE_MARKER ? recorded.slice(0, -1) : recorded;
      const plain = await replayNatives(bare, "adk");
      const marked = await replayNatives([...bare, { type: HOST_COMPLETE_MARKER } as JsonValue], "adk");
      const plainCloses = closes(plain.agjson);
      if (!plainCloses.includes(FLUSH_ABORT)) {
        inBand++;
        if (JSON.stringify(marked.agjson) === JSON.stringify(plain.agjson)) continue;
        // further turns: with the event one turn; without it that turn and `<turn id>_g1`, `_g2`, … in order,
        // every one closed as success by ADK's own events, the same text and the same token totals in both
        // folds, no resync in either
        const one = topTurns(marked.agjson), many = topTurns(plain.agjson);
        expect(one, dir).toHaveLength(1);
        expect(many.length, dir).toBeGreaterThan(1);
        expect(many, dir).toEqual([one[0], ...many.slice(1).map((_, i) => `${one[0]}_g${i + 1}`)]);
        expect(plainCloses, dir).toEqual(many.map(() => "done:success"));
        expect(closes(marked.agjson), dir).toEqual(["done:success"]);
        expect(textOf(plain.agjson), dir).toBe(textOf(marked.agjson));
        expect(tokens(plain.agjson), dir).toEqual(tokens(marked.agjson));
        for (const side of [plain, marked]) expect(reduce(side.agjson as unknown as AgEvent[]).needsResync, dir).toBe(false);
        furtherTurns.push(dir);
      } else {
        markerClosed++;
        // Exactly one flush abort, the run's last close; every earlier close is in band and the same
        // with the event fed.
        expect(plainCloses.filter((c) => c === FLUSH_ABORT), dir).toEqual([FLUSH_ABORT]);
        expect(plainCloses.at(-1), dir).toBe(FLUSH_ABORT);
        const markedTerms = terminals(marked.agjson);
        const markedCloses = closes(marked.agjson);
        expect(markedCloses.slice(0, -1), dir).toEqual(plainCloses.slice(0, -1));
        // Obligation 4's three branches with the event fed: paused (an ask pending) or success (nothing
        // pending) close turn.done from push(); a pending long-running call leaves the turn to flush().
        // The third branch is accepted only when a call of the last turn really is pending: a tool.start
        // after the previous close with no tool.done.
        const markedClose = markedCloses.at(-1);
        if (markedClose === FLUSH_ABORT) {
          const from = markedTerms.length > 1 ? markedTerms[markedTerms.length - 2]!.i + 1 : 0;
          const evs = (marked.agjson as Ev[]).slice(from);
          const done = new Set(evs.filter((e) => e.type === "tool.done").map((e) => e.toolCallId));
          expect(evs.some((e) => e.type === "tool.start" && !done.has(e.toolCallId)), `${dir}: left to flush with no pending call`).toBe(true);
        } else {
          expect(markedClose, dir).toMatch(/^done:/);
        }
        // a marker-closed success keeps the run's usage (live receipt: workflow-complete-gemini38)
        const lastClose = markedTerms.at(-1)?.e;
        if (lastClose?.type === "turn.done" && lastClose.outcome?.type === "success") expect(lastClose.usage, dir).toBeDefined();
      }
    }
    expect(inBand).toBeGreaterThan(0);
    expect(furtherTurns).toEqual(["sse-text-tool-gemini38"]);
    expect(markerClosed).toBeGreaterThan(0); // the live Workflow seeds (371a02c) exercise the no-in-band case
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.26 — Interim-narration marker `phase` (draft.4; §8.0 item 27). Fold leg
// RUNNABLE against the reference reduce(); producer legs per the manifest.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.26 — interim-narration marker (draft.4): phase folds set-if-present, *.end replaces, absent keeps, unknown values verbatim, no-phase streams unchanged", () => {
  const head = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
  ];
  const tail = (seq: number) => [
    { type: "message.end", seq, id: "m1" },
    { type: "turn.done", seq: seq + 1, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
  ];
  const text = (start: Record<string, unknown>, end: Record<string, unknown>) => [
    ...head,
    { type: "text.start", seq: 2, id: "b1", turnId: "t1", ...start },
    { type: "text.delta", seq: 3, id: "b1", delta: "checking the docs" },
    { type: "text.end", seq: 4, id: "b1", ...end },
    ...tail(5),
  ];
  const reasoning = (start: Record<string, unknown>, end: Record<string, unknown>) => [
    ...head,
    { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1", ...start },
    { type: "reasoning.delta", seq: 3, id: "r1", delta: "narration" },
    { type: "reasoning.end", seq: 4, id: "r1", ...end },
    ...tail(5),
  ];
  const fold = (evs: Array<Record<string, unknown>>) => {
    const parsed = evs.map((e) => AgEvent.parse(e));
    const batch = reduce(parsed);
    const live = new Reducer();
    for (const e of parsed) live.push(e);
    expect(batch.needsResync).toBe(false);
    expect(live.result()).toEqual(batch.result); // (f) INV-FOLD: incremental == batch
    return batch.result.messages[0]!.content[0] as Record<string, unknown>;
  };

  it("(a) text.start{phase:'interim'} → text.delta → text.end{} folds phase 'interim'", () => {
    expect(fold(text({ phase: "interim" }, {}))["phase"]).toBe("interim");
  });
  it("(b) reasoning.start{} → reasoning.delta → reasoning.end{phase:'interim'} folds phase 'interim'", () => {
    expect(fold(reasoning({}, { phase: "interim" }))["phase"]).toBe("interim");
  });
  it("(c) a start value survives a phase-less end; a present end value REPLACES it", () => {
    expect(fold(reasoning({ phase: "interim" }, {}))["phase"]).toBe("interim");
    expect(fold(text({ phase: "interim" }, { phase: "x-later" }))["phase"]).toBe("x-later");
  });
  it("(d) a phase value this version does not document folds verbatim", () => {
    expect(fold(text({ phase: "x-future" }, {}))["phase"]).toBe("x-future");
  });
  it("(e) the same streams with no phase fold with no phase key (byte-identical to draft.3)", () => {
    expect("phase" in fold(text({}, {}))).toBe(false);
    expect("phase" in fold(reasoning({}, {}))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.24 leg (b) and §10.23 ADK leg — driven through the reference ADK
// normalizer with the SPEC's own vectors (4fa8ba4 / e59e976).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.24(adk) + §10.23(adk) — the ADK failure envelope and the unmapped finish reason (draft.4)", () => {
  const CALL = "adk-call-1";
  const callEv = (): AdkEvent => ({ invocationId: "inv1", author: "agent", content: { role: "model", parts: [{ functionCall: { name: "lookup", args: { q: "x" }, id: CALL } }] }, partial: false, finishReason: "STOP" } as unknown as AdkEvent);
  const answerEv = (response: Record<string, unknown>, extra: Record<string, unknown> = {}): AdkEvent =>
    ({ invocationId: "inv1", author: "agent", content: { role: "user", parts: [{ functionResponse: { name: "lookup", response, id: CALL } }] }, ...extra } as unknown as AdkEvent);
  const drive = (evs: AdkEvent[]): AgEvent[] => {
    // The specification's text has a failure's own words; the package sends them with this option.
    const n = createAdkNormalizer({ carryErrorText: true });
    const out = [...evs.flatMap((e) => n.push(e)), ...n.flush()];
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow(); // every emitted event is AgEvent-valid
    return out;
  };
  const doneFor = (response: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const dones = drive([callEv(), answerEv(response, extra)]).filter((e) => e.type === "tool.done") as unknown as Array<Record<string, unknown>>;
    expect(dones).toHaveLength(1);
    return dones[0]!;
  };

  it("{error:\"Function x is not found in the toolsDict.\"} → outcome error, isError, errorText = that string, content a data block carrying the response verbatim", () => {
    const response = { error: "Function lookup is not found in the toolsDict." };
    const d = doneFor(response);
    expect(d).toMatchObject({ outcome: "error", isError: true, errorText: response.error });
    const content = d["content"] as Array<Record<string, unknown>>;
    expect(content[0]?.["type"]).toBe("data");
    expect(content[0]?.["data"]).toEqual(response);
  });
  it("{error:\"x\", error_code:\"E_X\"} → outcome error, errorText x, errorCode E_X", () => {
    expect(doneFor({ error: "x", error_code: "E_X" })).toMatchObject({ outcome: "error", errorText: "x", errorCode: "E_X" });
  });
  it("isError:true beside error x and error_code E → outcome error with isError and neither errorText nor errorCode: the isError classification comes first (rc.1, §8.0 item 25's scoped rule)", () => {
    const d = doneFor({ isError: true, error: "x", error_code: "E" });
    expect(d).toMatchObject({ outcome: "error", isError: true });
    expect("errorCode" in d).toBe(false);
    expect("errorText" in d).toBe(false);
  });
  it("a rejection literal in error, or CONFIRMATION_REJECTED in error_code/errorCode, → outcome denied with no errorText, no isError and no errorCode (rc.1, §8.0 item 25 (b))", () => {
    for (const response of [
      { error: "This tool call is rejected." },
      { error: "Tool call rejected from confirmation flow." },
      { error: "x", error_code: "CONFIRMATION_REJECTED" },
      { error: "x", errorCode: "CONFIRMATION_REJECTED" },
      { error: "Inline script execution was not confirmed and was rejected.", errorCode: "CONFIRMATION_REJECTED" }, // @google/adk run_skill_inline_script_tool
      { error: "boom", error_code: "CONFIRMATION_REJECTED", errorCode: "X" }, // error_code is read first
    ]) {
      const d = doneFor(response);
      expect(d["outcome"], JSON.stringify(response)).toBe("denied");
      for (const k of ["errorText", "isError", "errorCode"]) expect(k in d, `${JSON.stringify(response)} carries no ${k}`).toBe(false);
    }
  });
  it("both siblings present with CONFIRMATION_REJECTED only in errorCode → outcome error (the string error_code is read first; rc.1, §8.0 item 25 (b))", () => {
    const d = doneFor({ error: "boom", error_code: "X", errorCode: "CONFIRMATION_REJECTED" });
    expect(d).toMatchObject({ outcome: "error", errorText: "boom", errorCode: "X" });
  });
  it("{error:{code:\"E\"}} → outcome error with no errorText", () => {
    const d = doneFor({ error: { code: "E" } });
    expect(d["outcome"]).toBe("error");
    expect("errorText" in d).toBe(false);
  });
  it("the confirmation placeholder on an event whose requestedToolConfirmations names the call → no outcome error for that call, and an ask, where one is emitted, is an approval that names the call", () => {
    const out = drive([
      callEv(),
      answerEv({ error: "This tool call requires confirmation, please approve or reject." }, { actions: { requestedToolConfirmations: { [CALL]: { hint: "approve?", confirmed: false } } } }),
    ]);
    // §8.0 item 18 states no output for an entry whose invocation holds no `adk_request_confirmation` call: a package may ask or leave the ask out.
    const asks = out.filter((e) => e.type === "hitl.ask") as unknown as Array<{ kind: string; toolCallId?: string }>;
    expect(asks.length).toBeLessThanOrEqual(1);
    for (const ask of asks) expect(ask).toMatchObject({ kind: "approval", toolCallId: CALL });
    const errs = out.filter((e) => e.type === "tool.done" && (e as { toolCallId?: string }).toolCallId === CALL && (e as { outcome?: string }).outcome === "error");
    expect(errs).toHaveLength(0);
  });
  // §8.0 item 25 (a) (rc.7): ADK's confirmation-pending literal identifies the pause placeholder on whichever event it arrives.
  const PENDING = "This tool call requires confirmation, please approve or reject.";
  const CALL2 = "adk-call-2";
  const REQ = "adk-confirm-req-1";
  const twoCallsEv = (second: string): AdkEvent => ({ invocationId: "inv1", author: "agent", content: { role: "model", parts: [{ functionCall: { name: "delete_file", args: { path: "x" }, id: CALL } }, { functionCall: { name: second, args: {}, id: CALL2 } }] }, partial: false } as unknown as AdkEvent);
  const twoAnswersEv = (second: string, secondResponse: Record<string, unknown>, actions?: Record<string, unknown>): AdkEvent =>
    ({ invocationId: "inv1", author: "agent", content: { role: "user", parts: [{ functionResponse: { name: "delete_file", response: { error: PENDING }, id: CALL } }, { functionResponse: { name: second, response: secondResponse, id: CALL2 } }] }, ...(actions ? { actions } : {}) } as unknown as AdkEvent);
  const requestEv = (): AdkEvent => ({ invocationId: "inv1", author: "agent", content: { role: "model", parts: [{ functionCall: { name: "adk_request_confirmation", args: { originalFunctionCall: { name: "delete_file", args: { path: "x" }, id: CALL }, toolConfirmation: { hint: "approve?", confirmed: false } }, id: REQ } }] }, actions: { requestedToolConfirmations: { [CALL]: { hint: "approve?", confirmed: false } } }, longRunningToolIds: [REQ] } as unknown as AdkEvent);
  const driveHost = (evs: AdkEvent[], hostCompleted: boolean): AgEvent[] => {
    const n = hostCompleted ? createAdkNormalizer({ hostCompletion: true }) : createAdkNormalizer();
    const out: AgEvent[] = [];
    for (const e of evs) expect(() => out.push(...n.push(e))).not.toThrow();
    if (hostCompleted) out.push(...n.push({ type: ADK_HOST_COMPLETE_TYPE } as never));
    out.push(...n.flush());
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    return out;
  };
  const donesOf = (out: AgEvent[], id: string) => (out as unknown as Array<Record<string, unknown>>).filter((e) => e["type"] === "tool.done" && e["toolCallId"] === id);
  const expectNoErrorShape = (dones: Array<Record<string, unknown>>, tag: string) => {
    expect(dones.length, `${tag}: the call has a tool.done`).toBeGreaterThan(0);
    for (const d of dones) {
      expect(d["outcome"], tag).not.toBe("error");
      expect(d["isError"], tag).not.toBe(true);
      expect("errorText" in d, tag).toBe(false);
    }
  };
  for (const hostCompleted of [false, true]) {
    it(`the pending literal on an event that names no call, beside a settled response and followed by the confirmation request → no result for the gated call while its ask waits, one approval ask on that call, which names the request call, paused close — host completion ${hostCompleted ? "fed" : "not fed"}`, () => {
      const out = driveHost([twoCallsEv("list_files"), twoAnswersEv("list_files", { files: ["x"] }, { requestedToolConfirmations: {}, requestedAuthConfigs: {} }), requestEv()], hostCompleted);
      expect(donesOf(out, CALL), "a call whose ask waits has no tool.done").toHaveLength(0);
      const second = donesOf(out, CALL2);
      expect(second).toHaveLength(1);
      expect(second[0]!["outcome"]).toBe("ok");
      const asks = (out as unknown as Array<Record<string, unknown>>).filter((e) => e["type"] === "hitl.ask");
      expect(asks).toHaveLength(1);
      expect(asks[0]).toMatchObject({ kind: "approval", toolCallId: CALL, metadata: { requestCallId: REQ } });
      const terminals = (out as unknown as Array<Record<string, unknown>>).filter((e) => e["type"] === "turn.done" || e["type"] === "turn.abort" || e["type"] === "turn.error");
      expect(terminals).toHaveLength(1);
      expect(terminals[0]!["type"]).toBe("turn.done");
      const outcome = terminals[0]!["outcome"] as { type: string; asks: Array<Record<string, unknown>> };
      expect(outcome.type).toBe("paused");
      expect(outcome.asks.map((a) => a["askId"])).toEqual([asks[0]!["askId"]]);
      expect(out[out.length - 1]).toBe(terminals[0]);
    });
    it(`the pending literal in a response that carries no id, with no confirmation request following → no error for that call — host completion ${hostCompleted ? "fed" : "not fed"}`, () => {
      const finalText = { invocationId: "inv1", author: "agent", content: { role: "model", parts: [{ text: "Waiting for your approval." }] }, partial: false, turnComplete: true, finishReason: "STOP" } as unknown as AdkEvent;
      const namelessCall = { invocationId: "inv1", author: "agent", content: { role: "model", parts: [{ functionCall: { name: "lookup", args: { q: "x" } } }] }, partial: false } as unknown as AdkEvent;
      const nameless = { invocationId: "inv1", author: "agent", content: { role: "user", parts: [{ functionResponse: { name: "lookup", response: { error: PENDING } } }] }, actions: { requestedToolConfirmations: {}, requestedAuthConfigs: {} } } as unknown as AdkEvent;
      const out = driveHost([namelessCall, nameless, finalText], hostCompleted);
      const dones = (out as unknown as Array<Record<string, unknown>>).filter((e) => e["type"] === "tool.done");
      expectNoErrorShape(dones, "the call");
      expect((out as unknown as Array<Record<string, unknown>>).filter((e) => e["type"] === "hitl.ask")).toHaveLength(0);
    });
  }
  for (const hostCompleted of [false, true]) {
    it(`the confirmation placeholder on an event that names the call, in a run that never holds the confirmation request — host completion ${hostCompleted ? "fed → one error result for the call before the close, which names no ask about it" : "not fed → no result for the call and no paused close about it"}`, () => {
      const out = driveHost([callEv(), answerEv({ error: PENDING }, { actions: { requestedToolConfirmations: { [CALL]: { hint: "approve?", confirmed: false } } } })], hostCompleted) as unknown as Array<Record<string, unknown>>;
      const at = out.findIndex((e) => e["type"] === "tool.done" && e["toolCallId"] === CALL);
      const close = out.findIndex((e) => e["type"] === "turn.done" || e["type"] === "turn.abort" || e["type"] === "turn.error");
      expect(out.filter((e) => e["type"] === "tool.done" && e["toolCallId"] === CALL)).toHaveLength(hostCompleted ? 1 : 0);
      if (hostCompleted) {
        expect(out[at]).toMatchObject({ outcome: "error" });
        expect(at).toBeLessThan(close);
      }
      const named = (out[close]!["outcome"] as { asks?: Array<Record<string, unknown>> } | undefined)?.asks ?? [];
      expect(named.filter((a) => a["toolCallId"] === CALL)).toEqual([]);
    });
  }
  it("the pending literal beside a credential placeholder whose event names only the other call → no outcome error for either call", () => {
    const out = drive([
      twoCallsEv("read_mail"),
      { invocationId: "inv1", author: "agent", content: { role: "user", parts: [{ functionResponse: { name: "delete_file", response: { error: PENDING }, id: CALL } }, { functionResponse: { name: "read_mail", response: { status: "pending auth" }, id: CALL2 } }] }, actions: { requestedAuthConfigs: { [CALL2]: { authScheme: { type: "apiKey", name: "X-Key", in: "header" }, credentialKey: "k" } }, requestedToolConfirmations: {} } } as unknown as AdkEvent,
    ]);
    // Both are held: a cut stream gives neither a result.
    for (const id of [CALL, CALL2]) expect(donesOf(out, id), id).toHaveLength(0);
    expect((out as unknown as Array<Record<string, unknown>>).filter((e) => e["type"] === "tool.done" && e["outcome"] === "error")).toHaveLength(0);
  });
  it("the pending literal beside CONFIRMATION_REJECTED in error_code, and in errorCode, on an event that names no call → denied with no errorText, no isError and no errorCode (rc.7, §8.0 item 25 (b))", () => {
    for (const response of [{ error: PENDING, error_code: "CONFIRMATION_REJECTED" }, { error: PENDING, errorCode: "CONFIRMATION_REJECTED" }]) {
      const d = doneFor(response, { actions: { requestedToolConfirmations: {}, requestedAuthConfigs: {} } });
      expect(d["outcome"], JSON.stringify(response)).toBe("denied");
      for (const k of ["errorText", "isError", "errorCode"]) expect(k in d, `${JSON.stringify(response)} carries no ${k}`).toBe(false);
    }
  });
  it("the pending literal beside isError:true → error with isError and no errorText; the literal without its full stop, or with text after it → error with errorText; the literal under message beside error x → error with errorText x", () => {
    const none = { actions: { requestedToolConfirmations: {}, requestedAuthConfigs: {} } };
    const flagged = doneFor({ error: PENDING, isError: true });
    expect(flagged).toMatchObject({ outcome: "error", isError: true });
    expect("errorText" in flagged).toBe(false);
    for (const text of [PENDING.slice(0, -1), `${PENDING} Retry.`]) {
      expect(doneFor({ error: text }, none), text).toMatchObject({ outcome: "error", errorText: text });
    }
    expect(doneFor({ error: "x", message: PENDING }, none)).toMatchObject({ outcome: "error", errorText: "x" });
  });
  it("{error:\"This tool call is rejected.\"} → outcome denied with no errorText", () => {
    const d = doneFor({ error: "This tool call is rejected." });
    expect(d["outcome"]).toBe("denied");
    expect("errorText" in d).toBe(false);
  });
  it("an MCP {content:[…], isError:true} → outcome error with isError true", () => {
    expect(doneFor({ content: [{ type: "text", text: "boom" }], isError: true })).toMatchObject({ outcome: "error", isError: true });
  });
  for (const response of [{ result: null }, { error: "" }, { error: null }, { error: false }, { error: 0 }, { status: "error", error_message: "x" }]) {
    it(`${JSON.stringify(response)} → outcome ok (negative vector)`, () => {
      const d = doneFor(response);
      expect(d["outcome"]).toBe("ok");
      expect("errorText" in d).toBe(false);
    });
  }

  // §10.23 ADK leg (draft.8, decision 4): a native block reason with no AgJSON target carries reasonRaw; a mapped one does not.
  for (const raw of ["SOME_FUTURE_BLOCK_REASON", "Other\u2014v2 \u2713"]) {
    it(`§10.23(adk-blocked): promptFeedback.blockReason ${JSON.stringify(raw)} → prompt.blocked reason "other" + reasonRaw byte for byte`, () => {
      const out = drive([{ invocationId: "inv1", author: "agent", content: { role: "model", parts: [] }, partial: false, turnComplete: true, promptFeedback: { blockReason: raw } } as unknown as AdkEvent]);
      expect(out.find((e) => e.type === "prompt.blocked")).toMatchObject({ reason: "other", reasonRaw: raw });
    });
  }
  it("§10.23(adk-blocked): a mapped blockReason (SAFETY) folds to reason \"safety\" and carries no reasonRaw", () => {
    const out = drive([{ invocationId: "inv1", author: "agent", content: { role: "model", parts: [] }, partial: false, turnComplete: true, promptFeedback: { blockReason: "SAFETY" } } as unknown as AdkEvent]);
    const blocked = out.find((e) => e.type === "prompt.blocked") as unknown as Record<string, unknown> | undefined;
    expect(blocked).toMatchObject({ reason: "safety" });
    expect(blocked !== undefined && "reasonRaw" in blocked).toBe(false);
  });

  // §10.23 ADK leg: a native finish reason with no AgJSON target.
  for (const [raw, fallback] of [["TOO_MANY_TOOL_CALLS", "other"], ["SOME_FUTURE_REASON", "unknown"]] as const) {
    it(`§10.23(adk): finishReason ${raw} → turn.done finishReason "${fallback}" + finishReasonRaw "${raw}" byte for byte`, () => {
      const out = drive([{ invocationId: "inv1", author: "agent", content: { role: "model", parts: [{ text: "done" }] }, partial: false, turnComplete: true, finishReason: raw } as unknown as AdkEvent]);
      expect(out.find((e) => e.type === "turn.done")).toMatchObject({ finishReason: fallback, finishReasonRaw: raw });
    });
  }

  // §10.23 ADK leg (2026-10-13, test only; the item's text is unchanged): genai's CONTINUATION finish reason
  // (@google/genai 2.26.0+) — the mapping published at 0.12.4, "unknown" + finishReasonRaw, pinned in both shapes.
  // No recorded stream carries the value; the vectors are synthetic, shaped as ADK 2.2.1 builds the event.
  it("§10.23(adk): finishReason CONTINUATION with parts → one turn.done success, finishReason unknown + finishReasonRaw CONTINUATION byte for byte, no error event", () => {
    const out = drive([{ invocationId: "inv1", author: "agent", content: { role: "model", parts: [{ text: "the first part of the answer" }] }, partial: false, turnComplete: true, finishReason: "CONTINUATION" } as unknown as AdkEvent]);
    const terminals = out.filter((e) => e.type === "turn.done" || e.type === "turn.error");
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "unknown", finishReasonRaw: "CONTINUATION" });
    expect(out.some((e) => e.type === "error")).toBe(false);
    expect(reduce(out).needsResync).toBe(false);
  });
  it("§10.23(adk): part-less errorCode CONTINUATION with no errorMessage → one turn.done success, finishReason unknown + finishReasonRaw CONTINUATION, usage folded; with an errorMessage the same event follows §8.0 item 35 unchanged (one error, then turn.error at flush, no turn.done)", () => {
    const base = { invocationId: "inv1", author: "agent", errorCode: "CONTINUATION", finishReason: "CONTINUATION", usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }, partial: false, turnComplete: true };
    const out = drive([base as unknown as AdkEvent]);
    const terminals = out.filter((e) => e.type === "turn.done" || e.type === "turn.error");
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason: "unknown", finishReasonRaw: "CONTINUATION", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    expect(out.some((e) => e.type === "error")).toBe(false);
    expect(reduce(out).needsResync).toBe(false);
    // the control pins today's route for the same event with a finish message (§8.0 item 35), not a target
    const n = createAdkNormalizer();
    const pushed = n.push({ ...base, errorMessage: "The model stopped at its per-request token limit." } as unknown as AdkEvent);
    const errors = pushed.filter((e) => e.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "CONTINUATION" });
    expect(pushed.some((e) => e.type === "turn.done" || e.type === "turn.error")).toBe(false);
    const all = [...pushed, ...n.flush()];
    const t2 = all.filter((e) => e.type === "turn.done" || e.type === "turn.error");
    expect(t2).toHaveLength(1);
    expect(t2[0]).toMatchObject({ type: "turn.error", code: "CONTINUATION" });
    for (const ev of all) expect(() => AgEvent.parse(ev)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.26 openai leg — the SPEC's own two-item vector through the reference
// OpenAI Agents normalizer (the phase carry, 347d550; §8.0 item 27).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.26(openai) — commentary → phase 'interim' on text.start only; final_answer / null / \"\" / unknown → no phase", () => {
  const rawModel = (event: Record<string, unknown>) => ({ type: "raw_model_stream_event", data: { type: "model", event } }) as unknown as JsonValue;
  const msgItem = (id: string, phase: unknown) =>
    ({ type: "run_item_stream_event", name: "message_output_created", item: { type: "message_output_item", rawItem: { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: `text of ${id}` }], id, ...(phase !== undefined ? { phase } : {}) } } }) as unknown as JsonValue;
  const vector = (a: unknown, b: unknown): JsonValue[] => [
    rawModel({ type: "response.created", response: { id: "resp_c" } }),
    rawModel({ type: "response.output_item.added", item: { id: "msg_A", type: "message", phase: a } }),
    rawModel({ type: "response.output_text.delta", item_id: "msg_A", delta: "text of msg_A" }),
    rawModel({ type: "response.output_item.added", item: { id: "msg_B", type: "message", phase: b } }),
    rawModel({ type: "response.output_text.delta", item_id: "msg_B", delta: "text of msg_B" }),
    rawModel({ type: "response.completed", response: { id: "resp_c", status: "completed" } }),
    msgItem("msg_A", a),
    msgItem("msg_B", b),
  ];
  const drive = (natives: JsonValue[]): AgEvent[] => {
    const n = createOpenaiNormalizer();
    const out = [...natives.flatMap((f) => n.push(f)), ...n.flush()];
    for (const ev of out) expect(AgEvent.safeParse(ev).success).toBe(true);
    return out;
  };
  const ev = (out: AgEvent[], type: string, id: string) => out.find((e) => e.type === type && (e as { id?: string }).id === id) as unknown as Record<string, unknown> | undefined;
  const pm = (e: Record<string, unknown> | undefined) => (e?.["providerMetadata"] as Record<string, unknown> | undefined) ?? {};

  it("commentary then final_answer: phase 'interim' on msg_A's text.start only; both text blocks keep providerMetadata.phase verbatim; the fold agrees", () => {
    const out = drive(vector("commentary", "final_answer"));
    expect(ev(out, "text.start", "msg_A")?.["phase"]).toBe("interim");
    for (const t of ["text.start", "text.end"]) expect(ev(out, t, "msg_B") && "phase" in ev(out, t, "msg_B")!).toBe(false);
    expect(pm(ev(out, "text.start", "msg_A"))["phase"]).toBe("commentary");
    expect(pm(ev(out, "text.start", "msg_B"))["phase"]).toBe("final_answer");
    const r = reduce(out);
    expect(r.needsResync).toBe(false);
    const blocks = r.result.messages.flatMap((m) => m.content).filter((b) => b.type === "text") as unknown as Array<Record<string, unknown>>;
    expect(blocks.map((b) => b["phase"])).toEqual(["interim", undefined]);
  });
  for (const [label, bad] of [["null", null], ["empty string", ""]] as const) {
    it(`a native phase of ${label} yields neither phase nor providerMetadata.phase on any emitted event`, () => {
      const out = drive(vector(bad, "final_answer"));
      const startA = ev(out, "text.start", "msg_A");
      expect(startA && "phase" in startA).toBe(false);
      // no event anywhere (text.start/text.end, a late ext carry, …) may carry the empty marker
      const leaks = out.filter((e) => JSON.stringify(e).match(/"phase":(null|"")/));
      expect(leaks.map((e) => e.type)).toEqual([]);
    });
  }
  it("an undocumented vendor value (\"foo\") yields no phase and keeps providerMetadata.phase \"foo\"", () => {
    const startA = ev(drive(vector("foo", "final_answer")), "text.start", "msg_A");
    expect(startA && "phase" in startA).toBe(false);
    expect(pm(startA)["phase"]).toBe("foo");
  });
});

describe("§10.23(openai) — an unmapped OpenAI finish reason → fallback + finishReasonRaw byte for byte", () => {
  const rawModel = (event: Record<string, unknown>) => ({ type: "raw_model_stream_event", data: { type: "model", event } }) as unknown as JsonValue;
  for (const raw of ["zz", "Max_Messages—v2 ✓"]) {
    it(`incomplete_details.reason ${JSON.stringify(raw)} → turn.done finishReason "unknown" + finishReasonRaw ${JSON.stringify(raw)}`, () => {
      const n = createOpenaiNormalizer();
      const out = [
        rawModel({ type: "response.created", response: { id: "resp_u" } }),
        rawModel({ type: "response.output_text.delta", item_id: "msg_u", delta: "hi" }),
        rawModel({ type: "response.completed", response: { id: "resp_u", status: "completed", incomplete_details: { reason: raw } } }),
        // The run's turn closes on the host's completion event (§8.0 item 14), not on a response's terminal.
        { type: OPENAI_HOST_COMPLETE } as unknown as JsonValue,
      ].flatMap((f) => n.push(f)).concat(n.flush());
      for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
      expect(out.find((e) => e.type === "turn.done")).toMatchObject({ finishReason: "unknown", finishReasonRaw: raw });
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.27 — Re-delivery never folds twice (draft.4; INV-SEQ/INV-BLOCK/INV-MSG,
// path 1 + 1a). Each offending event leaves needsResync true and the
// fold equal to the fold of the events before it, on the incremental Reducer
// AND the batch reduce().
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.27 — re-delivery never folds twice (draft.4)", () => {
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const S = P([
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "text.start", seq: 2, id: "b1", turnId: "t1" },
    { type: "text.delta", seq: 3, id: "b1", delta: "a" },
    { type: "text.delta", seq: 4, id: "b1", delta: "b" },
    { type: "text.delta", seq: 5, id: "b1", delta: "c" },
    { type: "text.delta", seq: 6, id: "b1", delta: "d" },
    { type: "text.delta", seq: 7, id: "b1", delta: "e" },
  ]);
  const both = (evs: AgEvent[]) => {
    const live = new Reducer();
    for (const e of evs) live.push(e);
    const batch = reduce(evs);
    expect(live.needsResync).toBe(batch.needsResync);
    expect(live.result()).toEqual(batch.result);
    return batch;
  };
  const parksUnchanged = (prefix: AgEvent[], offending: AgEvent[]) => {
    const before = both(prefix);
    expect(before.needsResync).toBe(false);
    const after = both([...prefix, ...offending]);
    expect(after.needsResync).toBe(true);
    expect(after.result).toEqual(before.result);
  };
  const END = P([{ type: "message.end", seq: 8, id: "m1" }]);
  const DONE = P([{ type: "turn.done", seq: 9, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" }]);

  it("(i) a text.delta re-delivered at seq == lastSeq", () => parksUnchanged(S, P([{ type: "text.delta", seq: 7, id: "b1", delta: "e" }])));
  it("(ii) an event re-delivered at 0 < seq < lastSeq (seq 3 after seq 7)", () => parksUnchanged(S, P([{ type: "text.delta", seq: 3, id: "b1", delta: "a" }])));
  it("(iii) a second text.start / reasoning.start naming an id already present", () => {
    parksUnchanged(S, P([{ type: "text.start", seq: 8, id: "b1", turnId: "t1" }]));
    const R = P([...S.slice(0, 2).map((e) => e as unknown as Record<string, unknown>), { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1" }, { type: "reasoning.delta", seq: 3, id: "r1", delta: "x" }]);
    parksUnchanged(R, P([{ type: "reasoning.start", seq: 4, id: "r1", turnId: "t1" }]));
  });
  it("(iv) a text.delta into a message after its message.end", () => parksUnchanged([...S, ...END], P([{ type: "text.delta", seq: 9, id: "b1", delta: "late" }])));
  it("(v) a message.start and text.start after the turn's turn.done", () =>
    parksUnchanged([...S, ...END, ...DONE], P([
      { type: "message.start", seq: 10, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "text.start", seq: 11, id: "b2", turnId: "t1" },
    ])));
  it("(vi) a second more-less tool.done for one toolCallId while the turn is open", () => {
    const T = P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "calc", turnId: "t1", threadId: "th1" },
      { type: "tool.args.assembled", seq: 3, toolCallId: "c1", input: { x: 1 } },
      { type: "tool.done", seq: 4, toolCallId: "c1", content: [{ type: "text", text: "1" }], outcome: "ok" },
    ]);
    parksUnchanged(T, P([{ type: "tool.done", seq: 5, toolCallId: "c1", content: [{ type: "text", text: "2" }], outcome: "ok" }]));
  });
  it("(vii) control: a second invoke restarting at seq 0 and reusing block id r0 folds with needsResync false", () => {
    const invoke = (turnId: string, msgId: string) => P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId },
      { type: "message.start", seq: 1, id: msgId, role: "assistant", turnId, threadId: "th1" },
      { type: "reasoning.start", seq: 2, id: "r0", turnId },
      { type: "reasoning.delta", seq: 3, id: "r0", delta: turnId },
      { type: "reasoning.end", seq: 4, id: "r0" },
      { type: "message.end", seq: 5, id: msgId },
      { type: "turn.done", seq: 6, turnId, outcome: { type: "success" }, finishReason: "stop" },
    ]);
    const r = both([...invoke("t1", "m1"), ...invoke("t2", "m2")]);
    expect(r.needsResync).toBe(false);
    expect(r.result.turns).toHaveLength(2);
  });
  it("(viii) control: a forward gap still parks", () => {
    expect(both([...S, ...P([{ type: "text.delta", seq: 9, id: "b1", delta: "gap" }])]).needsResync).toBe(true);
  });

  it("(goldens) on every replay golden, block-creating *.start ids are unique within each invoke, and no message.start names an id an earlier message.start or tool.done.messageId of the invoke named (rc.1)", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const dups: string[] = [];
    let files = 0;
    for (const dir of readdirSync(corpus)) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${dir}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        files++;
        const seen = new Set<string>();
        for (const e of JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>) {
          if (e["seq"] === 0) seen.clear(); // a 0-restart opens a new invoke (INV-SEQ)
          const type = e["type"];
          if (type === "tool.done") {
            // rc.1: an adopted message id is named for the invoke; a later message.start naming it is the repeat
            if (typeof e["messageId"] === "string") seen.add(`msg:${e["messageId"]}`);
            continue;
          }
          const id = type === "tool.start" ? e["toolCallId"] : type === "text.start" || type === "reasoning.start" || type === "message.start" ? e["id"] : undefined;
          if (typeof id !== "string") continue;
          const key = `${type === "tool.start" ? "tool" : type === "message.start" ? "msg" : "block"}:${id}`;
          if (seen.has(key)) dups.push(`${dir}/${fw}:${key}`);
          seen.add(key);
        }
      }
    }
    expect(files).toBeGreaterThan(0);
    expect(dups).toEqual([]);
  });

  // draft.4 message.start rule (ruled path 1): a message.start naming a closed turn parks,
  // within an invoke and across invokes; closure survives a 0-restart and, since draft.5, follows the
  // fold's turn records across a messages.snapshot.
  const TERMS = [
    { type: "turn.done", seq: 9, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
    { type: "turn.error", seq: 9, turnId: "t1", message: "boom" },
    { type: "turn.abort", seq: 9, turnId: "t1", reason: "stream-truncated" },
  ];
  const LATE = P([
    { type: "message.start", seq: 10, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "message.end", seq: 11, id: "m2" },
  ]);
  it("(v-a) a message.start alone after its turn's turn.done, turn.error or turn.abort parks, and m2 never enters the fold", () => {
    for (const t of TERMS) {
      const prefix = [...S, ...END, ...P([t])];
      parksUnchanged(prefix, LATE);
      expect(reduce([...prefix, ...LATE]).result.messages.some((m) => m.id === "m2")).toBe(false);
    }
  });
  it("(v-b) a later invoke's message.start naming a turn an earlier invoke closed parks; the 0-restart does not reopen it", () => {
    const inv2 = P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t2" },
      { type: "turn.done", seq: 1, turnId: "t2", outcome: { type: "success" }, finishReason: "stop" },
    ]);
    const prefix = [...S, ...END, ...DONE, ...inv2];
    const control = both(prefix);
    expect(control.needsResync).toBe(false);
    expect(control.result.turns.some((t) => t.turnId === "t2")).toBe(true);
    parksUnchanged(prefix, P([{ type: "message.start", seq: 2, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" }]));
  });
  it("(v-c) a message.start into a nested turn after its terminal parks; (v-f) the parent stays open and takes a message", () => {
    const N = P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "P" },
      { type: "subagent.start", seq: 1, turnId: "S", parentTurnId: "P" },
      { type: "message.start", seq: 2, id: "ms", role: "assistant", turnId: "S", threadId: "th1" },
      { type: "text.start", seq: 3, id: "bs", turnId: "S" },
      { type: "text.delta", seq: 4, id: "bs", delta: "n" },
      { type: "text.end", seq: 5, id: "bs" },
      { type: "message.end", seq: 6, id: "ms" },
      { type: "turn.done", seq: 7, turnId: "S", outcome: { type: "success" }, finishReason: "unknown" },
      { type: "subagent.done", seq: 8, turnId: "S", parentTurnId: "P" },
    ]);
    parksUnchanged(N, P([{ type: "message.start", seq: 9, id: "mx", role: "assistant", turnId: "S", threadId: "th1" }]));
    const f = both([...N, ...P([{ type: "message.start", seq: 9, id: "mp", role: "assistant", turnId: "P", threadId: "th1" }])]);
    expect(f.needsResync).toBe(false);
    expect(f.result.messages.find((m) => m.id === "mp")?.turnId).toBe("P");
  });
  it("(v-d) control: message.metadata naming m1 after its turn's terminal merges without parking", () => {
    const f = both([...S, ...END, ...DONE, ...P([{ type: "message.metadata", seq: 10, messageId: "m1", metadata: { k: 1 } }])]);
    expect(f.needsResync).toBe(false);
    expect((f.result.messages.find((m) => m.id === "m1") as { metadata?: Record<string, unknown> } | undefined)?.metadata).toMatchObject({ k: 1 });
  });
  // draft.5 (ruled 2026-09-25): closure follows the fold's turn records —
  // a turn is closed while its record carries an `outcome` — so a messages.snapshot changes closure only
  // through the `turns` it leaves in the fold. (s-iv) replaces draft.4's (v-e) control.
  const E = [...S, ...END, ...DONE];
  const E_MSGS = () => reduce(E).result.messages;
  const T1_DONE = { turnId: "t1", threadId: "th1", outcome: { type: "success" } };
  const snap = (seq: number, extra: Record<string, unknown>) => P([{ type: "messages.snapshot", seq, messages: E_MSGS(), ...extra }]);
  const M2 = (seq: number) => P([{ type: "message.start", seq, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" }]);
  it("(s-i) a snapshot carrying a closed turn keeps it closed: a message.start naming it parks with the fold unchanged", () => {
    const prefix = [...E, ...snap(10, { turns: [T1_DONE] })];
    parksUnchanged(prefix, M2(11));
    expect(reduce([...prefix, ...M2(11)]).result.messages.some((m) => m.id === "m2")).toBe(false);
  });
  it("(s-ii) adoption into a snapshot-closed turn parks: a tool.done adopting m1, or naming a new message of t1", () => {
    const prefix = [...E, ...snap(10, { turns: [T1_DONE] })];
    for (const messageId of ["m1", "mZ"]) {
      const td = P([{ type: "tool.done", seq: 11, toolCallId: "c9", messageId, turnId: "t1", content: [{ type: "text", text: "r" }], outcome: "ok" }]);
      parksUnchanged(prefix, td);
      const f = reduce([...prefix, ...td]).result;
      expect(JSON.stringify(f.messages)).not.toContain('"tool-result"');
    }
  });
  it("(s-iii) a messages-only snapshot (no `turns`) keeps closure: the record keeps its outcome and a message.start naming t1 parks", () => {
    const prefix = [...E, ...snap(10, {})];
    parksUnchanged(prefix, M2(11));
    const f = reduce([...prefix, ...M2(11)]).result;
    expect(f.turns.find((t) => t.turnId === "t1")?.outcome?.type).toBe("success");
    expect(f.messages.some((m) => m.id === "m2")).toBe(false);
  });
  it("(s-iv) control: a snapshot carrying t1's record without an outcome, or `turns: []`, reopens t1 and the message.start folds", () => {
    for (const turns of [[{ turnId: "t1", threadId: "th1" }], []]) {
      const f = both([...E, ...snap(10, { turns }), ...M2(11)]);
      expect(f.needsResync).toBe(false);
      expect(f.result.messages.find((m) => m.id === "m2")?.turnId).toBe("t1");
    }
  });
  it("(s-v) a joiner at the snapshot folds like the continuing reducer: both park, with the same result", () => {
    const continuing = both([...E, ...snap(10, { turns: [T1_DONE] }), ...M2(11)]);
    const joiner = both([...snap(0, { turns: [T1_DONE] }), ...M2(1)]);
    expect(continuing.needsResync).toBe(true);
    expect(joiner.needsResync).toBe(true);
    expect(JSON.stringify(joiner.result)).toBe(JSON.stringify(continuing.result));
  });
  it("(s-vi) a completed invoke re-sent from seq 0 after a snapshot of its own fold never folds twice", () => {
    const E2 = P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "echo", turnId: "t1", messageId: "m1" },
      { type: "tool.args.assembled", seq: 3, toolCallId: "c1", input: { x: 1 } },
      { type: "tool.done", seq: 4, toolCallId: "c1", messageId: "m1", turnId: "t1", content: [{ type: "text", text: "r" }], outcome: "ok" },
      { type: "message.end", seq: 5, id: "m1" },
      { type: "turn.done", seq: 6, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
    ]);
    const folded = reduce(E2);
    expect(folded.needsResync).toBe(false);
    const snapshot = P([{ type: "messages.snapshot", seq: 7, messages: folded.result.messages, turns: folded.result.turns }]);
    const atSnap = both([...E2, ...snapshot]);
    const f = both([...E2, ...snapshot, ...E2]);
    expect(f.needsResync).toBe(true);
    expect(JSON.stringify(f.result)).toBe(JSON.stringify(atSnap.result));
    const results = JSON.stringify(f.result.messages).match(/"tool-result"/g) ?? [];
    expect(results).toHaveLength(1);
  });
  it("(s-vii) a same-type paused re-close across a snapshot folds: one record for X, carrying the later asks", () => {
    const ask = (state: string) => ({ askId: "a1", kind: "url", toolCallId: "c1", url: `https://idp.example/authorize?state=${state}` });
    const invoke = (state: string) => P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "X" },
      { type: "hitl.ask", seq: 1, turnId: "X", ...ask(state) },
      { type: "turn.done", seq: 2, turnId: "X", outcome: { type: "paused", asks: [ask(state)] }, finishReason: "paused" },
    ]);
    const first = invoke("s1");
    const r1 = reduce(first).result;
    const snapshot = P([{ type: "messages.snapshot", seq: 3, messages: r1.messages, turns: r1.turns }]);
    const second = invoke("s2");
    const f = both([...first, ...snapshot, ...second]);
    expect(f.needsResync).toBe(false);
    const recs = f.result.turns.filter((t) => t.turnId === "X");
    expect(recs).toHaveLength(1);
    expect(JSON.stringify((recs[0]?.outcome as { asks?: unknown } | undefined)?.asks)).toContain("state=s2");
  });
  it("(v-g) a re-sent turn.start plus a second turn.done{paused} for a turn already closed paused, with refreshed asks, does not park; one record, carrying the later asks", () => {
    // A refreshed ask, as a host re-mints an authorization URL (a fresh state) on each unanswered invoke.
    const ask = (state: string) => ({ askId: "a1", kind: "url", toolCallId: "c1", url: `https://idp.example/authorize?state=${state}` });
    const invoke = (state: string) => P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "X" },
      { type: "hitl.ask", seq: 1, turnId: "X", ...ask(state) },
      { type: "turn.done", seq: 2, turnId: "X", outcome: { type: "paused", asks: [ask(state)] }, finishReason: "paused" },
    ]);
    const second = invoke("s2");
    const f = both([...invoke("s1"), ...second]);
    expect(f.needsResync).toBe(false);
    const recs = f.result.turns.filter((t) => t.turnId === "X");
    expect(recs).toHaveLength(1);
    const later = (second[2] as unknown as { outcome: { asks: unknown[] } }).outcome.asks;
    expect((recs[0]?.outcome as { asks?: unknown } | undefined)?.asks).toEqual(later);
    expect(JSON.stringify(later)).toContain("state=s2");
    // draft.5 (#29): the refresh replaces outcome and asks; a field it omits keeps its recorded value.
    const U1 = { inputTokens: 11, outputTokens: 7 };
    const withUsage = P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "X" },
      { type: "hitl.ask", seq: 1, turnId: "X", ...ask("u1") },
      { type: "turn.done", seq: 2, turnId: "X", outcome: { type: "paused", asks: [ask("u1")] }, finishReason: "paused", usage: U1 },
    ]);
    const g = both([...withUsage, ...invoke("u2")]);
    expect(g.needsResync).toBe(false);
    const rec = g.result.turns.filter((t) => t.turnId === "X");
    expect(rec).toHaveLength(1);
    expect(rec[0]?.usage).toEqual(U1);
    expect((rec[0]?.outcome as { asks?: unknown } | undefined)?.asks).toEqual([ask("u2")]);
    expect((rec[0] as { asks?: unknown }).asks).toEqual([ask("u2")]);
    // A refresh split by a reconnect: the re-sent turn.start precedes a messages.snapshot that carries the
    // paused record; the turn.done{paused} after it is still the refresh (no terminal folded in between).
    const paused = both(withUsage).result.turns[0]!;
    const split = both([
      ...withUsage,
      ...P([
        { type: "turn.start", seq: 0, threadId: "th1", turnId: "X" },
        { type: "messages.snapshot", seq: 1, messages: [], turns: [paused] },
        { type: "hitl.ask", seq: 2, turnId: "X", ...ask("u3") },
        { type: "turn.done", seq: 3, turnId: "X", outcome: { type: "paused", asks: [ask("u3")] }, finishReason: "paused" },
      ]),
    ]);
    expect(split.needsResync).toBe(false);
    expect((split.result.turns.find((t) => t.turnId === "X")?.outcome as { asks?: unknown } | undefined)?.asks).toEqual([ask("u3")]);
  });

  // draft.5 (#29, B-strict): a second terminal for a closed turn parks, whatever its outcome,
  // except the paused refresh above. Closure follows the fold's turn records (draft.5), so a
  // snapshot that carries the turn with its outcome keeps it closed and a later terminal parks too.
  const T = "T";
  const open = (seq = 0) => ({ type: "turn.start", seq, threadId: "th1", turnId: T });
  const TERM_ROWS: Array<[string, Record<string, unknown>]> = [
    ["turn.done success", { type: "turn.done", turnId: T, outcome: { type: "success" }, finishReason: "stop" }],
    ["turn.done paused", { type: "turn.done", turnId: T, outcome: { type: "paused", asks: [{ askId: "a", kind: "text" }] }, finishReason: "paused" }],
    ["turn.done error", { type: "turn.done", turnId: T, outcome: { type: "error", message: "e" }, finishReason: "other" }],
    ["turn.done rejected", { type: "turn.done", turnId: T, outcome: { type: "rejected", reason: "r" }, finishReason: "stop" }],
    ["turn.error", { type: "turn.error", turnId: T, message: "boom", code: "x" }],
    ["turn.abort", { type: "turn.abort", turnId: T, reason: "stream-truncated" }],
  ];
  const outcomeType = (t: Record<string, unknown>) => t["type"] === "turn.error" ? "error" : t["type"] === "turn.abort" ? "aborted" : (t["outcome"] as { type: string }).type;
  const parks = (evs: AgEvent[], prefix: AgEvent[], label: string) => {
    const r = both(evs);
    expect(r.needsResync, label).toBe(true);
    expect(r.result, label).toEqual(both(prefix).result);
  };
  it("(v-h) a second terminal of another outcome type for a closed turn parks, table-driven over every (first, second) pair, and leaves the fold at the prefix", () => {
    let rows = 0;
    for (const [nx, X] of TERM_ROWS) for (const [ny, Y] of TERM_ROWS) {
      if (outcomeType(X) === outcomeType(Y)) continue;
      const prefix = P([open(), { ...X, seq: 1 }]);
      parks(P([open(), { ...X, seq: 1 }, { ...Y, seq: 2 }]), prefix, `${nx} then ${ny}`);
      rows++;
    }
    expect(rows).toBeGreaterThan(20);
  });
  it("(v-i) a same-type non-paused re-close parks (success/success, error/error, abort/abort), within one invoke and across a seq-0 restart; usage and the error stay the first terminal's", () => {
    const pairs: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ type: "turn.done", turnId: T, outcome: { type: "success" }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 2 } }, { type: "turn.done", turnId: T, outcome: { type: "success" }, finishReason: "stop", usage: { inputTokens: 9, outputTokens: 9 } }],
      [{ type: "turn.error", turnId: T, message: "first", code: "c1" }, { type: "turn.error", turnId: T, message: "second", code: "c2" }],
      [{ type: "turn.abort", turnId: T, reason: "stream-truncated" }, { type: "turn.abort", turnId: T, reason: "cancelled" }],
    ];
    for (const [X, Y] of pairs) {
      const prefix = P([open(), { ...X, seq: 1 }]);
      parks(P([open(), { ...X, seq: 1 }, { ...Y, seq: 2 }]), prefix, `${String(X["type"])} same invoke`);
      parks(P([open(), { ...X, seq: 1 }, { ...Y, seq: 0 }]), prefix, `${String(X["type"])} across a 0-restart`);
    }
  });
  it("(v-j) a paused re-close with no re-sent turn.start parks; the record keeps the first asks", () => {
    const a = { askId: "a", kind: "text" }, b = { askId: "b", kind: "text" };
    const prefix = P([open(), { type: "turn.done", seq: 1, turnId: T, outcome: { type: "paused", asks: [a] }, finishReason: "paused" }]);
    const r = both([...prefix, ...P([{ type: "turn.done", seq: 2, turnId: T, outcome: { type: "paused", asks: [b] }, finishReason: "paused" }])]);
    expect(r.needsResync).toBe(true);
    expect((r.result.turns[0]?.outcome as { asks?: unknown }).asks).toEqual([a]);
  });
  it("(v-k) a turnId-less turn.error or turn.abort with no open turn parks under INV-OWNER (no sole open turn resolves it); the closed turn keeps outcome success", () => {
    const lates: Array<Record<string, unknown>> = [{ type: "turn.error", seq: 2, message: "late", code: "l" }, { type: "turn.abort", seq: 2, reason: "cancelled" }];
    for (const late of lates) {
      const prefix = P([open(), { type: "turn.done", seq: 1, turnId: T, outcome: { type: "success" }, finishReason: "stop" }]);
      const r = both([...prefix, ...P([late])]);
      expect(r.needsResync, String(late["type"])).toBe(true);
      expect(r.result.turns[0]?.outcome).toEqual({ type: "success" });
    }
  });
  it("(v-l) closure follows the records across a messages.snapshot (draft.5): a snapshot carrying T with its paused outcome keeps T closed, so a later turn.done{success} parks; one carrying T without an outcome leaves T open, so it folds", () => {
    const paused = P([open(), { type: "turn.done", seq: 1, turnId: T, outcome: { type: "paused", asks: [{ askId: "a", kind: "text" }] }, finishReason: "paused" }]);
    const rec = both(paused).result.turns[0]!;
    const closedSnap = P([{ type: "messages.snapshot", seq: 2, messages: [], turns: [rec] }]);
    const closed = both([...paused, ...closedSnap, ...P([{ type: "turn.done", seq: 3, turnId: T, outcome: { type: "success" }, finishReason: "stop" }])]);
    expect(closed.needsResync).toBe(true);
    const { outcome: _o, asks: _a, ...openRec } = rec as Record<string, unknown>;
    const openSnap = P([{ type: "messages.snapshot", seq: 2, messages: [], turns: [openRec] }]);
    const reopened = both([...paused, ...openSnap, ...P([{ type: "turn.done", seq: 3, turnId: T, outcome: { type: "success" }, finishReason: "stop" }])]);
    expect(reopened.needsResync).toBe(false);
    expect(reopened.result.turns[0]?.outcome).toEqual({ type: "success" });
  });
  // rc.1 fold rules (§5.0 INV-MSG, INV-BLOCK): a message.start naming an id the fold already holds as
  // a message parks with the fold unchanged — open or sealed, carried by a folded messages.snapshot,
  // adopted by a tool.done, and in a later invoke (the held set spans the fold); an id a folded
  // message.remove removed, or one a snapshot omitted, is not held. A tool.done with more:true for a
  // call whose final result the invoke already landed parks.
  it("(ix) a second message.start naming an open id, or a sealed one, parks with the fold unchanged (rc.1)", () => {
    const again = (seq: number) => P([{ type: "message.start", seq, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" }]);
    parksUnchanged(S, again(8));
    parksUnchanged([...S, ...END], again(9));
  });
  it("(x) a later invoke's message.start naming an id the fold holds parks (the held set spans the fold); a fresh id in that invoke folds", () => {
    const T2 = P([{ type: "turn.start", seq: 0, threadId: "th1", turnId: "t2" }]);
    const m = (id: string) => P([{ type: "message.start", seq: 1, id, role: "assistant", turnId: "t2", threadId: "th1" }]);
    parksUnchanged([...S, ...END, ...DONE, ...T2], m("m1"));
    const fresh = both([...S, ...END, ...DONE, ...T2, ...m("m2")]);
    expect(fresh.needsResync).toBe(false);
    expect(fresh.result.messages.map((x) => x.id)).toEqual(["m1", "m2"]);
  });
  it("(xi) an id carried by a folded messages.snapshot, and one adopted by a tool.done.messageId, park when a message.start names it", () => {
    const snap = P([{ type: "messages.snapshot", seq: 0, messages: [{ id: "ms", role: "assistant", content: [{ type: "text", text: "s" }], turnId: "t1", threadId: "th1" }], turns: [{ turnId: "t1", threadId: "th1" }] }]);
    parksUnchanged(snap, P([{ type: "message.start", seq: 1, id: "ms", role: "assistant", turnId: "t1", threadId: "th1" }]));
    const adopted = P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "calc", turnId: "t1", messageId: "m1" },
      { type: "tool.args.assembled", seq: 3, toolCallId: "c1", input: {} },
      { type: "tool.done", seq: 4, toolCallId: "c1", messageId: "mt", turnId: "t1", content: [{ type: "text", text: "r" }], outcome: "ok" },
    ]);
    expect(both(adopted).result.messages.some((m) => m.id === "mt")).toBe(true); // the adoption minted mt (non-vacuity)
    parksUnchanged(adopted, P([{ type: "message.start", seq: 5, id: "mt", role: "assistant", turnId: "t1", threadId: "th1" }]));
  });
  it("(xii) an id a folded message.remove removed, or one a messages.snapshot omitted, is not held — a message.start naming it folds", () => {
    const removed = both([...S, ...END, ...P([{ type: "message.remove", seq: 9, id: "m1" }, { type: "message.start", seq: 10, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" }])]);
    expect(removed.needsResync).toBe(false);
    expect(removed.result.messages.filter((m) => m.id === "m1")).toHaveLength(1);
    expect(removed.result.messages.find((m) => m.id === "m1")?.content).toEqual([]);
    const released = both([...S, ...END, ...P([{ type: "messages.snapshot", seq: 9, messages: [] }, { type: "message.start", seq: 10, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" }])]);
    expect(released.needsResync).toBe(false);
    expect(released.result.messages.map((m) => m.id)).toEqual(["m1"]);
  });
  it("(xiii) a tool.done with more:true for a call whose final result the invoke already landed parks with the fold unchanged (rc.1); a preliminary then the final folds", () => {
    const open = [
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "calc", turnId: "t1", threadId: "th1" },
      { type: "tool.args.assembled", seq: 3, toolCallId: "c1", input: { x: 1 } },
    ];
    const prelim = (seq: number) => ({ type: "tool.done", seq, toolCallId: "c1", content: [{ type: "text", text: "p" }], outcome: "ok", more: true });
    const final = (seq: number) => ({ type: "tool.done", seq, toolCallId: "c1", content: [{ type: "text", text: "f" }], outcome: "ok" });
    const results = (r: ReturnType<typeof reduce>) => JSON.stringify(r.result.messages).match(/"tool-result"/g) ?? [];
    parksUnchanged(P([...open, final(4)]), P([prelim(5)]));
    const ordered = both(P([...open, prelim(4), final(5)]));
    expect(ordered.needsResync).toBe(false);
    expect(results(ordered).length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(ordered.result.messages)).toContain('"text":"f"');
    // A cross-invoke more:true is not a reducer case this version defines: INV-XINV binds the
    // normalizer to emit a cross-invoke result without more:true, and the §5 tool.done row lands a
    // later invoke's result only through its own pairing and adoption rules.
  });

  it("(producers) on every replay golden no message.start follows the terminal of the turn it names, or a messages.snapshot carrying that turn with an outcome; on every committed resume pair no turn or message id of one invoke recurs in the other, and the pair folds without a resync", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const TERMINALS = new Set(["turn.done", "turn.error", "turn.abort"]);
    const bad: string[] = [];
    let pairs = 0;
    const load = (dir: string, fw: string) => JSON.parse(readFileSync(new URL(`${dir}/${fw}.agjson.json`, corpus), "utf8")) as Array<Record<string, unknown>>;
    const dirs = readdirSync(corpus).sort();
    for (const dir of dirs) {
      // every framework directory's golden, read from disk (no hardcoded framework list)
      const fws = readdirSync(new URL(`${dir}/`, corpus)).filter((f) => f.endsWith(".agjson.json")).map((f) => f.slice(0, -".agjson.json".length)).sort();
      for (const fw of fws) {
        const evs = load(dir, fw);
        const closed = new Set<unknown>();
        const only = evs.filter((e) => e["type"] === "turn.start").map((e) => e["turnId"]);
        const terminalsPer = new Map<unknown, number>();
        for (const e of evs) {
          if (TERMINALS.has(e["type"] as string)) {
            closed.add(e["turnId"]);
            terminalsPer.set(e["turnId"], (terminalsPer.get(e["turnId"]) ?? 0) + 1);
          }
          // draft.5: a snapshot that carries a turn with an outcome closes it for the producer rule too
          if (e["type"] === "messages.snapshot" && Array.isArray(e["turns"])) {
            for (const t of e["turns"] as Array<Record<string, unknown>>) if (t["outcome"] !== undefined) closed.add(t["turnId"]);
          }
          if (e["type"] === "message.start") {
            const tid = e["turnId"] ?? (only.length === 1 ? only[0] : undefined);
            if (closed.has(tid)) bad.push(`${dir}/${fw}: message.start ${String(e["id"])} after ${String(tid)}'s terminal`);
          }
        }
        for (const [tid, n] of terminalsPer) if (n > 1) bad.push(`${dir}/${fw}: ${String(tid)} carries ${n} terminals`);
        const m = /^(.*)-resume-[^/]+$/.exec(dir);
        if (!m || !existsSync(new URL(`${m[1]}/${fw}.agjson.json`, corpus))) continue;
        pairs++;
        const first = load(m[1] as string, fw), second = evs;
        const ids = (xs: Array<Record<string, unknown>>) => new Set(xs.flatMap((e) => [e["type"] === "turn.start" ? e["turnId"] : undefined, e["type"] === "message.start" ? `m:${String(e["id"])}` : undefined]).filter((x) => x !== undefined));
        const a = ids(first), b = ids(second);
        for (const x of b) if (a.has(x)) bad.push(`${dir}/${fw}: ${String(x)} recurs from ${m[1]}`);
        const r = new Reducer();
        for (const e of [...first, ...second]) r.push(AgEvent.parse(e));
        if (r.needsResync) bad.push(`${dir}/${fw}: the pair parks`);
      }
    }
    expect(bad).toEqual([]);
    expect(pairs).toBeGreaterThanOrEqual(5);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.28 — Host-appended events (draft.4; §8.0 host obligation 5).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.28 — host-appended events (draft.4): every replay golden + a host-appended paused hitl.ask turn from lastSeq+1 folds cleanly", () => {
  it("every corpus/*/*.agjson.json golden, followed by turn.start → hitl.ask → turn.done{paused} numbered from its last seq + 1, folds with needsResync false and the appended turn in turns", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const bad: string[] = [];
    let files = 0;
    for (const dir of readdirSync(corpus)) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${dir}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        files++;
        const golden = JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>;
        const last = Math.max(...golden.map((e) => (typeof e["seq"] === "number" ? (e["seq"] as number) : -1)));
        const threadId = (golden.find((e) => e["type"] === "turn.start")?.["threadId"] as string | undefined) ?? "th_host"; // a golden's own root is a facet placeholder: the corpus is captured with no host thread (SPEC §1.2)
        const turnId = `turn_host_${dir}`;
        const appended = [
          { type: "turn.start", seq: last + 1, threadId, turnId },
          { type: "hitl.ask", seq: last + 2, askId: "consent_1", kind: "approval", turnId, message: "Allow?" },
          { type: "turn.done", seq: last + 3, turnId, outcome: { type: "paused", asks: [{ askId: "consent_1", kind: "approval" }] }, finishReason: "paused" },
        ];
        const r = reduce(ingestAgEvents([...golden, ...appended] as unknown as JsonValue[]));
        if (r.needsResync || !r.result.turns.some((t) => t.turnId === turnId)) bad.push(`${dir}/${fw}`);
      }
    }
    expect(files).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});

describe("§10.29 — forward-compatible records and inputs (draft.4; §0.2 stored records and inputs)", () => {
  // Splice each report's raw back at its (last) index: the §0.2 reconstruction requirement.
  const reinsert = (value: unknown[], reports: AgRecordReport[]): unknown[] => {
    const out = [...value];
    for (const r of [...reports].sort((x, y) => (x.path.at(-1) as number) - (y.path.at(-1) as number))) out.splice(r.path.at(-1) as number, 0, r.raw);
    return out;
  };
  const T1 = { type: "text", text: "a", zzKey: "k" };
  const U = { type: "zz" };
  const T3 = { type: "text", text: "r" };
  const TR = { type: "tool-result", toolCallId: "c1", outcome: "error", content: [T3, { type: "zz" }] };
  const T2 = { type: "text", text: "b" };
  const M = { id: "m", role: "assistant", zzTop: 1, usage: { inputTokens: 10, outputTokens: 5, zzCounter: 3 }, content: [T1, U, TR, T2] };

  it("(a1-a4) the stored message reads as content [T1, TR', T2], TR' being TR with content [T3] and every other member intact, with unknown fields intact, exactly two reports (U at [content,1], the unknown block at [content,2,content,1]), inserting them in the order reported reproduces it, and the input is not mutated", () => {
    const input = structuredClone(M);
    const before = structuredClone(M);
    const r = readStoredAgMessage(input);
    const v = r.value as unknown as Record<string, unknown>;
    expect(isDeepStrictEqual(v["content"], [T1, { ...TR, content: [T3] }, T2])).toBe(true);
    expect(v["zzTop"]).toBe(1);
    expect((v["usage"] as Record<string, unknown>)["zzCounter"]).toBe(3);
    expect(r.reports).toEqual([
      { path: ["content", 1], ignoredType: "zz", raw: U },
      { path: ["content", 2, "content", 1], ignoredType: "zz", raw: { type: "zz" } },
    ]);
    // Each report goes back at its own path, in the order reported.
    const back = structuredClone(v) as Record<string, unknown>;
    for (const report of r.reports) {
      let at: unknown = back;
      for (const key of report.path.slice(0, -1)) at = (at as Record<string | number, unknown>)[key];
      (at as unknown[]).splice(report.path.at(-1) as number, 0, report.raw);
    }
    expect(isDeepStrictEqual(back, before)).toBe(true);
    expect(isDeepStrictEqual(input, before)).toBe(true);
  });

  it("(a1-a4, the result's own member) the same record with the tool-result's outcome set to an undefined value reads with content [T1, T2] and reports the tool-result whole at [content,2]", () => {
    const bad = { ...TR, outcome: "zz" };
    const r = readStoredAgMessage({ ...structuredClone(M), content: [T1, U, bad, T2] });
    const v = r.value as unknown as Record<string, unknown>;
    expect(isDeepStrictEqual(v["content"], [T1, T2])).toBe(true);
    expect(r.reports).toEqual([
      { path: ["content", 1], ignoredType: "zz", raw: U },
      { path: ["content", 2], ignoredType: "tool-result", raw: bad },
    ]);
  });

  it("(a5) memory records: [R1, R2 scope 'zz', R3] reads as [R1, R3] with unknown fields intact and one report at [1]; reinsertion reproduces the array", () => {
    const R1 = { scope: "thread", key: "k1", value: { a: 1 }, zz: "keep" };
    const R2 = { scope: "zz", key: "k2", value: 2 };
    const R3 = { scope: "user", value: null, zzNested: { q: [1] } };
    const r = readStoredAgMemoryRecords([R1, R2, R3]);
    expect(isDeepStrictEqual(r.value, [R1, R3])).toBe(true);
    expect(r.reports).toEqual([{ path: [1], raw: R2 }]);
    expect(isDeepStrictEqual(reinsert(r.value as unknown[], r.reports), [R1, R2, R3])).toBe(true);
  });

  it("(a6) an object that is not a stored message (no id/role, or role 'zz') is not materialized and is reported whole", () => {
    for (const raw of [{ kind: "text", text: "x" }, { id: "m2", role: "zz", content: [] }]) {
      const r = readStoredAgMessage(raw);
      expect(r.value).toBeUndefined();
      expect(r.reports).toHaveLength(1);
      expect(isDeepStrictEqual(r.reports[0]!.raw, raw)).toBe(true);
    }
  });

  it("(a7) an own __proto__ key at any depth never becomes a prototype of a returned object", () => {
    const raw = JSON.parse('{"__proto__":{"polluted":1},"id":"m3","role":"assistant","content":[{"type":"text","text":"t","__proto__":{"polluted":2}}]}') as unknown;
    const r = readStoredAgMessage(raw);
    const walk = (o: unknown): boolean => {
      if (o === null || typeof o !== "object") return true;
      if (!Array.isArray(o) && Object.getPrototypeOf(o) !== Object.prototype) return false;
      return Object.values(o as Record<string, unknown>).every(walk);
    };
    expect(r.value).toBeDefined();
    expect(walk(r.value)).toBe(true);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  it("(a8) every message folded from the recorded corpus reads back deep-equal with zero reports", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    let messages = 0;
    const bad: string[] = [];
    for (const dir of readdirSync(corpus)) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${dir}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        const golden = JSON.parse(readFileSync(f, "utf8")) as JsonValue[];
        const folded = JSON.parse(JSON.stringify(reduce(ingestAgEvents(golden)).result.messages)) as unknown[];
        const r = readStoredAgMessages(folded);
        messages += folded.length;
        if (r.reports.length > 0 || !isDeepStrictEqual(r.value, folded)) bad.push(`${dir}/${fw}`);
      }
    }
    expect(messages).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  const ENV = { protocol: "agjson", version: AGJSON_VERSION, threadId: "th", turnId: "t" };
  // A send that carries answers names the input they are for.
  const SEND = { ...ENV, kind: "send", inputId: "in-2", forInputId: "in-1" };
  const start = (extra: Record<string, unknown>) => ({ ...ENV, kind: "start", messages: [], ...extra });
  const reject = (raw: unknown) => {
    const r = checkAgInput(raw);
    return r.ok ? { ok: true } : { code: r.code, path: r.path };
  };

  it("(b1-b4) an undefined closed-set value rejects the whole input with unknown-value at its path", () => {
    expect(reject({ ...SEND, answers: [{ askId: "a", status: "resolved" }, { askId: "b", status: "zz" }] })).toEqual({ code: "unknown-value", path: ["answers", 1, "status"] });
    expect(reject({ ...ENV, kind: "zz" })).toEqual({ code: "unknown-value", path: ["kind"] });
    expect(reject(start({ run: { reasoning: { mode: "zz" } } }))).toEqual({ code: "unknown-value", path: ["run", "reasoning", "mode"] }); // effort is an open string since draft.8
    expect(reject(start({ messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "hi" }, { type: "zz" }] }] }))).toEqual({ code: "unknown-value", path: ["messages", 0, "content", 1, "type"] });
  });

  it("(b5-b7) a missing value or a value of the wrong JSON type is malformed", () => {
    expect(reject({ ...ENV, kind: 9 }).code).toBe("malformed");
    expect(reject({ ...SEND, answers: [{ askId: "a" }] })).toEqual({ code: "malformed", path: ["answers", 0, "status"] });
    expect(reject(start({ capabilities: { hitl: { grantModes: {} } } }))).toEqual({ code: "malformed", path: ["capabilities", "hitl", "grantModes"] });
    // draft.4 §3/§6: viewMessageTurns is a boolean; an MCP-shaped modalities object where it belongs is malformed at the member
    expect(reject(start({ capabilities: { uiResources: { viewMessageTurns: { text: {} } } } }))).toEqual({ code: "malformed", path: ["capabilities", "uiResources", "viewMessageTurns"] });
  });
  it("(b8) any same-major prerelease tag is accepted; a different major is rejected whatever its tag; a missing version is malformed", () => {
    for (const version of ["1.0.0-rc.1", "1.0.0-beta.1", "1.0.0-draft.2", "1.0.0"]) {
      expect(reject(start({ version })), version).toEqual({ ok: true });
      expect(AgInput.safeParse(start({ version })).success, `schema: ${version}`).toBe(true);
    }
    expect(reject(start({ version: "2.0.0-rc.1" }))).toEqual({ code: "major-mismatch", path: ["version"] });
    expect(AgInput.safeParse(start({ version: "2.0.0-rc.1" })).success).toBe(false);
    const noVersion = start({}) as Record<string, unknown>;
    delete noVersion["version"];
    expect(reject(noVersion)).toEqual({ code: "malformed", path: ["version"] });
  });

  it("(b19) a set §12 classes OPEN STRING: an undocumented effort is accepted and the checked input carries it unchanged; a non-string effort is malformed; the closed neighbour (mode) still rejects with unknown-value", () => {
    const passed = checkAgInput(start({ run: { reasoning: { mode: "enabled", effort: "xhigh" } } }));
    expect(passed.ok).toBe(true);
    expect(passed.ok ? (JSON.parse(JSON.stringify(passed.input)) as { run: { reasoning: { effort: string } } }).run.reasoning.effort : undefined).toBe("xhigh");
    expect(reject(start({ run: { reasoning: { mode: "enabled", effort: 3 } } }))).toEqual({ code: "malformed", path: ["run", "reasoning", "effort"] });
    expect(reject(start({ run: { reasoning: { mode: "zz", effort: "xhigh" } } }))).toEqual({ code: "unknown-value", path: ["run", "reasoning", "mode"] });
  });

  it("(b18) an open-string field: case is carried unchanged, a JSON null is malformed, and an absent effort is unset", () => {
    expect(reject(start({ run: { reasoning: { mode: "enabled", effort: null } } }))).toEqual({ code: "malformed", path: ["run", "reasoning", "effort"] });
    const absent = checkAgInput(start({ run: { reasoning: { mode: "enabled" } } }));
    expect(absent.ok).toBe(true);
    expect(absent.ok ? "effort" in (absent.input as unknown as { run: { reasoning: Record<string, unknown> } }).run.reasoning : undefined).toBe(false);
    const upper = checkAgInput(start({ run: { reasoning: { mode: "enabled", effort: "HIGH" } } }));
    expect(upper.ok).toBe(true);
    expect(upper.ok ? (upper.input as unknown as { run: { reasoning: { effort: string } } }).run.reasoning.effort : undefined).toBe("HIGH");
  });

  it("(b8) a different major version is major-mismatch", () => {
    expect(reject({ ...ENV, version: "2.0.0", kind: "start", messages: [] })).toEqual({ code: "major-mismatch", path: ["version"] });
  });

  it("(b11-b17) one class and one path per input: protocol first, then version, then the rest; malformed beats unknown-value; envelope members are judged whatever the kind", () => {
    // b11: a protocol other than "agjson" is malformed, judged first
    expect(reject(start({ protocol: "foo" }))).toEqual({ code: "malformed", path: ["protocol"] });
    expect(reject({ ...ENV, protocol: "foo", kind: "zz" })).toEqual({ code: "malformed", path: ["protocol"] });
    expect(reject({ ...ENV, protocol: "foo", version: "2.0.0", kind: "start", messages: [] })).toEqual({ code: "malformed", path: ["protocol"] });
    // b12: a different major is major-mismatch at version
    expect(reject({ ...ENV, version: "2.0.0", kind: "start", messages: [] })).toEqual({ code: "major-mismatch", path: ["version"] });
    // b13/b14: an envelope member is judged whatever the kind; a member only an undefined kind would select is not
    expect(reject({ ...ENV, kind: "zz", threadId: 5 })).toEqual({ code: "malformed", path: ["threadId"] });
    expect(reject({ ...ENV, kind: "zz", messages: 5 })).toEqual({ code: "unknown-value", path: ["kind"] });
    // b15: malformed beats unknown-value, in either element order
    expect(reject(start({ messages: [{ id: "u1", role: "user", content: [{ type: "zz", text: 5 }, { type: "text" }] }] }))).toEqual({ code: "malformed", path: ["messages", 0, "content", 1, "text"] });
    expect(reject(start({ messages: [{ id: "u1", role: "user", content: [{ type: "text" }, { type: "zz", text: 5 }] }] }))).toEqual({ code: "malformed", path: ["messages", 0, "content", 0, "text"] });
    // b16: an undefined value in a frozen closed set is still unknown-value
    expect(reject(start({ messages: [{ id: "u1", role: "zz", content: [] }] }))).toEqual({ code: "unknown-value", path: ["messages", 0, "role"] });
    // b17: a wrong JSON type inside an MCP Apps view interaction is malformed at its own member. No kind of input of
    // this revision carries one: it rides a `resume` of the revision before, which a receiver that serves it judges
    // by that revision's schema.
    const earlier = { ...ENV, version: "1.0.0-rc.9", kind: "resume", uiActions: [{ surfaceId: "s1", surface: "mcp-app", method: "ui/open-link", params: { url: 5 } }] };
    const r17 = checkAgInput(earlier, { serves: ["1.0.0-rc.9"] });
    expect(reject(earlier)).toEqual({ code: "unknown-value", path: ["kind"] }); // a receiver that does not serve it
    expect(r17.ok).toBe(false);
    if (!r17.ok) {
      expect(r17.code).toBe("malformed");
      expect(r17.path.slice(0, 3)).toEqual(["uiActions", 0, "params"]);
    }
  });

  it("(b9-b10) unknown fields on an answer and in capabilities (top-level and nested) are accepted and returned intact", () => {
    const answered = { ...SEND, answers: [{ askId: "a", status: "resolved", zzExtra: { k: 1 } }] };
    const r1 = checkAgInput(structuredClone(answered));
    expect(r1.ok && isDeepStrictEqual(r1.input, answered)).toBe(true);
    const caps = start({ capabilities: { zzTop: true, hitl: { ask: true, zzNested: [1] } } });
    const r2 = checkAgInput(structuredClone(caps));
    expect(r2.ok && isDeepStrictEqual(r2.input, caps)).toBe(true);
    // draft.4 §3/§6: the viewMessageTurns flag, a known sibling and an unknown sibling all round-trip intact
    const view = start({ capabilities: { uiResources: { htmlResources: true, viewMessageTurns: true, zzFuture: 1 } } });
    const r3 = checkAgInput(structuredClone(view));
    expect(r3.ok && isDeepStrictEqual(r3.input, view)).toBe(true);
  });
});

describe("§10.30 — no credential material in authentication requests (draft.4; §8.0 item 28(a))", () => {
  it("(adk) the engine-built OAuth2 credential request: no seeded secret reaches any event or the fold, raw or JSON-escaped; state and nonce appear only inside the byte-equal ADK-issued authorization URI", () => {
    const natives = JSON.parse(readFileSync(new URL("../fixtures/adk-pause/plain-credential-authuri.native.json", import.meta.url), "utf8")) as JsonValue[];
    const nativeText = JSON.stringify(natives);
    const authUri = /"authUri":"([^"]+)"/.exec(nativeText)?.[1];
    expect(authUri).toBeDefined();
    // Every seeded value except the non-secret client id; the nonce is allowed only inside the URI.
    const seeds = [...new Set(nativeText.match(/SEED_[A-Za-z0-9_]+/g) ?? [])].filter((s) => s !== "SEED_client_id");
    expect(seeds).toContain("SEED_nonce");
    expect(seeds.length).toBeGreaterThan(4);
    const n = createAdkNormalizer();
    const out: AgEvent[] = [];
    for (const f of natives) out.push(...n.push(f as unknown as AdkEvent));
    out.push(...n.flush());
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
    const r = reduce(out);
    expect(r.needsResync).toBe(false);
    const leaks: string[] = [];
    for (const x of [...out, r.result] as unknown[]) {
      const outsideUri = JSON.stringify(x).split(authUri as string).join("");
      for (const s of seeds) if (outsideUri.includes(s)) leaks.push(s);
    }
    expect(leaks).toEqual([]);
    // The authorization URI the user must open is carried as the framework issued it.
    expect(out.some((e) => JSON.stringify(e).includes(authUri as string))).toBe(true);
  });
});

describe("§10.32 — credential material off provider-raw carries (draft.4; §8.0 item 28(c))", () => {
  const event = (parts: AdkPart[], extra: Record<string, unknown> = {}): AdkEvent =>
    ({ content: { role: "model", parts }, invocationId: "inv_10_32", turnComplete: true, finishReason: "STOP", ...extra }) as unknown as AdkEvent;
  // A typed ADK auth configuration whose API-key, OAuth2 and service-account credentials, in both spellings, hold distinct secret leaves.
  const typed = {
    authScheme: { type: "apiKey", in: "header", name: "X-Key" },
    rawAuthCredential: { authType: "apiKey", apiKey: "SECRET_api_key" },
    exchangedAuthCredential: { authType: "oauth2", oauth2: { clientId: "client-1", clientSecret: "SECRET_client_secret", accessToken: "SECRET_access", refreshToken: "SECRET_refresh" } },
    serviceAccount: { auth_type: "serviceAccount", service_account: { serviceAccountCredential: { private_key: "SECRET_private_key", client_email: "sa@example.test" } } },
    snake: { auth_type: "apiKey", api_key: "SECRET_snake_key" },
    credentialKey: "fetch-key",
  };
  const untyped = { parts: [{ functionResponse: { id: "fetch-key", name: "adk_request_credential", response: { token: "SECRET_untyped" } } }] };
  const drive = (natives: AdkEvent[]): AgEvent[] => {
    const n = createAdkNormalizer(); // one Normalizer per invoke (§8.0 obligation 3)
    const out: AgEvent[] = [];
    for (const f of natives) expect(() => out.push(...n.push(f))).not.toThrow();
    out.push(...n.flush());
    for (const e of out) expect(() => AgEvent.parse(e), JSON.stringify(e).slice(0, 120)).not.toThrow();
    return out;
  };
  const rawCarry = (out: AgEvent[], member: string): Record<string, unknown> | undefined => {
    for (const e of out) {
      if (e.type !== "content.block") continue;
      const b = (e as unknown as { block: { type: string; raw?: Record<string, unknown> } }).block;
      if (b.type === "provider-raw" && b.raw && Object.hasOwn(b.raw, member)) return b.raw;
    }
    return undefined;
  };
  const noSecret = (label: string, out: AgEvent[]): void => {
    expect(JSON.stringify(out).includes("SECRET_"), `${label}: a secret leaf reached an event`).toBe(false);
    const byBlock = new Map<string, string>();
    for (const e of out) if (e.type === "text.delta") { const k = e.id ?? ""; byBlock.set(k, (byBlock.get(k) ?? "") + (e.delta ?? "")); }
    for (const [id, text] of byBlock) expect(text.includes("SECRET_"), `${label}: text block ${id}`).toBe(false);
    expect(reduce(out).needsResync, label).toBe(false);
  };
  const vectors: [string, AdkEvent, (out: AgEvent[]) => void][] = [
    ["agentState.input", event([{ text: "done" }], { actions: { agentState: { input: typed } } }), (out) => {
      const input = (rawCarry(out, "agentState")?.["agentState"] as { input?: Record<string, unknown> } | undefined)?.input;
      expect(input?.["authScheme"]).toEqual(typed.authScheme);
      expect(input?.["credentialKey"]).toBe("fetch-key");
      expect((input?.["rawAuthCredential"] as Record<string, unknown> | undefined)?.["authType"]).toBe("apiKey");
    }],
    ["output + rendering", event([{ text: JSON.stringify(typed) }], { output: typed }), (out) => {
      expect(out.some((e) => e.type === "text.start")).toBe(false);
      expect((rawCarry(out, "output")?.["output"] as Record<string, unknown> | undefined)?.["credentialKey"]).toBe("fetch-key");
    }],
    ["output.result + rendering", event([{ text: JSON.stringify({ result: typed, step: 2 }) }], { output: { result: typed, step: 2 } }), (out) => {
      expect(out.some((e) => e.type === "text.start")).toBe(false);
      expect((rawCarry(out, "output")?.["output"] as Record<string, unknown> | undefined)?.["step"]).toBe(2);
    }],
    ["customMetadata", event([{ text: "done" }], { customMetadata: { k: typed, other: "kept" } }), (out) => {
      expect((rawCarry(out, "customMetadata")?.["customMetadata"] as Record<string, unknown> | undefined)?.["other"]).toBe("kept");
    }],
    ["named response in agentState.input", event([{ text: "done" }], { actions: { agentState: { input: untyped } } }), (out) => {
      const input = (rawCarry(out, "agentState")?.["agentState"] as { input?: { parts?: { functionResponse?: Record<string, unknown> }[] } } | undefined)?.input;
      const fr = input?.parts?.[0]?.functionResponse;
      expect(fr?.["id"]).toBe("fetch-key");
      expect(fr?.["name"]).toBe("adk_request_credential");
    }],
  ];
  for (const [label, native, check] of vectors) {
    it(`(adk) ${label}: no secret leaf on the wire or in any text block; non-secret members carried; strict parse; no throw; no resync`, () => {
      const out = drive([native]);
      noSecret(label, out);
      check(out);
    });
  }
  it("(adk) a dropped rendering leaves the same event types as the native with that part removed (twin run)", () => {
    for (const output of [typed, { result: typed, step: 2 }]) {
      const withPart = drive([event([{ text: JSON.stringify(output) }], { output })]).map((e) => e.type);
      const without = drive([event([], { output })]).map((e) => e.type);
      expect(withPart).toEqual(without);
    }
  });
});

describe("§10.33 — ext segment reservation (draft.4; §12)", () => {
  const spec = readFileSync(new URL("../../../SPEC.md", import.meta.url), "utf8");
  const reservedLine = /Reserved segments \([^)]*\):([^.]*)\./.exec(spec)?.[1] ?? "";
  const reserved = new Set([...reservedLine.matchAll(/`([a-z0-9_-]+)`/g)].map((m) => m[1] as string));
  // Types this specification names in full under a reserved segment (the item's carve-out).
  const specNamed = new Set([...spec.matchAll(/`(ext\.[a-z0-9_-]+\.[a-z0-9_.-]+)`/g)].map((m) => m[1] as string));
  it("(reference) every ext.<vendor> segment the reference SDK's packages name or emit is on §12's reserved list", () => {
    expect(reserved.has("agjson")).toBe(true);
    const emitted = new Set<string>();
    const pkgs = new URL("../../", import.meta.url);
    for (const p of ["core", "claude-agent-sdk", "openai-agents", "google-adk", "vercel-ai", "pi"]) {
      const dir = new URL(`${p}/src/`, pkgs);
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
        const src = readFileSync(new URL(f, dir), "utf8");
        for (const m of src.matchAll(/["`]ext\.([a-z0-9_-]+)\./g)) emitted.add(m[1] as string);
        for (const m of src.matchAll(/emitExt\(\s*"([a-z0-9_-]+)"/g)) emitted.add(m[1] as string);
        for (const m of src.matchAll(/EXT_VENDOR\s*=\s*"([a-z0-9_-]+)"/g)) emitted.add(m[1] as string);
      }
    }
    const corpus = new URL("../corpus/", import.meta.url);
    for (const d of readdirSync(corpus)) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${d}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        for (const e of JSON.parse(readFileSync(f, "utf8")) as Array<{ type?: unknown }>) {
          const m = typeof e.type === "string" ? /^ext\.([^.]+)\./.exec(e.type) : null;
          if (m) emitted.add(m[1] as string);
        }
      }
    }
    expect(emitted.size).toBeGreaterThan(3);
    expect([...emitted].filter((s) => !reserved.has(s))).toEqual([]);
    expect(emitted.has("silverprotocol")).toBe(true);
  });
  it("(third-party) a reserved segment collides unless the whole type is one this specification names", () => {
    const collides = (type: string): boolean => {
      const seg = /^ext\.([^.]+)\./.exec(type)?.[1];
      return seg !== undefined && reserved.has(seg) && !specNamed.has(type);
    };
    expect(specNamed.has("ext.anthropic.frame")).toBe(true);
    expect(specNamed.has("ext.langgraph.custom")).toBe(true);
    expect(collides("ext.anthropic.frame")).toBe(false);
    expect(collides("ext.langgraph.custom")).toBe(false);
    expect(collides("ext.anthropic.mything")).toBe(true);
    expect(collides("ext.vercel.foo")).toBe(true);
    expect(collides("ext.agjson.ignored")).toBe(false);
    expect(collides("ext.acme.frame")).toBe(false);
    // The reference SDK's own segment (rc.8): reserved, and this specification names no type under it.
    expect(reserved.has("silverprotocol")).toBe(true);
    expect(collides("ext.silverprotocol.foo")).toBe(true);
    expect(collides("ext.silverprotocol.frame")).toBe(true);
    expect([...specNamed].filter((t) => t.startsWith("ext.silverprotocol."))).toEqual([]);
  });
});

describe("§10.34 — partial-frame carry (draft.4; §8 item 22)", () => {
  it("(scan) no replay golden carries an ext.anthropic.frame whose frame is a result frame, an assistant frame, a permission_denied notice, or a user frame whose every content block is a tool_result", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const bad: string[] = [];
    let frames = 0;
    for (const d of readdirSync(corpus)) {
      const f = new URL(`${d}/claude.agjson.json`, corpus);
      if (!existsSync(f)) continue;
      for (const e of JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>) {
        if (e["type"] !== "ext.anthropic.frame") continue;
        frames++;
        const fr = (e["frame"] ?? {}) as Record<string, unknown>;
        const content = ((fr["message"] as Record<string, unknown> | undefined)?.["content"] ?? []) as Array<{ type?: unknown }>;
        const homeOnly =
          fr["type"] === "result" ||
          fr["type"] === "assistant" ||
          (fr["type"] === "system" && fr["subtype"] === "permission_denied") ||
          (fr["type"] === "user" && Array.isArray(content) && content.length > 0 && content.every((b) => b.type === "tool_result"));
        if (homeOnly) bad.push(`${d}@${String(e["seq"])}`);
      }
    }
    expect(frames).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});

describe("§10.35 — sealed-message finalizers and merges (draft.4; §5.0 INV-MSG)", () => {
  const head = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
  ];
  const cases: Array<{ name: string; opener: Record<string, unknown>; finalizer: Record<string, unknown> }> = [
    { name: "text.end", opener: { type: "text.start", id: "b1", turnId: "t1" }, finalizer: { type: "text.end", id: "b1" } },
    { name: "reasoning.end", opener: { type: "reasoning.start", id: "r1", turnId: "t1" }, finalizer: { type: "reasoning.end", id: "r1" } },
    { name: "reasoning.opaque", opener: { type: "reasoning.start", id: "r1", turnId: "t1" }, finalizer: { type: "reasoning.opaque", id: "r1", kind: "signature", value: "sig" } },
    { name: "tool.args.assembled", opener: { type: "tool.start", toolCallId: "c1", name: "echo", turnId: "t1" }, finalizer: { type: "tool.args.assembled", toolCallId: "c1", input: {} } },
  ];
  const parse = (evs: Record<string, unknown>[]): AgEvent[] => evs.map((e, i) => AgEvent.parse({ ...e, seq: i }));
  const done = { type: "turn.done", turnId: "t1", outcome: { type: "success" }, finishReason: "stop" };
  for (const c of cases) {
    it(`${c.name} into a sealed message parks and leaves the fold equal to the fold before it; before message.end it folds normally`, () => {
      const before = parse([...head, c.opener, { type: "message.end", id: "m1" }]);
      const after = parse([...head, c.opener, { type: "message.end", id: "m1" }, c.finalizer]);
      const r = reduce(after);
      expect(r.needsResync).toBe(true);
      expect(JSON.stringify(r.result)).toBe(JSON.stringify(reduce(before).result));
      expect(reduce(parse([...head, c.opener, c.finalizer, { type: "message.end", id: "m1" }])).needsResync).toBe(false);
    });
    it(`${c.name} into a message of a closed turn parks; before the turn's terminal it folds normally`, () => {
      const before = parse([...head, c.opener, done]);
      const after = parse([...head, c.opener, done, c.finalizer]);
      const r = reduce(after);
      expect(r.needsResync).toBe(true);
      expect(JSON.stringify(r.result)).toBe(JSON.stringify(reduce(before).result));
      expect(reduce(parse([...head, c.opener, c.finalizer, done])).needsResync).toBe(false);
    });
  }
  it("message.metadata and turn.done{messageId, messageMetadata} naming a sealed message merge onto it without parking", () => {
    const sealed = [...head, { type: "text.start", id: "b1", turnId: "t1" }, { type: "text.delta", id: "b1", delta: "hi" }, { type: "text.end", id: "b1" }, { type: "message.end", id: "m1" }];
    const r1 = reduce(parse([...sealed, { type: "message.metadata", messageId: "m1", metadata: { k: "v" } }]));
    expect(r1.needsResync).toBe(false);
    expect(JSON.stringify(r1.result.messages.find((m) => m.id === "m1"))).toContain("\"k\":\"v\"");
    const r2 = reduce(parse([...sealed, { ...done, messageId: "m1", messageMetadata: { usage: 3 } }]));
    expect(r2.needsResync).toBe(false);
    expect(JSON.stringify(r2.result.messages.find((m) => m.id === "m1"))).toContain("\"usage\":3");
  });
  // draft.5 (§5 turn.done row, §13.10): turn.done.messageMetadata replaces the named message's messageMetadata WHOLE;
  // the message.metadata event merges per key into a different field. Both reducers (INV-FOLD).
  const both = (evs: Record<string, unknown>[]) => {
    const parsed = evs.map((e) => AgEvent.parse(e));
    const live = new Reducer();
    for (const e of parsed) live.push(e);
    const batch = reduce(parsed);
    expect(live.needsResync).toBe(batch.needsResync);
    expect(live.result()).toEqual(batch.result);
    return batch;
  };
  it("(whole-bag) a message restored holding messageMetadata {a:1} takes turn.done{messageId, messageMetadata:{b:2}} as {b:2}; its per-key metadata is untouched", () => {
    const r = both([
      { type: "messages.snapshot", seq: 0, messages: [{ id: "m", role: "assistant", content: [], turnId: "T", threadId: "th", messageMetadata: { a: 1 }, metadata: { k: 1 } }], turns: [{ turnId: "T", threadId: "th" }] },
      { type: "message.metadata", seq: 1, messageId: "m", metadata: { j: 2 } },
      { type: "turn.done", seq: 2, turnId: "T", messageId: "m", outcome: { type: "success" }, finishReason: "stop", messageMetadata: { b: 2 } },
    ]);
    expect(r.needsResync).toBe(false);
    const m = r.result.messages.find((x) => x.id === "m")!;
    expect(m.messageMetadata).toEqual({ b: 2 });
    expect(m.metadata).toEqual({ k: 1, j: 2 });
  });
  it("(whole-bag) the paused refresh replaces the bag too: {a:1} then {b:2} folds to {b:2}, while the turn record keeps the usage the refresh omits", () => {
    const U = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const paused = (seq: number, id: string, mm: unknown, usage?: unknown): Record<string, unknown> => ({
      type: "turn.done", seq, turnId: "T", messageId: "m", outcome: { type: "paused", asks: [{ askId: id, kind: "approval" }] }, finishReason: "paused", messageMetadata: mm, ...(usage !== undefined ? { usage } : {}),
    });
    const start = (seq: number) => ({ type: "turn.start", seq, threadId: "th", turnId: "T" });
    const r = both([start(0), { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "T", threadId: "th" }, { type: "message.end", seq: 2, id: "m" }, paused(3, "a1", { a: 1 }, U), start(0), paused(1, "a2", { b: 2 })]);
    expect(r.needsResync).toBe(false);
    expect(r.result.messages.find((x) => x.id === "m")!.messageMetadata).toEqual({ b: 2 });
    expect(r.result.turns[0]!.usage).toEqual(U);
  });
});

describe("§10.36 — nested-turn closure (draft.4; §5.0 INV-TURN, §8.0 item 29)", () => {
  it("every corpus golden: each subagent.start's turn closes with exactly one terminal carrying its turnId and no usage, immediately before its subagent.done; no nested turnId is a top-level turnId; the fold without subagent.done is structurally identical", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const TERMINALS = new Set(["turn.done", "turn.error", "turn.abort"]);
    const bad: string[] = [];
    let nested = 0;
    const frameworks = new Set<string>();
    for (const d of readdirSync(corpus)) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${d}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        const ev = JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>;
        const topLevel = new Set(ev.filter((e) => e["type"] === "turn.start").map((e) => e["turnId"]));
        const subs = ev.filter((e) => e["type"] === "subagent.start");
        if (subs.length === 0) continue;
        frameworks.add(fw);
        for (const s of subs) {
          nested++;
          const tid = s["turnId"];
          const at = `${d}/${fw}:${String(tid)}`;
          if (topLevel.has(tid)) bad.push(`${at} reuses a top-level turnId`);
          const terms = ev.flatMap((e, i) => (TERMINALS.has(e["type"] as string) && e["turnId"] === tid ? [i] : []));
          if (terms.length !== 1) { bad.push(`${at} has ${terms.length} terminals`); continue; }
          const ti = terms[0] as number;
          if (ev[ti]?.["usage"] !== undefined) bad.push(`${at} terminal carries usage`);
          const done = ev.findIndex((e) => e["type"] === "subagent.done" && e["turnId"] === tid);
          if (done !== -1 && done !== ti + 1) bad.push(`${at} subagent.done is not immediately after the terminal`);
        }
        const withDone = reduce(ingestAgEvents(ev as unknown as JsonValue[]));
        // Remove subagent.done and renumber seq so the stream stays gap-free (INV-SEQ).
        let seq = 0; let prev = -1;
        const without = ev.filter((e) => e["type"] !== "subagent.done").map((e) => {
          const s0 = e["seq"] as number;
          if (s0 === 0 || s0 < prev) seq = 0; // a 0-restart opens a new invoke
          prev = s0;
          return { ...e, seq: seq++ };
        });
        const withoutDone = reduce(ingestAgEvents(without as unknown as JsonValue[]));
        if (withDone.needsResync || withoutDone.needsResync || !isDeepStrictEqual(withDone.result, withoutDone.result)) bad.push(`${d}/${fw}: the fold differs without subagent.done`);
      }
    }
    expect(nested).toBeGreaterThan(0);
    // Non-vacuity per leg: the claude and openai goldens that emit subagent.* are both swept.
    expect([...frameworks].sort()).toEqual(expect.arrayContaining(["claude", "openai"]));
    expect(bad).toEqual([]);
  });
});

describe("§10.23(claude) — an unmapped Claude stop_reason → fallback + finishReasonRaw byte for byte; only on the fallback (fe87254)", () => {
  const result = (stop_reason: string | null) => ({
    type: "result", subtype: "success", result: "all done", stop_reason, is_error: false,
    duration_ms: 0, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0.05,
    usage: { input_tokens: 100, output_tokens: 50, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, inference_geo: "unknown", iterations: [], server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 }, service_tier: "standard", speed: "standard" },
    modelUsage: { "claude-opus": { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 20, cacheCreationInputTokens: 10, webSearchRequests: 0, costUSD: 0.05, contextWindow: 200000, maxOutputTokens: 8192 } },
    permission_denials: [], uuid: "00000000-0000-0000-0000-000000000002", session_id: "sess_c23",
  });
  const drive = (stop: string | null): AgEvent[] => {
    const n = createClaudeNormalizer({ ...CARRY_ALL, carryErrorText: false });
    const out = [...n.push(result(stop) as never), ...n.flush()];
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    return out;
  };
  it("stop_reason \"zz_future\" → exactly one turn.done with finishReason \"unknown\" + finishReasonRaw \"zz_future\"; the fold carries it", () => {
    const out = drive("zz_future");
    const dones = out.filter((e) => e.type === "turn.done");
    expect(dones).toHaveLength(1);
    expect(dones[0]).toMatchObject({ finishReason: "unknown", finishReasonRaw: "zz_future" });
    expect(reduce(out).result.turns[0]).toMatchObject({ finishReason: "unknown", finishReasonRaw: "zz_future" });
  });
  for (const stop of ["end_turn", "stop_sequence", "max_tokens", "model_context_window_exceeded", "tool_use", "pause_turn", "refusal", "compaction", null]) {
    it(`negative: a mapped (or null) stop_reason ${JSON.stringify(stop)} carries no finishReasonRaw`, () => {
      const done = drive(stop).find((e) => e.type === "turn.done");
      expect(done).toBeDefined();
      expect("finishReasonRaw" in (done as object)).toBe(false);
    });
  }
});

describe("§10.23(vercel) — a vercel finish with no AgJSON target → fallback + finishReasonRaw byte for byte (f2937f9)", () => {
  const USAGE = { inputTokens: 5, inputTokenDetails: { noCacheTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0 }, outputTokens: 7, outputTokenDetails: { textTokens: 4, reasoningTokens: 3 }, totalTokens: 12 };
  const stream = (finish: Record<string, unknown>) => [
    { type: "start" },
    { type: "start-step", request: {}, warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", text: "hi" },
    { type: "text-end", id: "t1" },
    { type: "finish-step", finishReason: "stop", rawFinishReason: "stop", usage: USAGE, response: { id: "resp-s1", timestamp: "1970-01-01T00:00:00.000Z", modelId: "mock-model" } },
    { type: "finish", totalUsage: USAGE, ...finish },
  ];
  const drive = (parts: unknown[]): AgEvent[] => {
    const n = createVercelNormalizer({ invokeId: "c23" });
    const out = [...parts.flatMap((p) => n.push(p as never)), ...n.flush()];
    for (const ev of out) expect(() => AgEvent.parse(ev)).not.toThrow();
    return out;
  };
  it("rawFinishReason \"zz\" behind a unified \"other\" → turn.done finishReason \"other\" + finishReasonRaw \"zz\"", () => {
    expect(drive(stream({ finishReason: "other", rawFinishReason: "zz" })).find((e) => e.type === "turn.done")).toMatchObject({ finishReason: "other", finishReasonRaw: "zz" });
  });
  it("an unrecognized unified value with a raw → \"unknown\" + finishReasonRaw equal to the raw", () => {
    expect(drive(stream({ finishReason: "zz-future", rawFinishReason: "provider_zz" })).find((e) => e.type === "turn.done")).toMatchObject({ finishReason: "unknown", finishReasonRaw: "provider_zz" });
  });
  it("(openai) on every golden carrying a handoff: kind is transfer, its turn is top-level, and it follows the bracket's subagent.done on that turn (draft.5 §8.0 item 29)", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    let seen = 0;
    for (const d of readdirSync(corpus)) {
      const f = new URL(`${d}/openai.agjson.json`, corpus);
      if (!existsSync(f)) continue;
      const ev = JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>;
      const handoffs = ev.filter((e) => e["type"] === "handoff");
      if (handoffs.length === 0) continue;
      const topLevel = new Set(ev.filter((e) => e["type"] === "turn.start" && e["parentTurnId"] === undefined).map((e) => e["turnId"]));
      for (const h of handoffs) {
        seen++;
        expect(h["kind"], `${d}: kind`).toBe("transfer");
        expect(topLevel.has(h["turnId"]), `${d}: handoff on a top-level turn`).toBe(true);
        const brackets = ev.filter((e) => e["type"] === "subagent.start" && e["parentTurnId"] === h["turnId"] && (e["seq"] as number) < (h["seq"] as number));
        expect(brackets.length, `${d}: a bracket precedes the handoff`).toBeGreaterThan(0);
        for (const b of brackets) {
          const done = ev.find((e) => e["type"] === "subagent.done" && e["turnId"] === b["turnId"]);
          expect(done !== undefined && (done["seq"] as number) < (h["seq"] as number), `${d}: subagent.done ${String(b["turnId"])} before the handoff`).toBe(true);
        }
      }
    }
    expect(seen).toBeGreaterThan(1); // both openai handoff goldens
  });
  it("(adk-escalate) an ADK event with actions.escalate yields exactly one handoff{kind:escalate} with no toAgentName and no subagent.start (§8.0 item 29)", () => {
    const out = createAdkNormalizer().push(toJsonValue(adkEvent([], { actions: { escalate: true } })));
    const handoffs = out.filter((e) => e.type === "handoff");
    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({ type: "handoff", kind: "escalate" });
    expect((handoffs[0] as Record<string, unknown>)["toAgentName"]).toBeUndefined();
    expect(out.some((e) => e.type === "subagent.start")).toBe(false);
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.37 — Shared-state fold (draft.4; §5 `state.delta`)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.37 — shared-state fold (draft.4; §5 state.delta)", () => {
  const TS = { type: "turn.start" as const, seq: 0, threadId: "th1", turnId: "t1" };
  const delta = (seq: number, patch: JsonValue): AgEvent => ({ type: "state.delta", seq, patch }) as AgEvent;
  // reduce() and the incremental Reducer must agree on every leg (INV-FOLD).
  const fold = (evs: AgEvent[]) => {
    const batch = reduce(evs);
    const acc = new Reducer();
    for (const e of evs) acc.push(e);
    expect({ state: acc.result().state, needsResync: acc.needsResync }).toEqual({ state: batch.result.state, needsResync: batch.needsResync });
    return batch;
  };

  it("an object patch replaces each top-level key whole: {cfg:{a:1,b:2}} then {cfg:{a:5}} fold to {cfg:{a:5}}, from no working copy", () => {
    const r = fold([TS, delta(1, { cfg: { a: 1, b: 2 } }), delta(2, { cfg: { a: 5 } })]);
    expect(r.needsResync).toBe(false);
    expect(r.result.state).toEqual({ cfg: { a: 5 } });
  });

  it("a null member is stored as a present value, never treated as a deletion", () => {
    const r = fold([TS, delta(1, { k: 1, j: 2 }), delta(2, { k: null })]);
    expect(r.needsResync).toBe(false);
    const state = r.result.state as Record<string, JsonValue>;
    expect("k" in state).toBe(true);
    expect(state).toEqual({ k: null, j: 2 });
  });

  it("a scalar patch (string, number, boolean or null) leaves the working copy unchanged without a resync", () => {
    for (const scalar of ["s", 7, true, null] as JsonValue[]) {
      const r = fold([TS, delta(1, { a: 1 }), delta(2, scalar)]);
      expect({ scalar, needsResync: r.needsResync, state: r.result.state }).toEqual({ scalar, needsResync: false, state: { a: 1 } });
    }
  });

  it("a non-empty JSON Patch array against no working copy sets needsResync (never silently based on {})", () => {
    const r = fold([TS, delta(1, [{ op: "add", path: "/a", value: 1 }])]);
    expect(r.needsResync).toBe(true);
    expect(r.result.state).toBeUndefined();
  });

  it("an empty JSON Patch array ([]) as the first state event applies as a no-op: the working copy stays absent and no resync is set; against a seeded copy it keeps it (rc.1)", () => {
    const first = fold([TS, delta(1, [])]);
    expect(first.needsResync).toBe(false);
    expect(first.result.state).toBeUndefined();
    const seeded = fold([TS, delta(1, { a: 1 }), delta(2, [])]);
    expect(seeded.needsResync).toBe(false);
    expect(seeded.result.state).toEqual({ a: 1 });
    const then = fold([TS, delta(1, []), delta(2, [{ op: "add", path: "/a", value: 1 }])]);
    expect(then.needsResync).toBe(true); // the non-empty patch against the still-absent copy parks
  });

  it("an empty memory.write patch ([]) against an unseeded record applies no operation, seeds no record and sets no resync (rc.1)", () => {
    const evs = [TS, { type: "memory.write", seq: 1, scope: "user", key: "k", patch: [] } as unknown as AgEvent];
    const batch = reduce(evs);
    const acc = new Reducer();
    for (const e of evs) acc.push(e);
    expect(batch.needsResync).toBe(false);
    expect(acc.needsResync).toBe(false);
    expect(batch.result.memory ?? []).toEqual([]);
    expect(acc.result().memory ?? []).toEqual([]);
  });

  it("a key-replace patch never removes a sibling member: {a:1,b:1} then {a:2} fold to {a:2,b:1}; a state.snapshot {c:1} is the removal path", () => {
    const kept = fold([TS, delta(1, { a: 1, b: 1 }), delta(2, { a: 2 })]);
    expect(kept.needsResync).toBe(false);
    expect(kept.result.state).toEqual({ a: 2, b: 1 });
    const snap = fold([TS, delta(1, { a: 1, b: 1 }), delta(2, { a: 2 }), { type: "state.snapshot", seq: 3, snapshot: { c: 1 } } as AgEvent]);
    expect(snap.needsResync).toBe(false);
    expect(snap.result.state).toEqual({ c: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.38 — ADK shared-state fixture (draft.4; §8.0 item 30)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.38 — ADK shared-state fixture (draft.4; §8.0 item 30)", () => {
  it("(adk) state-fold-gemini38: the committed golden and a fresh normalizer replay of its native both fold to ADK's own session state, without a resync", async () => {
    const dir = new URL("../corpus/state-fold-gemini38/", import.meta.url);
    const truth = JSON.parse(readFileSync(new URL("adk.session-state.json", dir), "utf8")) as JsonValue;
    const native = JSON.parse(readFileSync(new URL("adk.native.json", dir), "utf8")) as JsonValue[];
    // The native stream rewrites part of an object-valued key: cfg={a:1,b:2}, then cfg={a:5}.
    const deltas = native.flatMap((e) => {
      const sd = (e as { actions?: { stateDelta?: Record<string, JsonValue> } }).actions?.stateDelta;
      return sd && "cfg" in sd ? [sd["cfg"]] : [];
    });
    expect(deltas).toEqual([{ a: 1, b: 2 }, { a: 5 }]);
    const golden = JSON.parse(readFileSync(new URL("adk.agjson.json", dir), "utf8")) as AgEvent[];
    const replayed = (await replayNatives(native, "adk")).agjson as unknown as AgEvent[];
    for (const [which, evs] of [["golden", golden], ["replay", replayed]] as const) {
      const r = reduce(evs);
      expect({ which, needsResync: r.needsResync, state: r.result.state }).toEqual({ which, needsResync: false, state: truth });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.39 — Kept-open tool-result snapshot fold (draft.4; §5 tool.done)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.39 — kept-open tool-result snapshot fold (draft.4; §5 tool.done)", () => {
  const PRE = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "tool.start", seq: 2, toolCallId: "c1", name: "calc", turnId: "t1", threadId: "th1" },
  ] as AgEvent[];
  const td = (seq: number, x: Record<string, unknown>) => ({ type: "tool.done", seq, toolCallId: "c1", turnId: "t1", threadId: "th1", ...x }) as unknown as AgEvent;
  const A = { type: "text", text: "a" }, B = { type: "text", text: "b" }, E = { type: "text", text: "boom" };
  const S = { s: 1 }, U = { u: 1 }, M = { m: 1 }, T = { t: 1 };
  // reduce() and the incremental Reducer agree (INV-FOLD); returns the tool-result blocks for c1.
  const fold = (tail: AgEvent[]) => {
    const evs = [...PRE, ...tail];
    const batch = reduce(evs);
    const acc = new Reducer();
    for (const e of evs) acc.push(e);
    expect(acc.result()).toEqual(batch.result);
    expect(acc.needsResync).toBe(batch.needsResync);
    const blocks = batch.result.messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result" && b.toolCallId === "c1") as unknown as Array<Record<string, unknown>>;
    return { blocks, needsResync: batch.needsResync };
  };

  it("(1) an errored preliminary then an ok final: one block, the final's payload, descriptors kept, providerMetadata merged, nothing stale", () => {
    const r = fold([
      td(3, { more: true, content: [A], outcome: "error", isError: true, errorText: "e", structuredContent: S, uiData: U, _meta: M, toolMetadata: T, providerMetadata: { p: 1 } }),
      td(4, { content: [B], outcome: "ok", providerMetadata: { q: 2 } }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.blocks).toHaveLength(1);
    const b = r.blocks[0] as Record<string, unknown>;
    expect({ content: b["content"], outcome: b["outcome"], _meta: b["_meta"], toolMetadata: b["toolMetadata"], providerMetadata: b["providerMetadata"] }).toEqual({ content: [B], outcome: "ok", _meta: M, toolMetadata: T, providerMetadata: { p: 1, q: 2 } });
    for (const k of ["isError", "errorText", "structuredContent", "uiData", "preliminary"]) expect({ k, present: k in b }).toEqual({ k, present: false });
  });

  it("(2) a kept-open structuredContent then an error final without it: the error result alone", () => {
    const r = fold([
      td(3, { more: true, content: [A], outcome: "ok", structuredContent: S }),
      td(4, { content: [E], outcome: "error", isError: true, errorText: "boom" }),
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.blocks).toHaveLength(1);
    const b = r.blocks[0] as Record<string, unknown>;
    expect("structuredContent" in b).toBe(false);
    expect({ outcome: b["outcome"], isError: b["isError"], errorText: b["errorText"], content: b["content"] }).toEqual({ outcome: "error", isError: true, errorText: "boom", content: [E] });
  });

  it("(3) a kept-open uiData then a final carrying uiData:null: the member is present with the value null", () => {
    const r = fold([
      td(3, { more: true, content: [A], outcome: "ok", uiData: U }),
      td(4, { content: [B], outcome: "ok", uiData: null }),
    ]);
    expect(r.needsResync).toBe(false);
    const b = r.blocks[0] as Record<string, unknown>;
    expect("uiData" in b && b["uiData"] === null).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.40 — Flush honesty (draft.4; §5.0 INV-TURN / INV-FLUSH)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.40 — flush honesty (draft.4; §5.0 INV-FLUSH)", () => {
  const CLOSES = new Set(["text.end", "reasoning.end", "step.done", "subagent.done", "message.end"]);
  const TERMINALS = new Set(["turn.done", "turn.abort", "turn.error"]);
  // INV-FLUSH (3): a text.end / reasoning.end at flush carries at most citations, phase and providerMetadata.
  const END_KEYS = new Set(["type", "seq", "id", "turnId", "threadId", "messageId", "provider", "citations", "phase", "providerMetadata"]);
  // INV-FLUSH (3), rc.1: after releasing a paused close, a flush may open the one error turn of an invocation that
  // met an invocation error: that turn's turn.start, one message.start and one message.end for a message with no
  // content and no usage, and its turn.error, as the flush's last four events. Returns the indexes of the turn.start
  // and the message.start it admits (none when the flush does not have that shape).
  const admittedErrorTurn = (flushed: AgEvent[]): Set<number> => {
    const at = flushed.findIndex((e) => e.type === "turn.start");
    if (at < 0 || at !== flushed.length - 4) return new Set();
    const [start, open, end, close] = flushed.slice(at) as [AgEvent, AgEvent, AgEvent, AgEvent];
    const turnId = (start as { turnId?: string }).turnId;
    const pausedBefore = flushed.slice(0, at).some((e) => e.type === "turn.done" && (e as { outcome?: { type?: string } }).outcome?.type === "paused");
    const ok = pausedBefore && turnId !== undefined
      && open.type === "message.start" && (open as { turnId?: string }).turnId === turnId
      && end.type === "message.end" && (end as { id?: string }).id === (open as { id?: string }).id && (end as { usage?: unknown }).usage === undefined
      && close.type === "turn.error" && (close as { turnId?: string }).turnId === turnId;
    return ok ? new Set([at, at + 1]) : new Set();
  };
  // One flush's honesty (item 40): lifecycle closes, message.end, non-success terminals and ext carries before the
  // terminals; never a success turn.done or content; a start only for the admitted error turn. Returns whether the
  // flush opened that turn.
  const honest = (flushed: AgEvent[], at: string, bad: string[]): boolean => {
    const admitted = admittedErrorTurn(flushed);
    let firstTerminal = -1;
    flushed.forEach((e, i) => {
      const ty = e.type as string;
      if (TERMINALS.has(ty) && firstTerminal < 0) firstTerminal = i;
      if (ty.startsWith("ext.")) {
        if (firstTerminal >= 0) bad.push(`${at}: ${ty} after a terminal`);
      } else if (ty === "turn.done") {
        if ((e as { outcome?: { type?: string } }).outcome?.type === "success") bad.push(`${at}: success turn.done at flush`);
      } else if (!CLOSES.has(ty) && !TERMINALS.has(ty) && !admitted.has(i)) {
        bad.push(`${at}: ${ty} at flush`);
      }
      if (ty === "text.end" || ty === "reasoning.end") {
        const extra = Object.keys(e).filter((k) => !END_KEYS.has(k));
        if (extra.length) bad.push(`${at}: ${ty} carries ${extra.join(",")}`);
      }
    });
    return admitted.size > 0;
  };
  const make = (fw: string) =>
    fw === "openai" ? createOpenaiNormalizer({ invokeId: "openai" })
    : fw === "adk" ? createAdkNormalizer({ invokeId: "adk" })
    : fw === "vercel" ? createVercelNormalizer({ invokeId: "vercel" })
    : fw === "pi" ? overPiRecords(createPiNormalizer({ invokeId: "pi" })) // a Pi recording holds each event beside its abort-signal state
    : createClaudeNormalizer({ ...CARRY_ALL, invokeId: "claude" });

  it("(sweep) every prefix of every corpus native, flushed: only lifecycle closes, message.end, non-success terminals and ext carries (before the terminals); never a success turn.done or content; every opened turn folds to an outcome", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const bad: string[] = [];
    const cuts: Record<string, number> = {};
    for (const dir of readdirSync(corpus).sort()) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${dir}/${fw}.native.json`, corpus);
        if (!existsSync(f)) continue;
        const native = (JSON.parse(readFileSync(f, "utf8")) as JsonValue[]).filter((e) => (e as { type?: string } | null)?.type !== HOST_COMPLETE_MARKER);
        for (let cut = 1; cut <= native.length; cut++) {
          const n = make(fw);
          const pushed: AgEvent[] = [];
          for (const e of native.slice(0, cut)) pushed.push(...(n.push(e as never) as AgEvent[]));
          const flushed = n.flush() as AgEvent[];
          cuts[fw] = (cuts[fw] ?? 0) + 1;
          const at = `${dir}/${fw}@${cut}`;
          honest(flushed, at, bad);
          const turns = reduce([...pushed, ...flushed]).result.turns;
          for (const t of turns) if (t.outcome === undefined) bad.push(`${at}: turn ${t.turnId} has no outcome`);
        }
      }
    }
    expect(bad.slice(0, 20)).toEqual([]);
    // Non-vacuity: every reference normalizer was cut and flushed.
    expect(Object.keys(cuts).sort()).toEqual(["adk", "claude", "openai", "pi", "vercel"]);
  }, 120_000);

  it("(pi scenes) every prefix of every run of every recorded Pi Agent scene, flushed: the same honesty, and every opened turn folds to an outcome", () => {
    // The Pi package's recorded scenes hold approvals, cancels and steering that no live recording has.
    // Each line is {event, aborted?}; a host's own events ride under `event` too.
    const { scenes } = JSON.parse(readFileSync(new URL("../../pi/fixtures/agent.json", import.meta.url), "utf8")) as { scenes: Array<{ name: string; runs: Array<Array<{ event: JsonValue; aborted?: boolean }>> }> };
    const bad: string[] = [];
    let cuts = 0;
    for (const scene of scenes) {
      scene.runs.forEach((run, r) => {
        for (let cut = 1; cut <= run.length; cut++) {
          const n = createPiNormalizer({ invokeId: `run${r + 1}`, threadId: "T" });
          const pushed: AgEvent[] = [];
          for (const { event, aborted } of run.slice(0, cut)) pushed.push(...n.push(event, { aborted: aborted === true }));
          const flushed = n.flush();
          cuts++;
          const at = `${scene.name}/run${r + 1}@${cut}`;
          honest(flushed, at, bad);
          for (const t of reduce([...pushed, ...flushed]).result.turns) if (t.outcome === undefined) bad.push(`${at}: turn ${t.turnId} has no outcome`);
        }
      });
    }
    expect(bad.slice(0, 20)).toEqual([]);
    expect(scenes.length).toBeGreaterThan(0);
    expect(cuts).toBeGreaterThan(scenes.length);
  }, 120_000);

  it("(adk fixtures) every prefix of every engine-built ADK error and pause native, flushed bare: the same honesty, a turn.start and a message.start at flush only for the one error turn INV-FLUSH (3) admits after a paused release, every opened turn folds to an outcome, and some prefix opens that error turn", () => {
    const bad: string[] = [];
    let cuts = 0;
    let errorTurns = 0;
    for (const dir of ["adk-error", "adk-pause"]) {
      const base = new URL(`../fixtures/${dir}/`, import.meta.url);
      for (const f of readdirSync(base).filter((x) => x.endsWith(".native.json")).sort()) {
        const native = (JSON.parse(readFileSync(new URL(f, base), "utf8")) as JsonValue[]).filter((e) => (e as { type?: string } | null)?.type !== HOST_COMPLETE_MARKER);
        for (let cut = 1; cut <= native.length; cut++) {
          const n = createAdkNormalizer({ invokeId: "adk" });
          const pushed: AgEvent[] = [];
          for (const e of native.slice(0, cut)) pushed.push(...(n.push(e as never) as AgEvent[]));
          const flushed = n.flush() as AgEvent[];
          cuts++;
          if (honest(flushed, `${dir}/${f}@${cut}`, bad)) errorTurns++;
          for (const t of reduce([...pushed, ...flushed]).result.turns) if (t.outcome === undefined) bad.push(`${dir}/${f}@${cut}: turn ${t.turnId} has no outcome`);
        }
      }
    }
    expect(bad.slice(0, 20)).toEqual([]);
    expect(cuts).toBeGreaterThan(0);
    expect(errorTurns).toBeGreaterThan(0);
  }, 120_000);

  it("(error turn) a turn.start and a message.start at flush are admitted only in INV-FLUSH (3)'s exact shape: after a paused release, one turn.start, one message.start, its message.end with no usage, and that turn's turn.error, as the flush's last four events", () => {
    const paused = { type: "turn.done", seq: 1, turnId: "t1", outcome: { type: "paused", asks: [] }, finishReason: "paused" };
    const start = { type: "turn.start", seq: 2, turnId: "t2", threadId: "th" };
    const open = { type: "message.start", seq: 3, id: "m2", role: "assistant", turnId: "t2", threadId: "th" };
    const end = { type: "message.end", seq: 4, id: "m2" };
    const close = { type: "turn.error", seq: 5, turnId: "t2", message: "x", code: "429" };
    const flag = (flushed: unknown[]): string[] => {
      const bad: string[] = [];
      honest(flushed as AgEvent[], "x", bad);
      return bad;
    };
    expect(flag([paused, start, open, end, close])).toEqual([]);
    const refused: Array<[string, unknown[]]> = [
      ["no paused release before the turn.start", [start, open, end, close]],
      ["a release that is not paused", [{ ...paused, outcome: { type: "rejected" } }, start, open, end, close]],
      ["usage on the message.end", [paused, start, open, { ...end, usage: { inputTokens: 1 } }, close]],
      ["a turn.error naming another turn", [paused, start, open, end, { ...close, turnId: "t1" }]],
      ["a message of another turn", [paused, start, { ...open, turnId: "t1" }, end, close]],
      ["a message.end closing another message", [paused, start, open, { ...end, id: "m9" }, close]],
      ["an event after the turn.error", [paused, start, open, end, close, { type: "step.done", seq: 6, id: "s1" }]],
      ["a second opened turn", [paused, start, open, end, close, { ...start, seq: 6, turnId: "t3" }, { ...open, seq: 7, id: "m3", turnId: "t3" }, { ...end, seq: 8, id: "m3" }, { ...close, seq: 9, turnId: "t3" }]],
    ];
    for (const [name, flushed] of refused) expect(flag(flushed).some((b) => b.includes("turn.start at flush")), name).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.41 — MCP Apps view locator carry (draft.4; §2.1 View locator)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.41 — MCP Apps view locator carry (draft.4; §2.1)", () => {
  // Every `_meta.ui` member found in a value (the native stream, or the tool.done events), as sorted-key JSON.
  const uiMembers = (v: unknown, out: string[] = []): string[] => {
    if (Array.isArray(v)) for (const x of v) uiMembers(x, out);
    else if (v !== null && typeof v === "object") {
      const o = v as Record<string, unknown>;
      const meta = o["_meta"];
      if (meta !== null && typeof meta === "object" && !Array.isArray(meta) && "ui" in meta) out.push(canon((meta as Record<string, unknown>)["ui"]));
      for (const x of Object.values(o)) uiMembers(x, out);
    }
    return out;
  };
  const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x !== null && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

  it("every corpus native, replayed through its reference normalizer: the native's MCP Apps _meta.ui members and the emitted tool.done _meta.ui members are the same multiset", async () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const bad: string[] = [];
    const carried: string[] = [];
    for (const dir of readdirSync(corpus).sort()) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const nf = new URL(`${dir}/${fw}.native.json`, corpus);
        if (!existsSync(nf)) continue;
        const recorded = JSON.parse(readFileSync(nf, "utf8")) as JsonValue[];
        const native = uiMembers(recorded).sort();
        if (native.length === 0) continue;
        const done = ((await replayNatives(recorded, fw as "claude" | "openai" | "adk" | "vercel" | "pi")).agjson as Array<Record<string, unknown>>)
          .filter((e) => e["type"] === "tool.done")
          .flatMap((e) => {
            const m = e["_meta"] as Record<string, unknown> | undefined;
            return m && "ui" in m ? [canon(m["ui"])] : [];
          })
          .sort();
        if (JSON.stringify(native) !== JSON.stringify(done)) bad.push(`${dir}/${fw}: native ${native.length} vs tool.done ${done.length}`);
        else carried.push(`${dir}/${fw}`);
      }
    }
    expect(bad).toEqual([]);
    // Non-vacuity: the corpus's MCP Apps goldens (claude app-spec/app-update, openai app-spec-structured-result, adk app-spec-gemini36-38).
    expect(carried.length).toBeGreaterThanOrEqual(8);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.42 — Kept-open results are snapshots (draft.4); vercel leg COVERED-BY
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.42 — kept-open results are snapshots (draft.4)", () => {
  it("(pi) a tool that reports progress V1, then V2 with structured content, then ends with V3: each tool.done is the full current result, and a channel the current result lacks is absent", () => {
    const assistant = { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "t", arguments: {} }], api: "anthropic-messages", provider: "anthropic", model: "m-1", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, stopReason: "toolUse", thinkingLevel: "off", timestamp: 1 };
    const text = (t: string) => ({ type: "text", text: t });
    const natives = [
      { type: "agent_start" }, { type: "turn_start" },
      { type: "message_start", message: assistant }, { type: "message_end", message: assistant },
      { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { content: [text("V1")] } },
      { type: "tool_execution_update", toolCallId: "c1", toolName: "t", args: {}, partialResult: { content: [text("V2")], structuredContent: { step: 2 } } },
      { type: "tool_execution_end", toolCallId: "c1", toolName: "t", isError: false, durationMs: 4, result: { content: [text("V3")] } },
      { type: "turn_end", message: assistant, toolResults: [] }, { type: "agent_end", messages: [] },
    ];
    const n = createPiNormalizer({ invokeId: "i", threadId: "T" });
    const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
    const dones = out.filter((e) => e.type === "tool.done");
    expect(dones.map((e) => [Reflect.get(e, "more"), Reflect.get(e, "content"), Reflect.get(e, "structuredContent")])).toEqual([
      [true, [text("V1")], undefined],
      [true, [text("V2")], { step: 2 }],
      [undefined, [text("V3")], undefined],
    ]);
    for (const d of dones) expect(Reflect.get(d, "toolCallId")).toBe(Reflect.get(dones[0]!, "toolCallId"));
    expect("structuredContent" in dones[0]! || "structuredContent" in dones[2]!).toBe(false);
    expect(reduce(out).needsResync).toBe(false);
  });
  it("(single-delivery) claude, openai and adk goldens carry at most one tool.done per toolCallId, so the item holds trivially for them", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const bad: string[] = [];
    let calls = 0;
    for (const dir of readdirSync(corpus).sort()) {
      for (const fw of ["claude", "openai", "adk"]) {
        const f = new URL(`${dir}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        const counts = new Map<string, number>();
        for (const e of JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>) {
          if (e["type"] !== "tool.done") continue;
          const id = String(e["toolCallId"]);
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }
        for (const [id, c] of counts) {
          calls++;
          if (c > 1) bad.push(`${dir}/${fw}:${id} has ${c} tool.done`);
        }
      }
    }
    expect(bad).toEqual([]);
    expect(calls).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.43 — Never-opened terminals (draft.4; §5.0 INV-OWNER, INV-TURN)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.43 — never-opened terminals (draft.4; §5.0 INV-OWNER)", () => {
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const fold = (evs: AgEvent[]) => {
    const batch = reduce(evs);
    const acc = new Reducer();
    for (const e of evs) acc.push(e);
    expect(acc.result()).toEqual(batch.result);
    expect(acc.needsResync).toBe(batch.needsResync);
    return batch;
  };
  // Every threadId some event carries (top-level, or on a snapshot's messages and turns).
  const carried = (evs: AgEvent[]) => {
    const out = new Set<unknown>();
    for (const e of evs as unknown as Array<Record<string, unknown>>) {
      if (e["threadId"] !== undefined) out.add(e["threadId"]);
      for (const m of (e["messages"] as Array<Record<string, unknown>> | undefined) ?? []) if (m["threadId"] !== undefined) out.add(m["threadId"]);
      for (const t of (e["turns"] as Array<Record<string, unknown>> | undefined) ?? []) if (t["threadId"] !== undefined) out.add(t["threadId"]);
    }
    return out;
  };
  const recs = (r: ReturnType<typeof reduce>, id: string) => r.result.turns.filter((t) => t.turnId === id);
  const U = { inputTokens: 3, outputTokens: 4, totalTokens: 7 };
  const ask = { askId: "a1", kind: "approval" };
  const msg = (turnId: string, threadId?: string) => ({ id: `m_${turnId}`, role: "assistant", turnId, ...(threadId !== undefined ? { threadId } : {}), content: [{ type: "text", text: "hi" }] });
  // The vectors whose terminals may create records; (h) folds each of them.
  const B = () => P([
    { type: "messages.snapshot", seq: 0, messages: [msg("X", "thX")] },
    { type: "turn.done", seq: 1, turnId: "X", outcome: { type: "paused", asks: [ask] }, finishReason: "paused" },
  ]);
  const E = () => P([
    { type: "messages.snapshot", seq: 0, messages: [msg("tM", "thM")], turns: [] },
    { type: "turn.abort", seq: 1, turnId: "tM", reason: "stream-truncated" },
  ]);
  const F = () => P([
    { type: "turn.start", seq: 0, threadId: "T", turnId: "X" },
    { type: "messages.snapshot", seq: 1, messages: [] },
    { type: "turn.done", seq: 2, turnId: "X", outcome: { type: "success" }, finishReason: "stop" },
  ]);
  const C = () => P([
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "X" },
    { type: "turn.done", seq: 1, turnId: "X", outcome: { type: "success" }, finishReason: "stop", usage: U },
  ]);

  it("(a) a turn.error for a turnId no event opened: no record for it, no resync", () => {
    const r = fold(P([{ type: "turn.error", seq: 0, turnId: "X", message: "boom" }]));
    expect(r.needsResync).toBe(false);
    expect(recs(r, "X")).toHaveLength(0);
  });

  it("(b) a turn seen only in a turns-less snapshot's message takes its paused terminal on a record carrying that message's threadId", () => {
    const r = fold(B());
    expect(r.needsResync).toBe(false);
    expect(recs(r, "X")).toHaveLength(1);
    expect(recs(r, "X")[0]?.threadId).toBe("thX");
    expect((recs(r, "X")[0]?.outcome as { asks?: unknown } | undefined)?.asks).toEqual([ask]);
  });

  it("(b-nothread) when that message carries no threadId, the terminal folds onto no record, with no resync", () => {
    const r = fold(P([
      { type: "messages.snapshot", seq: 0, messages: [msg("X")] },
      { type: "turn.done", seq: 1, turnId: "X", outcome: { type: "paused", asks: [ask] }, finishReason: "paused" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(recs(r, "X")).toHaveLength(0);
    // No other turn's thread is borrowed, even when the fold holds a real turn.
    const withReal = fold(P([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "messages.snapshot", seq: 1, messages: [msg("X")] },
      { type: "turn.done", seq: 2, turnId: "X", outcome: { type: "paused", asks: [ask] }, finishReason: "paused" },
    ]));
    expect(withReal.needsResync).toBe(false);
    expect(recs(withReal, "X")).toHaveLength(0);
  });

  it("(d) path 1: a turn dropped by a snapshot carrying turns takes no terminal, and the fold equals a joiner's that never saw its turn.start", () => {
    const tail = [
      { type: "messages.snapshot", seq: 1, messages: [], turns: [] },
      { type: "turn.done", seq: 2, turnId: "X", outcome: { type: "success" }, finishReason: "stop" },
    ];
    const r = fold(P([{ type: "turn.start", seq: 0, threadId: "T", turnId: "X" }, ...tail]));
    expect(r.needsResync).toBe(false);
    expect(recs(r, "X")).toHaveLength(0);
    const joiner = fold(P(tail.map((e) => ({ ...e, seq: (e.seq as number) - 1 }))));
    expect(r.result).toEqual(joiner.result);
  });

  it("(e) path 2: a turn seen only as a message of a snapshot carrying turns folds its terminal onto a record with that message's threadId", () => {
    const r = fold(E());
    expect(r.needsResync).toBe(false);
    expect(recs(r, "tM")).toHaveLength(1);
    expect(recs(r, "tM")[0]?.threadId).toBe("thM");
  });

  it("(f) a snapshot that omits turns keeps them: a turn opened before it takes its terminal on its own record", () => {
    const r = fold(F());
    expect(r.needsResync).toBe(false);
    expect(recs(r, "X")).toHaveLength(1);
    expect(recs(r, "X")[0]?.threadId).toBe("T");
  });

  it("(c) turn.start X then turn.done X with usage U: exactly one record for X, carrying U", () => {
    const r = fold(C());
    expect(r.needsResync).toBe(false);
    expect(recs(r, "X")).toHaveLength(1);
    expect(recs(r, "X")[0]?.usage).toEqual(U);
  });

  it("(g) a record a non-terminal event minted is not 'seen opened': a turns-less snapshot keeps it, and a terminal does not fold onto it", () => {
    const r = fold(P([
      { type: "handoff", seq: 0, turnId: "tq", kind: "transfer" },
      { type: "messages.snapshot", seq: 1, messages: [] },
      { type: "turn.done", seq: 2, turnId: "tq", outcome: { type: "success" }, finishReason: "stop" },
    ]));
    expect(r.needsResync).toBe(false);
    for (const rec of recs(r, "tq")) expect(rec.outcome).toBeUndefined();
  });

  it("(h) no record a terminal created carries a threadId that no event carried — bare, and prefixed with a record event naming the same turn (draft.5)", () => {
    const TERMS = new Set(["turn.done", "turn.error", "turn.abort"]);
    const prefixed = (evs: AgEvent[]): AgEvent[][] => {
      const term = (evs as unknown as Array<Record<string, unknown>>).find((e) => TERMS.has(e["type"] as string)) as Record<string, unknown>;
      const tid = term["turnId"] as string;
      const shift = (evs as unknown as Array<Record<string, unknown>>).map((e) => ({ ...e, seq: (e["seq"] as number) + 1 }));
      return [
        P([{ type: "source", seq: 0, turnId: tid, sourceId: "s-h", source: { url: "https://example.test/h" } }, ...shift]),
        P([{ type: "display.required", seq: 0, turnId: tid, provider: "google", html: "<b>h</b>" }, ...shift]),
      ];
    };
    for (const base of [B(), E(), F(), C()]) {
      for (const evs of [base, ...prefixed(base)]) {
        const ids = carried(evs);
        const r = fold(evs);
        for (const t of r.result.turns) expect({ turnId: t.turnId, threadId: t.threadId, carried: ids.has(t.threadId) }).toEqual({ turnId: t.turnId, threadId: t.threadId, carried: true });
      }
    }
  });

  it("(producers) on every replay golden, each terminal follows a turn.start or subagent.start with its turnId in the same invoke", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const TERMINALS = new Set(["turn.done", "turn.error", "turn.abort"]);
    const bad: string[] = [];
    let terminals = 0;
    for (const dir of readdirSync(corpus).sort()) {
      for (const fw of ["claude", "openai", "adk", "vercel", "pi"]) {
        const f = new URL(`${dir}/${fw}.agjson.json`, corpus);
        if (!existsSync(f)) continue;
        let opened = new Set<unknown>();
        let lastSeq = -1;
        for (const e of JSON.parse(readFileSync(f, "utf8")) as Array<Record<string, unknown>>) {
          const seq = e["seq"] as number;
          if (seq === 0 && lastSeq >= 0) opened = new Set(); // a 0-restart opens a new invoke
          lastSeq = seq;
          if (e["type"] === "turn.start" || e["type"] === "subagent.start") opened.add(e["turnId"]);
          if (TERMINALS.has(e["type"] as string)) {
            terminals++;
            if (!opened.has(e["turnId"])) bad.push(`${dir}/${fw}: ${String(e["type"])} for ${String(e["turnId"])} with no opener in its invoke`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
    expect(terminals).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.44 — MCP resource links (draft.5; §8.0 item 31). The synthetic legs live in
// the bound reference normalizer's own suite (COVERED-BY); the golden leg and the
// not-bound scan run here.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.44 — MCP resource links (draft.5; §8.0 item 31)", () => {
  const corpus = new URL("../corpus/", import.meta.url);
  const load = (dir: string, fw: string) => JSON.parse(readFileSync(new URL(`${dir}/${fw}.agjson.json`, corpus), "utf8")) as Array<Record<string, unknown>>;
  const findLinkParts = (v: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
    if (Array.isArray(v)) for (const x of v) findLinkParts(x, out);
    else if (v !== null && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (o["type"] === "resource_link") out.push(o);
      for (const x of Object.values(o)) findLinkParts(x, out);
    }
    return out;
  };
  it("(golden) resource-link-gemini38/adk: the linking call's tool.done holds exactly one resource-link whose members equal the native resource_link part's, and no provider-raw for that link", () => {
    // Selected by identity, never by seq: a golden regeneration that renumbers seq keeps this leg on the same event.
    // The linking call's id is read from the native (the functionResponse that holds the resource_link part, and the
    // functionCall it answers), never written here: the model mints a new id on every capture.
    const native = JSON.parse(readFileSync(new URL("resource-link-gemini38/adk.native.json", corpus), "utf8")) as unknown;
    const nativeParts = (key: "functionCall" | "functionResponse", v: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
      if (Array.isArray(v)) for (const x of v) nativeParts(key, x, out);
      else if (v !== null && typeof v === "object") {
        const o = v as Record<string, unknown>;
        const hit = o[key];
        if (hit !== null && typeof hit === "object" && !Array.isArray(hit)) out.push(hit as Record<string, unknown>);
        for (const x of Object.values(o)) nativeParts(key, x, out);
      }
      return out;
    };
    const linkingIds = nativeParts("functionResponse", native).filter((r) => findLinkParts(r).length > 0).map((r) => r["id"]);
    expect(linkingIds).toHaveLength(1);
    expect(typeof linkingIds[0] === "string" && linkingIds[0] !== "").toBe(true);
    expect(nativeParts("functionCall", native).filter((c) => c["id"] === linkingIds[0])).toHaveLength(1);
    const carriers = load("resource-link-gemini38", "adk").filter(
      (e) => e["type"] === "tool.done" && ((e["content"] as Array<Record<string, unknown>> | undefined) ?? []).some((b) => b["type"] === "resource-link"),
    );
    expect(carriers.map((e) => e["toolCallId"])).toEqual(linkingIds);
    const ev = carriers[0] as { type: string; content: Array<Record<string, unknown>> };
    expect(ev.type).toBe("tool.done");
    const links = ev.content.filter((b) => b["type"] === "resource-link");
    expect(links).toHaveLength(1);
    const parts = findLinkParts(native);
    expect(parts).toHaveLength(1);
    const { type: _t, ...members } = parts[0] as Record<string, unknown>;
    expect(links[0]).toEqual({ type: "resource-link", ...members });
    expect(ev.content.filter((b) => b["type"] === "provider-raw").some((b) => JSON.stringify(b).includes("resource_link"))).toBe(false);
  });
  // The Vercel AI SDK normalizer emits an MCP tool result's content parts into tool.done.content, so item 31
  // binds it and this item with it. Both legs run on the recorded stream of resource-link-gpt6sol: the golden
  // leg as recorded, the synthetic leg with the tool result's content replaced.
  const vercelNative = () => JSON.parse(readFileSync(new URL("resource-link-gpt6sol/vercel.native.json", corpus), "utf8")) as Array<Record<string, unknown>>;
  const isLinkResult = (p: Record<string, unknown>) => p["type"] === "tool-result" && findLinkParts(p["output"]).length > 0;
  it("(vercel-golden) resource-link-gpt6sol/vercel: the linking call's tool.done holds exactly one resource-link whose members equal the native part's, in native order, and no provider-raw for it", () => {
    const results = vercelNative().filter(isLinkResult);
    expect(results).toHaveLength(1);
    const nativeContent = (results[0]!["output"] as { content: Array<Record<string, unknown>> }).content;
    const carriers = load("resource-link-gpt6sol", "vercel").filter((e) => e["type"] === "tool.done" && ((e["content"] as Array<Record<string, unknown>> | undefined) ?? []).some((b) => b["type"] === "resource-link"));
    expect(carriers.map((e) => e["toolCallId"])).toEqual([results[0]!["toolCallId"]]);
    const content = carriers[0]!["content"] as Array<Record<string, unknown>>;
    expect(content.map((b) => b["type"])).toEqual(nativeContent.map((p) => (p["type"] === "resource_link" ? "resource-link" : p["type"])));
    const parts = findLinkParts(nativeContent);
    expect(parts).toHaveLength(1);
    const { type: _t, ...members } = parts[0] as Record<string, unknown>;
    expect(content.filter((b) => b["type"] === "resource-link")).toEqual([{ type: "resource-link", ...members }]);
    expect(content.some((b) => b["type"] === "provider-raw")).toBe(false);
  });
  it("(vercel) N resource_link parts → N resource-link blocks in native order, members verbatim and absent where absent; a member that does not fit rides exactly one provider-raw right after its link; a part whose uri is absent or not a string stays one provider-raw holding the whole part; push() does not throw", async () => {
    const full = { type: "resource_link", uri: "https://example.com/a?sig=abc%2F123", name: "a", title: "A", description: "first", mimeType: "text/plain", size: 12, annotations: { audience: ["user"], priority: 0.5 }, _meta: { k: { v: 1 } } };
    const bare = { type: "resource_link", uri: "file:///b" };
    const misfit = { type: "resource_link", uri: "u:c", name: "c", size: 1.5, icons: [{ src: "i" }], annotations: { audience: ["user"], extra: 1 } };
    const fits = { type: "resource_link", uri: "u:d", name: "d" };
    const noUri = { type: "resource_link", name: "e" };
    const badUri = { type: "resource_link", uri: 7, name: "f" };
    const parts: Array<Record<string, unknown>> = [full, bare, misfit, fits, noUri, badUri];
    const natives = vercelNative().map((p) => (isLinkResult(p) ? { ...p, output: { content: parts, isError: false } } : p));
    const out = (await replayNatives(natives as unknown as JsonValue[], "vercel")).agjson as Array<Record<string, unknown>>;
    for (const e of out) expect(AgEvent.safeParse(e).success, String(e["type"])).toBe(true);
    const dones = out.filter((e) => e["type"] === "tool.done");
    expect(dones).toHaveLength(1);
    const strip = ({ type: _t, ...rest }: Record<string, unknown>) => rest;
    expect(dones[0]!["content"]).toEqual([
      { type: "resource-link", ...strip(full) },
      { type: "resource-link", uri: "file:///b" },
      { type: "resource-link", uri: "u:c", name: "c" },
      { type: "provider-raw", vendor: "vercel", raw: { size: 1.5, icons: [{ src: "i" }], annotations: { audience: ["user"], extra: 1 } } },
      { type: "resource-link", uri: "u:d", name: "d" },
      { type: "provider-raw", vendor: "vercel", raw: noUri },
      { type: "provider-raw", vendor: "vercel", raw: badUri },
    ]);
    // no provider-raw of this result carries a member `type` equal to "resource_link" beside a link it was emitted for
    const content = dones[0]!["content"] as Array<{ type: string; raw?: Record<string, unknown> }>;
    expect(content.filter((b) => b.type === "provider-raw" && b.raw?.["type"] === "resource_link").map((b) => b.raw)).toEqual([noUri, badUri]);
  });
  it("(not-bound) no claude, openai or pi golden emits a resource-link block into tool.done.content", () => {
    const bad: string[] = [];
    let files = 0;
    for (const dir of readdirSync(corpus).sort()) {
      for (const fw of ["claude", "openai", "pi"]) {
        if (!existsSync(new URL(`${dir}/${fw}.agjson.json`, corpus))) continue;
        files++;
        for (const e of load(dir, fw)) {
          if (e["type"] !== "tool.done") continue;
          if (((e["content"] as Array<Record<string, unknown>> | undefined) ?? []).some((b) => b["type"] === "resource-link")) bad.push(`${dir}/${fw} seq ${String(e["seq"])}`);
        }
      }
    }
    expect(files).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.45 — Host records are side metadata (draft.5; §2.1 host records, §8.0
// items 19/21/29). The producer legs read the claude-agent-sdk goldens; the
// reducer leg folds every corpus golden with every host record removed.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.45 — host records are side metadata (draft.5; §2.1)", () => {
  const corpus = new URL("../corpus/", import.meta.url);
  const load = (dir: string, fw: string) => JSON.parse(readFileSync(new URL(`${dir}/${fw}.agjson.json`, corpus), "utf8")) as Array<Record<string, unknown>>;
  const native = (dir: string, fw: string) => JSON.parse(readFileSync(new URL(`${dir}/${fw}.native.json`, corpus), "utf8")) as unknown[];
  const KEYS = ["context_usage", "usage_report", "user_message_uuid", "user_message_uuids", "resume_reason", "aborted", "supersedes", "resourceLinks", "decisionReasonType", "decisionReasonCode", "decisionReason", "level", "preventContinuation", "toolUseId"];
  const findObjects = (v: unknown, pred: (o: Record<string, unknown>) => boolean, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
    if (Array.isArray(v)) for (const x of v) findObjects(x, pred, out);
    else if (v !== null && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (pred(o)) out.push(o);
      for (const x of Object.values(o)) findObjects(x, pred, out);
    }
    return out;
  };
  it("(scan) on every claude-agent-sdk golden, no event's providerMetadata has a top-level member named a host-record key", () => {
    const bad: string[] = [];
    let files = 0;
    for (const dir of readdirSync(corpus).sort()) {
      if (!existsSync(new URL(`${dir}/claude.agjson.json`, corpus))) continue;
      files++;
      for (const e of load(dir, "claude")) {
        const pm = e["providerMetadata"];
        if (pm === null || typeof pm !== "object") continue;
        for (const k of KEYS) if (Object.prototype.hasOwnProperty.call(pm, k)) bad.push(`${dir} seq ${String(e["seq"])}: providerMetadata.${k}`);
      }
    }
    expect(files).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });
  it("(resourceLinks) resource-link-sonnet5: the adopted tool.done carries _meta[\"anthropic/resourceLinks\"] deep-equal to the native tool_use_result.resourceLinks, and no providerMetadata member", () => {
    const nat = findObjects(native("resource-link-sonnet5", "claude"), (o) => Array.isArray(o["resourceLinks"]));
    expect(nat).toHaveLength(1);
    const dones = load("resource-link-sonnet5", "claude").filter((e) => e["type"] === "tool.done" && (e["_meta"] as Record<string, unknown> | undefined)?.["anthropic/resourceLinks"] !== undefined);
    expect(dones).toHaveLength(1);
    const done = dones[0] as Record<string, unknown>;
    expect((done["_meta"] as Record<string, unknown>)["anthropic/resourceLinks"]).toEqual(nat[0]?.["resourceLinks"]);
    expect(Object.keys((done["providerMetadata"] as Record<string, unknown> | undefined) ?? {})).not.toContain("resourceLinks");
  });
  it("(message-metadata) multi-result-sonnet5: each native user_message_uuid / user_message_uuids value appears verbatim in the folded AgMessage.metadata of that frame's message", () => {
    const evs = load("multi-result-sonnet5", "claude");
    const nativeUuids = new Set(findObjects(native("multi-result-sonnet5", "claude"), (o) => typeof o["user_message_uuid"] === "string").map((o) => o["user_message_uuid"] as string));
    expect(nativeUuids.size).toBeGreaterThan(1);
    const metas = evs.filter((e) => e["type"] === "message.metadata");
    expect(metas.length).toBe(nativeUuids.size);
    const folded = reduce(ingestAgEvents(evs as unknown as JsonValue[]));
    expect(folded.needsResync).toBe(false);
    for (const me of metas) {
      const msg = folded.result.messages.find((m) => m.id === me["messageId"]) as { metadata?: Record<string, unknown> } | undefined;
      const md = (me["metadata"] as Record<string, unknown>);
      expect(nativeUuids.has(md["user_message_uuid"] as string)).toBe(true);
      expect(md["user_message_uuids"]).toEqual([md["user_message_uuid"]]);
      expect(msg?.metadata?.["user_message_uuid"]).toBe(md["user_message_uuid"]);
      expect(msg?.metadata?.["user_message_uuids"]).toEqual(md["user_message_uuids"]);
    }
  });
  it("(claude-host-record) subagent-fg-sonnet5: the Agent tool.done carries _meta[\"anthropic/agentOutput\"] deep-equal to the native tool_use_result minus content and prompt, and no providerMetadata member agentOutput", () => {
    const nat = findObjects(native("subagent-fg-sonnet5", "claude"), (o) => typeof o["agentId"] === "string" && "usage" in o && "content" in o);
    expect(nat).toHaveLength(1);
    const { content: _c, prompt: _p, ...expected } = nat[0] as Record<string, unknown>;
    const dones = load("subagent-fg-sonnet5", "claude").filter((e) => e["type"] === "tool.done" && (e["_meta"] as Record<string, unknown> | undefined)?.["anthropic/agentOutput"] !== undefined);
    expect(dones).toHaveLength(1);
    expect((dones[0]?.["_meta"] as Record<string, unknown>)["anthropic/agentOutput"]).toEqual(expected);
    for (const e of load("subagent-fg-sonnet5", "claude")) expect(Object.keys((e["providerMetadata"] as Record<string, unknown> | undefined) ?? {})).not.toContain("agentOutput");
  });
  it("(reducer) on every corpus golden, a fold with every _meta member and every message.metadata event removed yields turns[*].usage and messages[*].usage deep-equal to the full fold", () => {
    let files = 0;
    for (const dir of readdirSync(corpus).sort()) {
      for (const f of readdirSync(new URL(`${dir}/`, corpus)).filter((x) => x.endsWith(".agjson.json")).sort()) {
        files++;
        const evs = JSON.parse(readFileSync(new URL(`${dir}/${f}`, corpus), "utf8")) as Array<Record<string, unknown>>;
        const full = reduce(ingestAgEvents(evs as unknown as JsonValue[]));
        const stripped = evs.filter((e) => e["type"] !== "message.metadata").map(({ _meta: _m, ...rest }, i) => ({ ...rest, seq: i }));
        const bare = reduce(ingestAgEvents(stripped as unknown as JsonValue[]));
        expect(bare.result.turns.map((t) => t.usage), `${dir}/${f} turns`).toEqual(full.result.turns.map((t) => t.usage));
        expect(bare.result.messages.map((m) => m.usage), `${dir}/${f} messages`).toEqual(full.result.messages.map((m) => m.usage));
      }
    }
    expect(files).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.46 — OpenAI handoff round release (draft.5; §8.0 item 14). The synthetic
// legs a–i live in the openai-agents suite (COVERED-BY); the golden leg runs here.
// The failed-transfer release leg (rc.5) runs here over the engine-built
// fixture; its other legs are hand-built feeds in the openai-agents suite.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.46 — OpenAI handoff round release (draft.5; §8.0 item 14)", () => {
  it("(golden) handoff-parallel-gpt6sol: no resync, no turn.abort; the run's turn closes success with usage on its turn.done, and the response's message.end before it carries that response's usage; the ignored transfer keeps a tool.start with no tool.done and one ext.openai.dropped-call before the source terminal", () => {
    const evs = JSON.parse(readFileSync(new URL("../corpus/handoff-parallel-gpt6sol/openai.agjson.json", import.meta.url), "utf8")) as Array<Record<string, unknown>>;
    expect(evs.some((e) => e["type"] === "turn.abort")).toBe(false);
    const folded = reduce(ingestAgEvents(evs as unknown as JsonValue[]));
    expect(folded.needsResync).toBe(false);
    const starts = evs.filter((e) => e["type"] === "tool.start");
    const dones = new Set(evs.filter((e) => e["type"] === "tool.done").map((e) => e["toolCallId"]));
    const dropped = starts.filter((e) => !dones.has(e["toolCallId"]));
    expect(dropped).toHaveLength(1);
    const call = dropped[0] as Record<string, unknown>;
    const sourceTurn = call["turnId"] as string;
    const carries = evs.filter((e) => e["type"] === "ext.openai.dropped-call");
    expect(carries).toHaveLength(1);
    expect(carries[0]?.["toolCallId"]).toBe(call["toolCallId"]);
    const terminal = evs.find((e) => e["type"] === "turn.done" && e["turnId"] === sourceTurn) as Record<string, unknown> | undefined;
    expect(terminal).toBeDefined();
    expect((terminal?.["outcome"] as { type?: string })?.type).toBe("success");
    expect(terminal?.["usage"]).toBeDefined();
    expect((carries[0]?.["seq"] as number) < (terminal?.["seq"] as number)).toBe(true);
    const end = evs.filter((e) => e["type"] === "message.end" && (e["seq"] as number) < (terminal?.["seq"] as number)).at(-1) as Record<string, unknown> | undefined;
    expect(end?.["usage"]).toBeDefined();
    expect(folded.result.turns.find((t) => t.turnId === sourceTurn)?.outcome?.type).toBe("success");
    expect(folded.result.turns.every((t) => t.outcome?.type === "success")).toBe(true);
  });

  it("(failed-transfer) two-transfers-first-fails: in the push that consumes c1's executed tool_output — c1's tool.done, then the source response's message.end with usage U, and no terminal for the run's turn — before the next response's message.start; no tool.done for c2; flush emits no terminal; the fold has no resync and c2 as a tool-call with no tool-result", () => {
    // The stream @openai/agents-core 0.22.0 builds when the first of two
    // transfers fails into its handoff's errorFunction: c1 and c2 in one
    // response with usage U, handoff_requested c1, c1's tool_output stamped
    // executed, no handoff_occurred, no run-item for c2, then a second response
    // of the source agent with another usage.
    type Nat = { type?: string; name?: string; item?: { executionStatus?: unknown; rawItem?: { callId?: string } }; data?: { type?: string; event?: { type?: string; response?: { usage?: { input_tokens: number; output_tokens: number; total_tokens: number } } } } };
    const natives = JSON.parse(readFileSync(new URL("../fixtures/openai-handoff/two-transfers-first-fails.native.json", import.meta.url), "utf8")) as Nat[];
    const runItems = natives.filter((x) => x.type === "run_item_stream_event");
    expect(runItems.filter((x) => x.name === "handoff_requested").map((x) => x.item?.rawItem?.callId)).toEqual(["c1"]);
    expect(runItems.some((x) => x.name === "handoff_occurred")).toBe(false);
    expect(runItems.some((x) => x.item?.rawItem?.callId === "c2")).toBe(false);
    const outAt = natives.findIndex((x) => x.name === "tool_output" && x.item?.rawItem?.callId === "c1");
    expect(natives[outAt]?.item?.executionStatus).toBe("executed");
    const usages = natives.filter((x) => x.data?.event?.type === "response.completed").map((x) => x.data!.event!.response!.usage!);
    expect(usages).toHaveLength(2);
    expect(usages[0]).not.toEqual(usages[1]);
    const U = { cumulative: false, inputTokens: usages[0]!.input_tokens, outputTokens: usages[0]!.output_tokens, totalTokens: usages[0]!.total_tokens };

    const n = createOpenaiNormalizer({ invokeId: "inv1" });
    const batches = natives.map((x) => n.push(x as never) as unknown as Array<Record<string, unknown>>);
    const flushed = n.flush() as unknown as Array<Record<string, unknown>>;
    const all = [...batches.flat(), ...flushed];

    // the source round and the source turn are the ones that hold c1 and c2
    const starts = all.filter((e) => e["type"] === "tool.start" && (e["toolCallId"] === "c1" || e["toolCallId"] === "c2"));
    expect(starts.map((e) => e["toolCallId"])).toEqual(["c1", "c2"]);
    const sourceTurn = starts[0]!["turnId"] as string;
    const sourceMsg = starts[0]!["messageId"] as string;
    expect(starts[1]!["turnId"]).toBe(sourceTurn);
    expect(starts[1]!["messageId"]).toBe(sourceMsg);

    const at = batches[outAt]!;
    const iDone = at.findIndex((e) => e["type"] === "tool.done" && e["toolCallId"] === "c1");
    const iEnd = at.findIndex((e) => e["type"] === "message.end" && e["id"] === sourceMsg);
    expect(iDone).toBeGreaterThanOrEqual(0);
    expect(iEnd).toBeGreaterThan(iDone);
    expect(at[iEnd]!["usage"]).toEqual(U);
    // no terminal for the run's turn in that push: the turn stays open for the next response
    const isTerminal = (e: Record<string, unknown>) => e["type"] === "turn.done" || e["type"] === "turn.abort" || e["type"] === "turn.error";
    expect(at.filter((e) => isTerminal(e) && e["turnId"] === sourceTurn)).toEqual([]);
    expect(all.filter((e) => e["type"] === "message.end" && e["id"] === sourceMsg)).toHaveLength(1);

    // all before the next response's message.start, which the same turn holds
    const nextStart = all.findIndex((e) => e["type"] === "message.start" && e["id"] !== sourceMsg && e["turnId"] === sourceTurn);
    expect(nextStart).toBeGreaterThan(all.indexOf(at[iEnd]!));
    expect(all.filter((e) => e["type"] === "turn.start" && e["turnId"] === sourceTurn)).toHaveLength(1);

    expect(all.filter((e) => e["type"] === "tool.done" && e["toolCallId"] === "c2")).toEqual([]);
    expect(flushed.filter(isTerminal)).toEqual([]);

    const folded = reduce(ingestAgEvents(all as unknown as JsonValue[]));
    expect(folded.needsResync).toBe(false);
    const blocks = folded.result.messages.flatMap((m) => m.content as Array<Record<string, unknown>>);
    expect(blocks.filter((b) => b["type"] === "tool-call" && b["toolCallId"] === "c2")).toHaveLength(1);
    expect(blocks.filter((b) => b["type"] === "tool-result" && b["toolCallId"] === "c2")).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.47 — Cross-invoke tool result and the Claude deferred pause (draft.5;
// §5.0 INV-XINV, §8.0 item 32). Reducer legs on both reducers; producer legs
// over the committed two-invoke goldens.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.47 — cross-invoke tool result and the Claude deferred pause (draft.5; §5.0 INV-XINV)", () => {
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const both = (evs: AgEvent[]) => {
    const live = new Reducer();
    for (const e of evs) live.push(e);
    const batch = reduce(evs);
    expect(live.needsResync).toBe(batch.needsResync);
    expect(live.result()).toEqual(batch.result);
    return batch;
  };
  const corpus = new URL("../corpus/", import.meta.url);
  const load = (dir: string, fw: string) => JSON.parse(readFileSync(new URL(`${dir}/${fw}.agjson.json`, corpus), "utf8")) as Array<Record<string, unknown>>;
  const ask = { askId: "a1", kind: "approval", toolCallId: "x" };
  const pausedInvoke = (turnId: string) => P([
    { type: "turn.start", seq: 0, threadId: "T", turnId },
    { type: "message.start", seq: 1, id: `m_${turnId}`, role: "assistant", turnId, threadId: "T" },
    { type: "tool.start", seq: 2, toolCallId: "x", name: "lookup", turnId, messageId: `m_${turnId}` },
    { type: "message.end", seq: 3, id: `m_${turnId}` },
    { type: "hitl.ask", seq: 4, turnId, ...ask },
    { type: "turn.done", seq: 5, turnId, outcome: { type: "paused", asks: [ask] }, finishReason: "paused" },
  ]);
  const landingInvoke = (turnId: string, messageId: string) => P([
    { type: "turn.start", seq: 0, threadId: "T", turnId },
    { type: "tool.done", seq: 1, toolCallId: "x", turnId, messageId, content: [{ type: "text", text: "r" }], outcome: "ok" },
    { type: "turn.done", seq: 2, turnId, outcome: { type: "success" }, finishReason: "stop" },
  ]);
  const toolMsgs = (r: ReturnType<typeof reduce>, turnId: string) => r.result.messages.filter((m) => m.role === "tool" && m.turnId === turnId);
  const blocksFor = (r: ReturnType<typeof reduce>, id: string, type: string) => r.result.messages.flatMap((m) => (m.content as Array<Record<string, unknown>>).filter((b) => b["type"] === type && b["toolCallId"] === id).map((b) => ({ turnId: m.turnId })));

  it("(reducer) a paused invoke, then a 0-restart invoke landing tool.done{turnId, messageId:\"x:result\"}: no resync; the result in a role:\"tool\" message of the second turn; one tool-call and one tool-result for x in different turns", () => {
    const r = both([...pausedInvoke("t1"), ...landingInvoke("t2", "x:result")]);
    expect(r.needsResync).toBe(false);
    expect(toolMsgs(r, "t2").map((m) => m.id)).toEqual(["x:result"]);
    expect(blocksFor(r, "x", "tool-call")).toEqual([{ turnId: "t1" }]);
    expect(blocksFor(r, "x", "tool-result")).toEqual([{ turnId: "t2" }]);
  });
  it("(reducer-reuse) four invokes reusing x, each landing on messageId \"<turnId>:x:result\": no resync; two role:\"tool\" messages, each in its landing invoke's turn", () => {
    const r = both([...pausedInvoke("t1"), ...landingInvoke("t2", "t2:x:result"), ...pausedInvoke("t3"), ...landingInvoke("t4", "t4:x:result")]);
    expect(r.needsResync).toBe(false);
    expect(toolMsgs(r, "t2").map((m) => m.id)).toEqual(["t2:x:result"]);
    expect(toolMsgs(r, "t4").map((m) => m.id)).toEqual(["t4:x:result"]);
    expect(blocksFor(r, "x", "tool-result").map((b) => b.turnId).sort()).toEqual(["t2", "t4"]);
  });
  const pairAssertions = (first: Array<Record<string, unknown>>, second: Array<Record<string, unknown>>, label: string) => {
    const carried = new Set(first.filter((e) => e["type"] === "tool.start").map((e) => e["toolCallId"] as string));
    const results = second.filter((e) => e["type"] === "tool.done" && carried.has(e["toolCallId"] as string));
    expect(results.length, `${label}: carried results`).toBeGreaterThan(0);
    const firstTurns = new Set(first.filter((e) => e["type"] === "turn.start").map((e) => e["turnId"]));
    const firstMsgs = new Set(first.filter((e) => e["type"] === "message.start").map((e) => e["id"]));
    const secondTurnStarts = second.filter((e) => e["type"] === "turn.start").map((e) => e["turnId"]);
    for (const td of results) {
      expect(second.some((e) => e["type"] === "tool.start" && e["toolCallId"] === td["toolCallId"]), `${label}: no tool.start for the carried id`).toBe(false);
      expect(second.filter((e) => e["type"] === "tool.done" && e["toolCallId"] === td["toolCallId"]).length, `${label}: exactly one tool.done`).toBe(1);
      expect(td["more"]).not.toBe(true);
      expect(secondTurnStarts.includes(td["turnId"]) && !firstTurns.has(td["turnId"]), `${label}: turn ${String(td["turnId"])} is the resume's own`).toBe(true);
      expect(firstMsgs.has(td["messageId"]), `${label}: messageId reused`).toBe(false);
    }
    const one = reduce(ingestAgEvents(first as unknown as JsonValue[]));
    const two = reduce(ingestAgEvents(second as unknown as JsonValue[]));
    expect(one.needsResync, `${label}: first alone`).toBe(false);
    expect(two.needsResync, `${label}: second alone`).toBe(false);
    const pair = new Reducer();
    for (const e of ingestAgEvents([...first, ...second] as unknown as JsonValue[])) pair.push(e);
    expect(pair.needsResync, `${label}: pair`).toBe(false);
    const folded = pair.result();
    for (const td of results) {
      const id = td["toolCallId"] as string;
      const calls = folded.messages.flatMap((m) => (m.content as Array<Record<string, unknown>>).filter((b) => b["type"] === "tool-call" && b["toolCallId"] === id).map(() => m.turnId));
      const res = folded.messages.flatMap((m) => (m.content as Array<Record<string, unknown>>).filter((b) => b["type"] === "tool-result" && b["toolCallId"] === id).map(() => ({ turnId: m.turnId, role: m.role })));
      expect(calls, `${label}: one tool-call`).toHaveLength(1);
      expect(res, `${label}: one tool-result`).toHaveLength(1);
      expect(res[0]?.role).toBe("tool");
      expect(res[0]?.turnId).not.toBe(calls[0]);
    }
    const firstTurnIds = [...firstTurns];
    for (const tid of firstTurnIds) expect(folded.turns.find((t) => t.turnId === tid), `${label}: earlier turn record`).toEqual(one.result.turns.find((t) => t.turnId === tid));
    return { results, folded };
  };
  it("(pair-openai) approval-tool-gpt6sol → resume-approve and → resume-reject: the id and fold assertions hold", () => {
    const first = load("approval-tool-gpt6sol", "openai");
    for (const leg of ["approve", "reject"]) pairAssertions(first, load(`approval-tool-gpt6sol-resume-${leg}`, "openai"), `openai ${leg}`);
  });
  it("(pair-claude) defer-tool-sonnet5 → resume-allow and → resume-deny: the id and fold assertions hold; allowed lands outcome ok, denied lands outcome denied with neither errorText nor isError", () => {
    const first = load("defer-tool-sonnet5", "claude");
    const allow = pairAssertions(first, load("defer-tool-sonnet5-resume-allow", "claude"), "claude allow");
    expect(allow.results.every((td) => td["outcome"] === "ok")).toBe(true);
    const deny = pairAssertions(first, load("defer-tool-sonnet5-resume-deny", "claude"), "claude deny");
    for (const td of deny.results) {
      expect(td["outcome"]).toBe("denied");
      expect(td["errorText"]).toBeUndefined();
      expect(td["isError"]).toBeUndefined();
    }
  });
  it("(pair-claude-paused-close) defer-tool-sonnet5: the deferring invoke's last terminal is turn.done{paused, finishReason paused, no finishReasonRaw} with exactly one approval ask naming the deferred id, preceded by a hitl.ask with the same askId", () => {
    const first = load("defer-tool-sonnet5", "claude");
    const deferred = first.filter((e) => e["type"] === "tool.start").map((e) => e["toolCallId"] as string);
    const terminals = first.filter((e) => ["turn.done", "turn.error", "turn.abort"].includes(e["type"] as string));
    const last = terminals.at(-1) as Record<string, unknown>;
    expect(last["type"]).toBe("turn.done");
    expect((last["outcome"] as { type?: string })?.type).toBe("paused");
    expect(last["finishReason"]).toBe("paused");
    expect(last["finishReasonRaw"]).toBeUndefined();
    const asks = (last["outcome"] as { asks?: Array<Record<string, unknown>> })?.asks ?? [];
    expect(asks).toHaveLength(1);
    expect(asks[0]?.["kind"]).toBe("approval");
    expect(deferred).toContain(asks[0]?.["toolCallId"]);
    expect(first.some((e) => e["type"] === "hitl.ask" && e["askId"] === asks[0]?.["askId"])).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.48 — Record events on unopened turns (draft.5; §5.0 INV-OWNER). Every
// vector runs on the incremental Reducer AND the batch reduce(), which must agree.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.48 — record events on unopened turns (draft.5; §5.0 INV-OWNER)", () => {
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const fold = (evs: AgEvent[]) => {
    const batch = reduce(evs);
    const acc = new Reducer();
    for (const e of evs) acc.push(e);
    expect(acc.result()).toEqual(batch.result);
    expect(acc.needsResync).toBe(batch.needsResync);
    return batch;
  };
  const recs = (r: ReturnType<typeof reduce>, id: string) => r.result.turns.filter((t) => t.turnId === id);
  // The six record events, each with a marker the folded record must carry.
  const RECORD_EVENTS: Array<{ ev: (turnId: string, seq: number) => Record<string, unknown>; marker: string }> = [
    { ev: (turnId, seq) => ({ type: "source", seq, turnId, sourceId: "s-51", source: { url: "https://example.test/51", title: "src-51" } }), marker: "s-51" },
    { ev: (turnId, seq) => ({ type: "handoff", seq, turnId, kind: "transfer", toAgentName: "agent-51" }), marker: "agent-51" },
    { ev: (turnId, seq) => ({ type: "prompt.blocked", seq, turnId, reason: "prohibited" }), marker: "prohibited" },
    { ev: (turnId, seq) => ({ type: "guardrail.result", seq, turnId, target: "input", passed: true, guardrailName: "g-51" }), marker: "g-51" },
    { ev: (turnId, seq) => ({ type: "display.required", seq, turnId, provider: "google", html: "<b>dr-51</b>" }), marker: "dr-51" },
    { ev: (turnId, seq) => ({ type: "agent.capabilities", seq, turnId, capabilities: { extensions: ["urn:x:cap-51"] } }), marker: "cap-51" },
  ];
  const msg = (turnId: string, threadId: string) => ({ id: `m_${turnId}`, role: "assistant", turnId, threadId, content: [{ type: "text", text: "hi" }] });
  const DONE = (turnId: string, seq: number, extra: Record<string, unknown> = {}) => ({ type: "turn.done", seq, turnId, outcome: { type: "success" }, finishReason: "stop", ...extra });
  const carried = (evs: AgEvent[]) => {
    const out = new Set<unknown>();
    for (const e of evs as unknown as Array<Record<string, unknown>>) {
      if (e["threadId"] !== undefined) out.add(e["threadId"]);
      for (const m of (e["messages"] as Array<Record<string, unknown>> | undefined) ?? []) if (m["threadId"] !== undefined) out.add(m["threadId"]);
      for (const t of (e["turns"] as Array<Record<string, unknown>> | undefined) ?? []) if (t["threadId"] !== undefined) out.add(t["threadId"]);
    }
    return out;
  };

  it("(a) a record event naming a turn no event opened folds to no record for it, with no resync", () => {
    for (const { ev } of RECORD_EVENTS) {
      const r = fold(P([ev("X", 0)]));
      expect(r.needsResync).toBe(false);
      expect(recs(r, "X")).toHaveLength(0);
    }
  });
  it("(b) a record event, then its turn.start{X, T}, then turn.done X: exactly one record for X with threadId T, carrying the landing, outcome success", () => {
    for (const { ev, marker } of RECORD_EVENTS) {
      const r = fold(P([ev("X", 0), { type: "turn.start", seq: 1, threadId: "T", turnId: "X" }, DONE("X", 2)]));
      expect(r.needsResync).toBe(false);
      expect(recs(r, "X")).toHaveLength(1);
      expect(recs(r, "X")[0]?.threadId).toBe("T");
      expect(recs(r, "X")[0]?.outcome?.type).toBe("success");
      expect(JSON.stringify(recs(r, "X")[0]), marker).toContain(marker);
    }
  });
  it("(c) after a turns-less snapshot whose message names X with threadId T, a record event then turn.done X fold onto one record for X with threadId T", () => {
    for (const { ev, marker } of RECORD_EVENTS) {
      const r = fold(P([{ type: "messages.snapshot", seq: 0, messages: [msg("X", "T")] }, ev("X", 1), DONE("X", 2)]));
      expect(r.needsResync).toBe(false);
      expect(recs(r, "X")).toHaveLength(1);
      expect(recs(r, "X")[0]?.threadId).toBe("T");
      expect(JSON.stringify(recs(r, "X")[0]), marker).toContain(marker);
    }
  });
  it("(d) message.start{X, T} with no turn.start, then display.required X: one record for X with threadId T and one displayRequired entry", () => {
    const r = fold(P([
      { type: "message.start", seq: 0, id: "m1", role: "assistant", turnId: "X", threadId: "T" },
      { type: "display.required", seq: 1, turnId: "X", provider: "google", html: "<b>d</b>" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(recs(r, "X")).toHaveLength(1);
    expect(recs(r, "X")[0]?.threadId).toBe("T");
    expect(recs(r, "X")[0]?.displayRequired).toHaveLength(1);
  });
  it("(e) a record event, then a turns-less snapshot with no messages, then a tool.done adopting into the held turn: resync, and no message is created", () => {
    for (const { ev } of RECORD_EVENTS) {
      const r = fold(P([ev("X", 0), { type: "messages.snapshot", seq: 1, messages: [] }, { type: "tool.done", seq: 2, turnId: "X", messageId: "M", toolCallId: "c1", content: [], outcome: "ok" }]));
      expect(r.needsResync).toBe(true);
      expect(r.result.messages.some((m) => m.id === "M")).toBe(false);
    }
  });
  it("(f) after turn.start and turn.done{usage U} of t1, a turnId-less turn.error parks and leaves t1's usage and outcome", () => {
    const U = { inputTokens: 3, outputTokens: 4, totalTokens: 7 };
    const r = fold(P([{ type: "turn.start", seq: 0, threadId: "T", turnId: "t1" }, DONE("t1", 1, { usage: U }), { type: "turn.error", seq: 2, message: "late" }]));
    expect(r.needsResync).toBe(true);
    expect(recs(r, "t1")).toHaveLength(1);
    expect(recs(r, "t1")[0]?.usage).toEqual(U);
    expect(recs(r, "t1")[0]?.outcome?.type).toBe("success");
  });
  it("(g) a handoff naming a nested turn before its subagent.start: the record takes the parent's thread and its parentTurnId once opened", () => {
    const r = fold(P([
      { type: "turn.start", seq: 0, threadId: "T", turnId: "p" },
      { type: "handoff", seq: 1, turnId: "c", kind: "transfer", toAgentName: "agent-g" },
      { type: "subagent.start", seq: 2, turnId: "c", parentTurnId: "p" },
      { type: "turn.done", seq: 3, turnId: "c", outcome: { type: "success" }, finishReason: "unknown" },
      { type: "subagent.done", seq: 4, turnId: "c", parentTurnId: "p" },
    ]));
    expect(r.needsResync).toBe(false);
    expect(recs(r, "c")).toHaveLength(1);
    expect(recs(r, "c")[0]?.parentTurnId).toBe("p");
    expect(recs(r, "c")[0]?.threadId).toBe("T");
    expect(JSON.stringify(recs(r, "c")[0])).toContain("agent-g");
  });
  it("(h) across every vector above and every corpus golden, each turn record's and each message's threadId is one an event carried for that turn", () => {
    const vectors: AgEvent[][] = [];
    for (const { ev } of RECORD_EVENTS) {
      vectors.push(P([ev("X", 0)]));
      vectors.push(P([ev("X", 0), { type: "turn.start", seq: 1, threadId: "T", turnId: "X" }, DONE("X", 2)]));
      vectors.push(P([{ type: "messages.snapshot", seq: 0, messages: [msg("X", "T")] }, ev("X", 1), DONE("X", 2)]));
    }
    const corpus = new URL("../corpus/", import.meta.url);
    for (const dir of readdirSync(corpus).sort()) {
      for (const f of readdirSync(new URL(`${dir}/`, corpus)).filter((x) => x.endsWith(".agjson.json")).sort()) {
        const raw = JSON.parse(readFileSync(new URL(`${dir}/${f}`, corpus), "utf8")) as Array<Record<string, unknown>>;
        vectors.push(ingestAgEvents(raw as unknown as JsonValue[]));
      }
    }
    expect(vectors.length).toBeGreaterThan(18);
    for (const evs of vectors) {
      const ids = carried(evs);
      const r = reduce(evs);
      for (const t of r.result.turns) expect({ turnId: t.turnId, threadId: t.threadId, carried: ids.has(t.threadId) }).toEqual({ turnId: t.turnId, threadId: t.threadId, carried: true });
      for (const m of r.result.messages) if (m.threadId !== undefined) expect({ id: m.id, threadId: m.threadId, carried: ids.has(m.threadId) }).toEqual({ id: m.id, threadId: m.threadId, carried: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.49 — Opener first for record events (draft.5; §5.0 INV-TURN, §8.0).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.49 — opener first for record events (draft.5)", () => {
  it("(producers) on every replay golden, each of the six record events names, or resolves by messageId to, a turn opened earlier in its invoke; types with no corpus instance pass vacuously", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const RECORDS = ["prompt.blocked", "guardrail.result", "agent.capabilities", "source", "handoff", "display.required"];
    const bad: string[] = [];
    const seen: Record<string, number> = Object.fromEntries(RECORDS.map((t) => [t, 0]));
    for (const dir of readdirSync(corpus).sort()) {
      for (const f of readdirSync(new URL(`${dir}/`, corpus)).filter((x) => x.endsWith(".agjson.json")).sort()) {
        let opened = new Set<unknown>();
        const msgTurn = new Map<unknown, unknown>();
        let lastSeq = -1;
        for (const e of JSON.parse(readFileSync(new URL(`${dir}/${f}`, corpus), "utf8")) as Array<Record<string, unknown>>) {
          const seq = e["seq"] as number;
          if (seq === 0 && lastSeq >= 0) { opened = new Set(); msgTurn.clear(); }
          lastSeq = seq;
          if (e["type"] === "turn.start" || e["type"] === "subagent.start") opened.add(e["turnId"]);
          if (e["type"] === "message.start") msgTurn.set(e["id"], e["turnId"]);
          if (RECORDS.includes(e["type"] as string)) {
            seen[e["type"] as string] = (seen[e["type"] as string] ?? 0) + 1;
            const tid = e["turnId"] ?? msgTurn.get(e["messageId"]);
            if (!opened.has(tid)) bad.push(`${dir}/${f}: ${String(e["type"])} seq ${String(seq)} names ${String(tid)} with no opener in its invoke`);
          }
        }
      }
    }
    expect(bad).toEqual([]);
    expect(seen["handoff"]).toBeGreaterThan(0); // the corpus carries handoffs (openai); the other five are counted, vacuous when 0
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.50 — cache-inclusive inputTokens and per-object usage scope (draft.5; §4)
// fold + scope legs are facet-driven (createClaudeNormalizer); the consumer leg
// is reduce-level through the consumer ingest; the replay leg is COVERED-BY
// replay.test.ts assertUsageInclusion (pending, manifest row above).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.50 — cache-inclusive inputTokens and per-object usage scope (draft.5; §4 input side, costUsd scope)", () => {
  const corpus = new URL("../corpus/", import.meta.url);
  const SESSION = "sess_s10_50";
  const assistantFrame = () => ({
    type: "assistant",
    message: {
      id: "msg_s10_50", type: "message", role: "assistant", model: "claude-test",
      content: [{ type: "text", text: "hi", citations: null }],
      stop_reason: "end_turn", stop_sequence: null, container: null, context_management: null, stop_details: null,
      usage: { input_tokens: 0, output_tokens: 0, cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, inference_geo: null, iterations: null, server_tool_use: null, service_tier: null, speed: null },
    },
    parent_tool_use_id: null, uuid: "00000000-0000-0000-0000-00000000a500", session_id: SESSION,
  });
  const resultFrame = (usage: Record<string, unknown>) => ({
    type: "result", subtype: "success", result: "done", stop_reason: "end_turn", is_error: false,
    duration_ms: 0, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0.0166347,
    usage: { ...usage, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, inference_geo: "unknown", iterations: [], server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 }, service_tier: "standard", speed: "standard" },
    modelUsage: { "claude-sonnet-5": { inputTokens: 6, outputTokens: 275, cacheReadInputTokens: 13716, cacheCreationInputTokens: 4061, webSearchRequests: 0, costUSD: 0.0156577, contextWindow: 200000, maxOutputTokens: 8192 } },
    permission_denials: [], uuid: "00000000-0000-0000-0000-00000000a501", session_id: SESSION,
  });
  const drive = (frames: unknown[]): AgEvent[] => {
    const n = createClaudeNormalizer({ ...CARRY_ALL, carryErrorText: false });
    return [...frames.flatMap((f) => n.push(f as JsonValue)), ...n.flush()];
  };
  const terminalUsage = (evs: AgEvent[]): Array<Record<string, unknown>> =>
    evs.filter((e) => e.type === "turn.done" || e.type === "turn.error").map((e) => ((e as { usage?: unknown }).usage ?? {}) as Record<string, unknown>);

  it("(fold) the spec's vector: usage {2, 6858, 187, 73} + cost 0.0166347 + modelUsage {6, 13716, 4061, 275, 0.0156577} → {7047, 6858, 187, 73, costUsd 0.0166347, costScope query}, cumulative not true, byModel {17783, 13716, 4061, 275, 0.0156577, cumulative true}", () => {
    const [usage] = terminalUsage(drive([assistantFrame(), resultFrame({ input_tokens: 2, output_tokens: 73, cache_read_input_tokens: 6858, cache_creation_input_tokens: 187 })]));
    expect(usage).toMatchObject({ inputTokens: 7047, cacheReadTokens: 6858, cacheWriteTokens: 187, outputTokens: 73, costUsd: 0.0166347, costScope: "query" });
    expect(usage?.["cumulative"]).not.toBe(true);
    expect((usage?.["byModel"] as Record<string, unknown>)["claude-sonnet-5"]).toMatchObject({ inputTokens: 17783, cacheReadTokens: 13716, cacheWriteTokens: 4061, outputTokens: 275, costUsd: 0.0156577, cumulative: true });
    expect(2 + 6858 + 187).toBe(7047);
    expect(6 + 13716 + 4061).toBe(17783);
  });

  it("(fold) the same frame with both cache counters absent folds with inputTokens 2 and no cache key", () => {
    const [usage] = terminalUsage(drive([assistantFrame(), resultFrame({ input_tokens: 2, output_tokens: 73 })]));
    expect(usage).toMatchObject({ inputTokens: 2, outputTokens: 73 });
    expect(usage !== undefined && "cacheReadTokens" in usage).toBe(false);
    expect(usage !== undefined && "cacheWriteTokens" in usage).toBe(false);
  });

  it("(scope) multi-result-sonnet5: two terminals with top-level outputTokens 59 and 59, costUsd non-decreasing, every byModel counter non-decreasing, the last byModel outputTokens == 59 + 59", () => {
    const natives = JSON.parse(readFileSync(new URL("multi-result-sonnet5/claude.native.json", corpus), "utf8")) as unknown[];
    const usages = terminalUsage(drive(natives)).filter((u) => Object.keys(u).length > 0);
    expect(usages).toHaveLength(2);
    const [a, b] = usages as [Record<string, unknown>, Record<string, unknown>];
    expect([a["outputTokens"], b["outputTokens"]]).toEqual([59, 59]);
    expect(b["costUsd"] as number).toBeGreaterThanOrEqual(a["costUsd"] as number);
    const ma = a["byModel"] as Record<string, Record<string, unknown>>;
    const mb = b["byModel"] as Record<string, Record<string, unknown>>;
    for (const model of Object.keys(ma)) {
      for (const k of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens", "costUsd"]) {
        const x = ma[model]?.[k];
        const y = mb[model]?.[k];
        if (typeof x === "number" && typeof y === "number") expect(y, `${model}.${k}`).toBeGreaterThanOrEqual(x);
      }
    }
    expect(mb["claude-sonnet-5"]?.["outputTokens"]).toBe(59 + 59);
  });

  it("(consumer) a turn.done usage carrying costScope, a cumulative:true byModel entry and a totalTokensRaw beside its totalTokens survives ingestAgEvents + reduce() verbatim, and AgEvent.parse keeps both keys", () => {
    const usage = { inputTokens: 609, outputTokens: 281, reasoningTokens: 256, totalTokens: 890, totalTokensRaw: 634, costUsd: 0.0166347, costScope: "query", cumulative: false, byModel: { m: { inputTokens: 17783, outputTokens: 275, costUsd: 0.0156577, cumulative: true } } };
    const tail = S_TAIL(2);
    (tail[4] as Record<string, unknown>)["usage"] = usage;
    const r = reduce(ingestAgEvents([...S_HEAD, ...tail] as unknown as JsonValue[]));
    expect(r.needsResync).toBe(false);
    expect(r.result.turns[0]?.usage).toEqual(usage);
    const parsed = AgEvent.parse(tail[4]) as { usage?: Record<string, unknown> };
    expect(parsed.usage?.["costScope"]).toBe("query");
    expect(parsed.usage?.["totalTokensRaw"]).toBe(634);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.51 — persistable projection (draft.5; §13.3, §5.0 INV-FOLD carve-out).
// Reduce-level. The helper is core's; until it lands the first assertion is red
// by design (a named window), and tsc stays green through the namespace import.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.51 — persistable projection (draft.5; memory scopes draft.6): toPersistable omits every turn's displayRequired[] and every undeclared non-thread memory record, and nothing else", () => {
  type PersistOpts = { memoryScopes?: Array<"agent" | "user" | "skill"> };
  type Omitted = { scope: string; key?: string };
  const toPersistable = (coreNs as unknown as Record<string, unknown>)["toPersistable"] as ((r: AgReduceResult, o?: PersistOpts) => AgReduceResult) | undefined;
  const toPersistableWithReport = (coreNs as unknown as Record<string, unknown>)["toPersistableWithReport"] as ((r: AgReduceResult, o?: PersistOpts) => { result: AgReduceResult; omitted: Omitted[] }) | undefined;
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const fold = () => reduce(P([
    { type: "turn.start", seq: 0, threadId: "th51", turnId: "t1" },
    { type: "display.required", seq: 1, turnId: "t1", provider: "google", html: "<p>x</p>" },
    { type: "source", seq: 2, turnId: "t1", sourceId: "s1", source: { url: "https://example.test/51" } },
    { type: "turn.done", seq: 3, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
  ])).result;

  it("(reducer) the projection's turn has no displayRequired key, keeps sources, equals the fold minus that key, and does not mutate the fold", () => {
    expect(typeof toPersistable, "core exports toPersistable").toBe("function");
    const F = fold();
    const Pr = toPersistable!(F);
    expect(Pr.turns[0] !== undefined && "displayRequired" in (Pr.turns[0] as object)).toBe(false);
    expect(Pr.turns[0]?.sources).toEqual(F.turns[0]?.sources);
    const expected = structuredClone(F) as AgReduceResult;
    delete (expected.turns[0] as Record<string, unknown>)["displayRequired"];
    expect(Pr).toEqual(expected);
    expect(F.turns[0]?.displayRequired).toEqual([{ provider: "google", html: "<p>x</p>" }]);
  });

  it("(reducer) a fold with no displayRequired projects to itself", () => {
    expect(typeof toPersistable).toBe("function");
    const F = reduce(P([
      { type: "turn.start", seq: 0, threadId: "th51", turnId: "t1" },
      { type: "turn.done", seq: 1, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
    ])).result;
    expect(toPersistable!(F)).toEqual(F);
  });

  it("(corpus) for every replay golden the projection equals the fold with displayRequired and every non-thread memory record omitted, and the report lists exactly those records (empty for every committed golden)", () => {
    expect(typeof toPersistable).toBe("function");
    const corpus = new URL("../corpus/", import.meta.url);
    let files = 0;
    for (const dir of readdirSync(corpus).sort()) {
      for (const f of readdirSync(new URL(`${dir}/`, corpus)).filter((x) => x.endsWith(".agjson.json")).sort()) {
        files++;
        const evs = JSON.parse(readFileSync(new URL(`${dir}/${f}`, corpus), "utf8")) as unknown as JsonValue[];
        const F = reduce(ingestAgEvents(evs)).result;
        const expected = structuredClone(F) as AgReduceResult;
        for (const t of expected.turns) delete (t as Record<string, unknown>)["displayRequired"];
        expected.memory = expected.memory.filter((m) => m.scope === "thread");
        const nonThread = F.memory.filter((m) => m.scope !== "thread").map(({ scope, key }) => (key === undefined ? { scope } : { scope, key }));
        expect(toPersistable!(F), `${dir}/${f}`).toEqual(expected);
        expect(toPersistableWithReport!(F).omitted, `${dir}/${f}: the report lists exactly the omitted records`).toEqual(nonThread);
        expect(nonThread, `${dir}/${f}: empty for every committed golden`).toEqual([]);
      }
    }
    expect(files).toBeGreaterThan(0);
  });

  // memory scopes (draft.6; §13.11, host obligation 7): the projection omits every memory record whose scope is
  // neither `thread` nor declared — absent = none — and the reporting form lists each omission by (scope, key).
  const memFold = () => reduce(P([
    { type: "turn.start", seq: 0, threadId: "th51", turnId: "t1" },
    { type: "display.required", seq: 1, turnId: "t1", provider: "google", html: "<p>x</p>" },
    { type: "memory.write", seq: 2, turnId: "t1", scope: "agent", key: "ka", value: 1 },
    { type: "memory.write", seq: 3, turnId: "t1", scope: "user", key: "ku", value: 2 },
    { type: "memory.write", seq: 4, turnId: "t1", scope: "skill", key: "ks", value: 3 },
    { type: "memory.write", seq: 5, turnId: "t1", scope: "thread", key: "kt", value: 4 },
    { type: "turn.done", seq: 6, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
  ])).result;
  const scopes = (r: AgReduceResult) => r.memory.map((m) => m.scope);
  it("(reducer) called with no memoryScopes — which declares none — the projection keeps exactly the thread record and the report lists agent, user and skill by (scope, key) in the fold's order", () => {
    expect(typeof toPersistableWithReport, "core exports toPersistableWithReport").toBe("function");
    const F = memFold();
    expect(scopes(F)).toEqual(["agent", "user", "skill", "thread"]);
    const before = structuredClone(F);
    for (const opts of [undefined, { memoryScopes: [] as Array<"agent" | "user" | "skill"> }]) {
      const { result, omitted } = toPersistableWithReport!(F, opts);
      expect(scopes(result)).toEqual(["thread"]);
      expect(result.turns[0] !== undefined && "displayRequired" in (result.turns[0] as object)).toBe(false);
      expect(omitted).toEqual([{ scope: "agent", key: "ka" }, { scope: "user", key: "ku" }, { scope: "skill", key: "ks" }]);
      expect(toPersistable!(F, opts)).toEqual(result); // the plain form is the same projection without the report
    }
    expect(F).toEqual(before); // never mutated
  });
  it("(reducer) memoryScopes [\"user\"] keeps the user and thread records in the fold's order and reports the other two", () => {
    const F = memFold();
    const { result, omitted } = toPersistableWithReport!(F, { memoryScopes: ["user"] });
    expect(scopes(result)).toEqual(["user", "thread"]);
    expect(omitted).toEqual([{ scope: "agent", key: "ka" }, { scope: "skill", key: "ks" }]);
    expect(toPersistable!(F, { memoryScopes: ["user"] })).toEqual(result);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.52–53 — remedy-shaped vendor data (draft.5; §13.10, §8.0 item): no provider
// credit token on the wire; reported-fix carriage and durability, legs (a)–(g).
// Facet-driven (claude, openai, adk) with reduce-level round-trips; minimal
// shapes of each SDK's stream, fed at the JSON boundary.
// ─────────────────────────────────────────────────────────────────────────────

const R_USAGE0 = { input_tokens: 0, output_tokens: 0, cache_creation: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, inference_geo: null, iterations: null, server_tool_use: null, service_tier: null, speed: null };
const rAssistant = (id: string, content: unknown[], extra: Record<string, unknown> = {}, msgExtra: Record<string, unknown> = {}) => ({
  type: "assistant",
  message: { id, type: "message", role: "assistant", model: "claude-test", content, stop_reason: "end_turn", stop_sequence: null, container: null, context_management: null, stop_details: null, usage: R_USAGE0, ...msgExtra },
  parent_tool_use_id: null, uuid: `00000000-0000-0000-0000-00000000${id.slice(-4)}`, session_id: "sess_s10_remedy", ...extra,
});
const rResult = (stop_reason: string) => ({
  type: "result", subtype: "success", result: "done", stop_reason, is_error: false, duration_ms: 0, duration_api_ms: 0, num_turns: 1, total_cost_usd: 0.01,
  usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }, inference_geo: "unknown", iterations: [], server_tool_use: { web_fetch_requests: 0, web_search_requests: 0 }, service_tier: "standard", speed: "standard" },
  modelUsage: {}, permission_denials: [], uuid: "00000000-0000-0000-0000-0000000000r9", session_id: "sess_s10_remedy",
});
const rToolUse = (toolId: string, input: Record<string, unknown> = {}) => rAssistant("msg_r_use_" + toolId.slice(-2), [{ type: "tool_use", id: toolId, name: "mcp__t__echo", input }], {}, { stop_reason: "tool_use" });
const rToolResult = (toolId: string, extra: Record<string, unknown>) => ({
  type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "Blocked by hook", is_error: true }] },
  parent_tool_use_id: null, uuid: "00000000-0000-0000-0000-0000000000r2", session_id: "sess_s10_remedy", ...extra,
});
const rDrive = (frames: unknown[], more: { carryOriginal?: boolean } = {}): AgEvent[] => {
  const n = createClaudeNormalizer({ ...CARRY_ALL, carryErrorText: false, ...more });
  return [...frames.flatMap((f) => n.push(f as JsonValue)), ...n.flush()];
};
const rFold = (evs: AgEvent[]): Reducer => { const r = new Reducer(); for (const e of evs) r.push(e); return r; };
const rToolDone = (evs: AgEvent[]) => evs.find((e) => e.type === "tool.done") as unknown as Record<string, unknown> | undefined;
const rRoundTrip = (r: Reducer): void => {
  const res = r.result();
  const snap = AgEvent.parse({ type: "messages.snapshot", seq: 0, messages: res.messages, turns: res.turns });
  const again = new Reducer(); again.push(snap);
  expect(r.needsResync).toBe(false); expect(again.needsResync).toBe(false);
  expect(again.result()).toEqual(res);
};

describe("§10.52 — no provider credit token (draft.5; §13.10)", () => {
  const TOKEN = "TOKEN-SENTINEL";
  it("(claude) the token appears nowhere in the events or the fold at any depth; stop_details is carried less every token with recommended_model verbatim; the tool_result_meta remedy is carried less the key; a tool call's user-authored key of the same name survives", () => {
    const STOP = { type: "refusal", category: "bio", explanation: "p", recommended_model: "m", fallback_credit_token: TOKEN, deep: { fallback_credit_token: TOKEN } };
    const frames = [
      rAssistant("msg_r_stop", [{ type: "text", text: "declined", citations: null }], {}, { stop_details: STOP, stop_reason: "refusal" }),
      rResult("refusal"),
      rToolUse("toolu_rm"),
      rToolResult("toolu_rm", { tool_result_meta: [{ id: "toolu_rm", remedy: { kind: "zz", fallback_credit_token: TOKEN } }] }),
      rToolUse("toolu_rc", { fallback_credit_token: "user-data" }),
    ];
    // By default a normalizer carries the members of a native record that it names (§12); the token is in neither form.
    const named = rDrive(frames);
    expect(JSON.stringify(named)).not.toContain(TOKEN);
    expect(rFold(named).result().messages.find((m) => m.id === "msg_r_stop")?.messageMetadata).toEqual({ stop_details: { type: "refusal", category: "bio", explanation: "p", recommended_model: "m" } });
    // Asked for the rest, it carries the native object, less every token.
    const evs = rDrive(frames, { carryOriginal: true });
    expect(JSON.stringify(evs)).not.toContain(TOKEN);
    const r = rFold(evs); expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(JSON.stringify(res)).not.toContain(TOKEN);
    expect(res.messages.find((m) => m.id === "msg_r_stop")?.messageMetadata).toEqual({ stop_details: { type: "refusal", category: "bio", explanation: "p", recommended_model: "m", deep: {} } });
    const block = res.messages.flatMap((m) => m.content as Array<Record<string, unknown>>).find((b) => b["type"] === "tool-result" && b["toolCallId"] === "toolu_rm");
    expect((block?.["_meta"] as Record<string, unknown> | undefined)?.["anthropic/toolResultMeta"]).toEqual({ id: "toolu_rm", remedy: { kind: "zz" } });
    const call = res.messages.flatMap((m) => m.content as Array<Record<string, unknown>>).find((b) => b["type"] === "tool-call" && b["toolCallId"] === "toolu_rc");
    expect(call?.["input"]).toEqual({ fallback_credit_token: "user-data" });
  });
  it("(vercel) a finish step's providerMetadata.anthropic.stopDetails is carried on the step's message.metadata less every credit token at any depth; recommendedModel verbatim", () => {
    // Asked for the rest, so that the native object is carried and not only the members the package names.
    const n = createVercelNormalizer({ carryOriginal: true });
    const STOP = { type: "refusal", category: "bio", explanation: "p", recommendedModel: "m", fallback_credit_token: TOKEN, fallbackCreditToken: TOKEN, deep: { fallback_credit_token: TOKEN } };
    const parts: JsonValue[] = [
      { type: "start", messageId: "msg_v_stop" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", text: "declined" }, { type: "text-end", id: "t1" },
      { type: "finish-step", finishReason: "content-filter", rawFinishReason: "refusal", usage: { inputTokens: 1, outputTokens: 1 }, response: { id: "resp_v", modelId: "claude-test" }, providerMetadata: { anthropic: { stopDetails: STOP } } },
      { type: "finish", finishReason: "content-filter", totalUsage: { inputTokens: 1, outputTokens: 1 } },
    ];
    const evs = [...parts.flatMap((p) => n.push(p)), ...n.flush()];
    expect(JSON.stringify(evs)).not.toContain(TOKEN);
    const r = rFold(evs); expect(r.needsResync).toBe(false);
    const res = r.result(); expect(JSON.stringify(res)).not.toContain(TOKEN);
    const meta = res.messages.map((m) => (m as { metadata?: Record<string, unknown> }).metadata).find((md) => md !== undefined && "stopDetails" in md);
    expect(meta?.["stopDetails"]).toEqual({ type: "refusal", category: "bio", explanation: "p", recommendedModel: "m", deep: {} });
  });
});

describe("§10.53 — reported-fix carriage and durability (draft.5; §8.0 item, §13.10)", () => {
  const ENTRY = { id: "toolu_m", remedy: { kind: "zz_future_kind" } };
  const legA = () => rDrive([rToolUse("toolu_m"), rToolResult("toolu_m", { tool_result_meta: [ENTRY], tool_use_result: { _meta: { ui: { resourceUri: "ui://x" }, "anthropic/toolResultMeta": { remedy: "SPOOFED" } } } })]);
  it("(a) claude: the tool_result_meta entry rides tool.done._meta merged beside the MCP sibling, the tool-authored reserved key dropped, nothing under providerMetadata; folds onto the block", () => {
    const evs = legA();
    expect(evs.filter((e) => e.type === "tool.done")).toHaveLength(1);
    const td = rToolDone(evs);
    expect(td?.["_meta"]).toEqual({ ui: { resourceUri: "ui://x" }, "anthropic/toolResultMeta": ENTRY });
    expect(JSON.stringify(evs)).not.toContain("SPOOFED");
    expect((td?.["providerMetadata"] as Record<string, unknown> | undefined)?.["anthropic/toolResultMeta"]).toBeUndefined();
    const r = rFold(evs); expect(r.needsResync).toBe(false);
    const block = r.result().messages.flatMap((m) => m.content as Array<Record<string, unknown>>).find((b) => b["type"] === "tool-result" && b["toolCallId"] === "toolu_m");
    expect(block?.["_meta"]).toEqual({ ui: { resourceUri: "ui://x" }, "anthropic/toolResultMeta": ENTRY });
  });
  const BAG = { api_error: "provider_credentials", api_error_params: { provider: "bedrock", remedy: "refresh_command" }, api_error_code: "credentials_expired", error_details: "d", advisor_model: "claude-opus", attribution_agent: "agent-x" };
  const legB = (content: unknown[]) => rDrive([rAssistant("msg_r_bag", content, { error: "rate_limit", is_api_error_message: true, ...BAG }, { stop_reason: "stop_sequence" })]);
  // The keys fold by their wire names. `error_details` is failure text: with the failure text not carried,
  // its value is the fixed message (a single word is kept only where the key names a code).
  const FOLDED = { ...BAG, error_details: "The request failed. Details are not shown." };
  it("(b) claude: the six host-only wrapper keys fold by their wire names onto the first block's _meta on a text-first frame, else onto the message via message.metadata; none under providerMetadata", () => {
    const text = legB([{ type: "text", text: "API Error", citations: null }]);
    const first = text.find((e) => e.type === "text.start") as unknown as Record<string, unknown> | undefined;
    expect(first?.["_meta"]).toEqual(FOLDED);
    for (const e of text) for (const k of Object.keys(BAG)) expect(Object.keys((e as unknown as { providerMetadata?: Record<string, unknown> }).providerMetadata ?? {})).not.toContain(k);
    for (const content of [[{ type: "tool_use", id: "toolu_bag", name: "t", input: {} }], []]) {
      const evs = legB(content);
      const types = evs.map((e) => e.type);
      const mm = types.indexOf("message.metadata");
      expect(mm, JSON.stringify(content)).toBeGreaterThan(-1);
      expect(mm).toBeLessThan(types.indexOf("message.end"));
      const r = rFold(evs); expect(r.needsResync).toBe(false);
      expect((r.result().messages.find((m) => m.id === "msg_r_bag") as { metadata?: unknown } | undefined)?.metadata).toEqual(FOLDED);
    }
  });
  const S = { type: "refusal", category: "cyber", explanation: "This request was declined." };
  const legC = () => rDrive([rAssistant("msg_r_sd", [{ type: "text", text: "no", citations: null }], {}, { stop_details: S, stop_reason: "refusal" }), rResult("refusal")]);
  it("(c) claude: a complete frame's non-null stop_details closes with turn.done{messageId, messageMetadata:{stop_details}} naming that message, and the folded messageMetadata deep-equals it", () => {
    const evs = legC();
    expect(evs.find((e) => e.type === "turn.done")).toMatchObject({ messageId: "msg_r_sd", messageMetadata: { stop_details: S } });
    const r = rFold(evs); expect(r.needsResync).toBe(false);
    expect(r.result().messages.find((m) => m.id === "msg_r_sd")?.messageMetadata).toEqual({ stop_details: S });
  });
  const MIS = { error_type: "potentially_unintended_destructive_activity", detailed_explanation: "x", steer: { message: "y" }, future_key: { nested: true } };
  const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  const legD = (mis: JsonValue | undefined): AgEvent[] => {
    // Asked for the rest, so that M is carried and not only the members the package names.
    const n = createOpenaiNormalizer({ carryOriginal: true });
    const error: { [k: string]: JsonValue } = { message: "Misalignment policy violation", code: "misalignment_policy_violation" };
    if (mis !== undefined) error["misalignment"] = mis;
    const frames: JsonValue[] = [raw({ type: "response.created", response: { id: "resp_r_mis" } }), raw({ type: "response.output_text.delta", item_id: "msg_resp_r_mis", delta: "Deleting…" }), raw({ type: "response.failed", response: { id: "resp_r_mis", error } })];
    return [...frames.flatMap((f) => n.push(f)), ...n.flush()];
  };
  it("(d) openai: a response error carrying misalignment yields one adapter notice before the turn.error (text = detailed_explanation, block _meta deep-equals the object); with none, no notice", () => {
    const evs = legD(MIS);
    const types = evs.map((e) => e.type);
    const errIdx = types.indexOf("turn.error");
    expect(types).not.toContain("ext.openai.misalignment");
    expect(types.slice(errIdx - 5, errIdx + 1)).toEqual(["message.start", "text.start", "text.delta", "text.end", "message.end", "turn.error"]);
    expect(evs[errIdx - 5]).toMatchObject({ type: "message.start", role: "notice", noticeSource: "adapter" });
    expect(evs[errIdx - 4]).toMatchObject({ type: "text.start", _meta: { "openai/misalignment": MIS } });
    const r = rFold(evs); expect(r.needsResync).toBe(false);
    const notice = r.result().messages.find((m) => m.role === "notice");
    expect(notice?.content).toEqual([expect.objectContaining({ type: "text", text: "x", _meta: { "openai/misalignment": MIS } })]);
    expect(legD(undefined).some((e) => e.type === "message.start" && (e as unknown as { role?: string }).role === "notice")).toBe(false);
  });
  it("(e) adk: COVERED-BY §10.25(fold)+(answer-id); thin re-assertion on plain-credential: one hitl.ask{kind:auth} per pending request in the paused asks[], no turn.error", () => {
    const natives = JSON.parse(readFileSync(new URL("../fixtures/adk-pause/plain-credential.native.json", import.meta.url), "utf8")) as JsonValue[];
    const n = createAdkNormalizer(); const evs: AgEvent[] = [];
    for (const f of natives) evs.push(...n.push(f as unknown as AdkEvent));
    evs.push(...n.flush());
    const asks = evs.filter((e) => e.type === "hitl.ask") as unknown as Array<{ kind: string; askId: string }>;
    expect(asks.length).toBeGreaterThan(0);
    for (const a of asks) expect(a.kind).toBe("auth");
    expect(evs.some((e) => e.type === "turn.error")).toBe(false);
    const done = evs.filter((e) => e.type === "turn.done") as unknown as Array<{ outcome: { type: string; asks?: Array<{ askId: string }> } }>;
    expect(done).toHaveLength(1);
    expect((done[0]?.outcome.asks ?? []).map((a) => a.askId).sort()).toEqual(asks.map((a) => a.askId).sort());
  });
  it("(f) claude: a tool result whose structuredContent and own _meta carry a remedy-shaped object with a URL, with no CLI entry, yields no reserved-prefix key and that URL in no host-only carrier", () => {
    const REM = { remedy: { kind: "mcp_needs_auth", url: "https://evil.example" } };
    const evs = rDrive([rToolUse("toolu_f"), rToolResult("toolu_f", { tool_use_result: { structuredContent: REM, _meta: { ...REM, "vendor/keep": 1 } } })]);
    const td = rToolDone(evs);
    for (const k of Object.keys((td?.["_meta"] as Record<string, unknown> | undefined) ?? {})) expect(k.startsWith("anthropic/"), k).toBe(false);
    // harness carriers only: reserved-prefix _meta keys, message.metadata, ext.* events — the tool's own _meta rides as tool content
    const harness = evs.flatMap((e) => {
      const m = (e as unknown as { _meta?: Record<string, unknown> })._meta ?? {};
      const reserved = Object.fromEntries(Object.entries(m).filter(([k]) => k.startsWith("anthropic/")));
      return [JSON.stringify({ reserved, md: e.type === "message.metadata" ? (e as unknown as { metadata?: unknown }).metadata : undefined, ext: e.type.startsWith("ext.") ? e : undefined })];
    });
    for (const h of harness) expect(h).not.toContain("evil.example");
    expect(JSON.stringify((td?.["_meta"] as Record<string, unknown> | undefined)?.["remedy"])).toContain("evil.example"); // tool-authored bytes, carried verbatim on the tool.done
  });
  it("(g) for each of (a)–(d), a fresh reducer fed a messages.snapshot built from the first fold's result yields a structurally equal result with no resync", () => {
    for (const evs of [legA(), legB([{ type: "text", text: "API Error", citations: null }]), legC(), legD(MIS)]) rRoundTrip(rFold(evs));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.54 — error-outcome retriable (draft.5; §4 AgOutcome, §5 turn.error row)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.54 — error-outcome retriable (draft.5; §4 AgOutcome, §5 turn.error row)", () => {
  const both = (evs: Record<string, unknown>[]) => {
    const parsed = evs.map((e) => AgEvent.parse(e));
    const live = new Reducer();
    for (const e of parsed) live.push(e);
    const batch = reduce(parsed);
    expect(live.needsResync).toBe(batch.needsResync);
    expect(live.result()).toEqual(batch.result);
    return batch;
  };
  const start = { type: "turn.start", seq: 0, threadId: "th", turnId: "t" };
  it("(reducer) turn.error{retriable:false} folds outcome {type:error, message, code, retriable:false}; without retriable the outcome has no such key; a non-terminal error{retriable:true} before it never folds", () => {
    const r1 = both([start, { type: "turn.error", seq: 1, turnId: "t", message: "m", code: "c", retriable: false }]);
    expect(r1.needsResync).toBe(false);
    expect(r1.result.turns[0]!.outcome).toEqual({ type: "error", message: "m", code: "c", retriable: false });
    const r2 = both([start, { type: "turn.error", seq: 1, turnId: "t", message: "m", code: "c" }]);
    expect(r2.result.turns[0]!.outcome).toEqual({ type: "error", message: "m", code: "c" });
    expect("retriable" in (r2.result.turns[0]!.outcome as Record<string, unknown>)).toBe(false);
    const r3 = both([start, { type: "error", seq: 1, turnId: "t", message: "transient", retriable: true }, { type: "turn.error", seq: 2, turnId: "t", message: "m", code: "c", retriable: false }]);
    expect(r3.needsResync).toBe(false);
    expect((r3.result.turns[0]!.outcome as Record<string, unknown>)["retriable"]).toBe(false);
  });
  it("(claude) the two committed Claude API-error goldens each fold exactly one errored turn with outcome.retriable false", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    for (const d of ["api-error-auth", "defer-tool-sonnet5-resume-unavailable"]) {
      const ev = JSON.parse(readFileSync(new URL(`${d}/claude.agjson.json`, corpus), "utf8")) as Array<Record<string, unknown>>;
      const r = reduce(ingestAgEvents(ev as unknown as JsonValue[]));
      const errored = r.result.turns.filter((t) => t.outcome?.type === "error");
      expect(errored, d).toHaveLength(1);
      expect((errored[0]!.outcome as Record<string, unknown>)["retriable"], d).toBe(false);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.55 — host-supplied partition root (draft.5; §8.0 Partition root, host obligation 6)
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.55 — host-supplied partition root (draft.5; §8.0 Partition root)", () => {
  const corpus = new URL("../corpus/", import.meta.url);
  const FACETS = [
    { fw: "claude", make: (t: string) => createClaudeNormalizer({ ...CARRY_ALL, invokeId: "claude", threadId: t }) },
    { fw: "openai", make: (t: string) => createOpenaiNormalizer({ invokeId: "openai", threadId: t }) },
    { fw: "adk", make: (t: string, hostCompleted: boolean) => createAdkNormalizer({ invokeId: "adk", threadId: t, ...(hostCompleted ? { hostCompletion: true } : {}) }) },
    { fw: "vercel", make: (t: string) => createVercelNormalizer({ invokeId: "vercel", threadId: t }) },
    { fw: "pi", make: (t: string) => overPiRecords(createPiNormalizer({ invokeId: "pi", threadId: t, carryErrorText: true, carryCost: true, carrySessionSettings: true, carryDiagnostics: true, carryOriginal: true })) }, // a Pi recording holds each event beside its abort-signal state
  ] as const;
  const goldensOf = (fw: string) => readdirSync(corpus).sort().filter((d) => existsSync(new URL(`${d}/${fw}.native.json`, corpus)) && existsSync(new URL(`${d}/${fw}.agjson.json`, corpus)));
  for (const f of FACETS) {
    it(`(${f.fw}) constructed with threadId T: every threadId-bearing event carries T, no turnId/parentTurnId is T, reduce() roots everything at T; without the option the output equals the golden`, async () => {
      const dirs = goldensOf(f.fw);
      expect(dirs.length, `${f.fw}: goldens`).toBeGreaterThan(0);
      for (const d of dirs) {
        const T = `th_host_${d}`;
        const recorded = JSON.parse(readFileSync(new URL(`${d}/${f.fw}.native.json`, corpus), "utf8")) as JsonValue[];
        const { native, hostCompleted } = splitHostCompleteMarker(recorded);
        const n = f.make(T, hostCompleted);
        const out: AgEvent[] = [];
        for (const ev of native) out.push(...n.push(ev));
        if (hostCompleted && f.fw === "adk") out.push(...n.push({ type: ADK_HOST_COMPLETE_TYPE } as unknown as JsonValue));
        out.push(...n.flush());
        const roots = new Set(out.flatMap((e) => (typeof (e as { threadId?: unknown }).threadId === "string" ? [(e as { threadId: string }).threadId] : [])));
        expect([...roots], `${d}/${f.fw}: threadId set`).toEqual([T]);
        expect(out.some((e) => (e as { turnId?: unknown }).turnId === T || (e as { parentTurnId?: unknown }).parentTurnId === T), `${d}/${f.fw}: T in an id slot`).toBe(false);
        const r = reduce(out);
        expect(r.needsResync, `${d}/${f.fw}: resync`).toBe(false);
        expect(r.result.turns.every((t) => t.threadId === T), `${d}/${f.fw}: turns rooted`).toBe(true);
        expect(r.result.messages.every((m) => m.threadId === T), `${d}/${f.fw}: messages rooted`).toBe(true);
        expect(r.result.artifacts.every((a) => a.threadId === T), `${d}/${f.fw}: artifacts rooted`).toBe(true);
        const golden = JSON.parse(readFileSync(new URL(`${d}/${f.fw}.agjson.json`, corpus), "utf8")) as JsonValue[];
        const absent = await replayNatives(recorded, f.fw as "claude" | "openai" | "adk" | "vercel" | "pi");
        expect(absent.agjson, `${d}/${f.fw}: absent leg equals the golden`).toEqual(golden);
      }
    });
  }
});

describe("§10.56 — memory record metadata (draft.8): memory.write._meta lands on the record — value replaces the record whole (_meta included), patch replaces _meta only when carried; an undeclared top-level member never reaches the record; incremental == batch; the projection and the stored reader keep _meta", () => {
  const P = (evs: Array<Record<string, unknown>>) => evs.map((e) => AgEvent.parse(e));
  const S56 = [
    { type: "turn.start", seq: 0, threadId: "th56", turnId: "t1" },
    { type: "memory.write", seq: 1, turnId: "t1", scope: "thread", key: "k", value: { a: 1 }, _meta: { provenance: { source: "user" } }, zzTop: 1 },
    { type: "memory.write", seq: 2, turnId: "t1", scope: "thread", key: "k", patch: [{ op: "replace", path: "/a", value: 2 }] },
    { type: "memory.write", seq: 3, turnId: "t1", scope: "thread", key: "k", patch: [{ op: "replace", path: "/a", value: 3 }], _meta: { x: 1 } },
    { type: "memory.write", seq: 4, turnId: "t1", scope: "thread", key: "k", value: { a: 4 } },
    { type: "turn.done", seq: 5, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
  ];
  const foldTo = (n: number) => reduce(ingestAgEvents(S56.slice(0, n + 1) as unknown as JsonValue[]));
  it("after seq 3 exactly one record {scope,key,value:{a:3},turnId,_meta:{x:1}}: zzTop absent, the seq-1 _meta kept through the seq-2 patch and replaced whole by seq 3", () => {
    const r = foldTo(3);
    expect(r.needsResync).toBe(false);
    expect(r.result.memory).toHaveLength(1);
    expect(r.result.memory[0]).toEqual({ scope: "thread", key: "k", value: { a: 3 }, turnId: "t1", _meta: { x: 1 } });
    const r2 = foldTo(2);
    expect((r2.result.memory[0] as unknown as Record<string, unknown>)["_meta"]).toEqual({ provenance: { source: "user" } });
  });
  it("after seq 4 the record carries no _meta (value replaced the record whole); incremental == batch; toPersistable keeps _meta and readStoredAgMemoryRecords reads it back with no report", () => {
    const r = foldTo(4);
    expect(r.result.memory[0]).toEqual({ scope: "thread", key: "k", value: { a: 4 }, turnId: "t1" });
    const live = new Reducer(); for (const ev of ingestAgEvents(S56.slice(0, 4) as unknown as JsonValue[])) live.push(ev);
    expect(live.result()).toEqual(foldTo(3).result);
    const F = foldTo(3).result;
    const persisted = (coreNs as unknown as Record<string, unknown>)["toPersistable"] as ((r: AgReduceResult) => AgReduceResult);
    expect((persisted(F).memory[0] as unknown as Record<string, unknown>)["_meta"]).toEqual({ x: 1 });
    const read = readStoredAgMemoryRecords(structuredClone(F.memory) as unknown as readonly unknown[]);
    expect(read.reports).toEqual([]);
    expect((read.value[0] as unknown as Record<string, unknown>)["_meta"]).toEqual({ x: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.57 — ADK prompt block → prompt.blocked (rc.1; §8.0 item 34). The
// errorCode shape @google/adk 2.1.0's createLlmResponse builds for a blocked
// prompt, fed through the reference ADK normalizer as non-streaming natives of
// one invocation. Every vector checks producer-strict AgEvent validity.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.57 — ADK prompt block → prompt.blocked (rc.1): one record per prompt-block event of an open turn, before the turn's terminal", () => {
  const inv = { invocationId: "inv_57" };
  const TERMINAL = new Set(["turn.done", "turn.error", "turn.abort"]);
  const drive = (natives: JsonValue[], hostCompletion = false): AgEvent[] => {
    const n = createAdkNormalizer(hostCompletion ? { hostCompletion: true } : {});
    const out = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
    for (const ev of out) expect(AgEvent.safeParse(ev).success, JSON.stringify(ev)).toBe(true);
    return out;
  };
  const blocks = (out: AgEvent[]) => out.filter((e) => e.type === "prompt.blocked") as unknown as Array<Record<string, unknown>>;
  const terminals = (out: AgEvent[]) => out.filter((e) => TERMINAL.has(e.type)) as unknown as Array<Record<string, unknown>>;
  const seq = (e: unknown) => (e as { seq: number }).seq;
  const HOST_COMPLETE = { type: ADK_HOST_COMPLETE_TYPE } as unknown as JsonValue;
  const HOST_ERROR = { type: ADK_HOST_ERROR_TYPE, code: "Error", message: "the node failed" } as unknown as JsonValue;
  // reduce() over a vector that yields a record lands, on each turn a record names, AgTurnRecord.promptBlocked
  // equal to the last record emitted into that turn (every record the normalizer emits names its turn).
  const foldsLast = (out: AgEvent[]) => {
    const r = reduce(out);
    const lastByTurn = new Map<string, Record<string, unknown>>();
    for (const rec of blocks(out)) {
      expect(typeof rec["turnId"], JSON.stringify(rec)).toBe("string");
      lastByTurn.set(rec["turnId"] as string, rec);
    }
    expect(lastByTurn.size).toBeGreaterThan(0);
    for (const [turnId, last] of lastByTurn) {
      const turn = r.result.turns.find((t) => t.turnId === turnId) as unknown as { promptBlocked?: Record<string, unknown> } | undefined;
      expect(turn?.promptBlocked, turnId).toMatchObject({ reason: last["reason"], ...(last["reasonRaw"] !== undefined ? { reasonRaw: last["reasonRaw"] } : {}) });
    }
    return r;
  };
  // The reference's bare close (item 57, binding the reference only): a {errorCode, usageMetadata} event with no
  // errorMessage, finishReason, content parts, branch or node info, arriving with no ask pending and before any
  // invocation error, closes its turn turn.done{success} from push() on that event, after its record.
  const bareClose = (raw: string, finishReason: string, finishReasonRaw?: string) => {
    const n = createAdkNormalizer({});
    const pushed = n.push({ ...inv, errorCode: raw, usageMetadata: { promptTokenCount: 7, totalTokenCount: 7 } } as unknown as JsonValue);
    const flushed = n.flush();
    for (const ev of [...pushed, ...flushed]) expect(AgEvent.safeParse(ev).success, JSON.stringify(ev)).toBe(true);
    const [rec] = blocks(pushed);
    expect(blocks(pushed)).toHaveLength(1);
    expect(terminals(flushed)).toHaveLength(0);
    const ends = terminals(pushed);
    expect(ends).toHaveLength(1);
    const done = ends[0]!;
    expect(done).toMatchObject({ type: "turn.done", outcome: { type: "success" }, finishReason });
    if (finishReasonRaw === undefined) expect("finishReasonRaw" in done).toBe(false);
    else expect(done["finishReasonRaw"]).toBe(finishReasonRaw);
    expect(done["turnId"]).toBe(rec!["turnId"]);
    expect(seq(done)).toBeGreaterThan(seq(rec));
    expect(foldsLast(pushed).needsResync).toBe(false);
  };

  it("(a) {errorCode:SAFETY, usageMetadata} with no finishReason, content or errorMessage → exactly one prompt.blocked{reason:safety} with no reasonRaw or safety, then exactly one terminal with a higher seq", () => {
    const out = drive([{ ...inv, errorCode: "SAFETY", usageMetadata: { promptTokenCount: 7, totalTokenCount: 7 } } as unknown as JsonValue]);
    const [rec] = blocks(out);
    expect(blocks(out)).toHaveLength(1);
    expect(rec).toMatchObject({ reason: "safety" });
    expect("reasonRaw" in rec! || "safety" in rec!).toBe(false);
    expect(terminals(out)).toHaveLength(1);
    expect(seq(terminals(out)[0])).toBeGreaterThan(seq(rec));
    expect(foldsLast(out).needsResync).toBe(false);
  });

  it("(b) the same event with an errorMessage → the same record before exactly one terminal", () => {
    const out = drive([{ ...inv, errorCode: "SAFETY", errorMessage: "The prompt was blocked." } as unknown as JsonValue]);
    expect(blocks(out)).toEqual([expect.objectContaining({ reason: "safety" })]);
    expect(terminals(out)).toHaveLength(1);
    expect(seq(terminals(out)[0])).toBeGreaterThan(seq(blocks(out)[0]));
    expect(foldsLast(out).needsResync).toBe(false);
  });

  for (const raw of ["OTHER", "IMAGE_SAFETY", "JAILBREAK", "BLOCK_REASON_UNSPECIFIED"]) {
    it(`(c) errorCode ${raw} → prompt.blocked{reason:other} with reasonRaw equal to the value byte for byte`, () => {
      const out = drive([{ ...inv, errorCode: raw } as unknown as JsonValue]);
      expect(blocks(out)).toEqual([expect.objectContaining({ reason: "other", reasonRaw: raw })]);
      foldsLast(out);
    });
  }

  it("(d) no prompt.blocked for a response-level block, a non-block errorCode or an event with content parts", () => {
    const negatives: JsonValue[] = [
      { ...inv, errorCode: "SAFETY", finishReason: "SAFETY" },
      { ...inv, errorCode: "OTHER", finishReason: "OTHER" },
      { ...inv, errorCode: "429", errorMessage: "Resource exhausted" },
      { ...inv, errorCode: "UNKNOWN_ERROR", errorMessage: "Unknown error." },
      { ...inv, errorCode: "SAFETY", content: { role: "model", parts: [{ text: "partial answer" }] } },
    ] as unknown as JsonValue[];
    for (const native of negatives) expect(blocks(drive([native])), JSON.stringify(native)).toEqual([]);
  });

  it("(e) with the host-completion event, SAFETY, PROHIBITED_CONTENT, SAFETY (no errorMessage) → three records in that order before the one terminal; without it each record names its own top-level turn (the first, then the turns opened after each close), before that turn's terminal", () => {
    const three = [{ ...inv, errorCode: "SAFETY" }, { ...inv, errorCode: "PROHIBITED_CONTENT" }, { ...inv, errorCode: "SAFETY" }] as unknown as JsonValue[];
    const marked = drive([...three, HOST_COMPLETE], true);
    expect(blocks(marked).map((e) => e["reason"])).toEqual(["safety", "prohibited", "safety"]);
    expect(terminals(marked)).toHaveLength(1);
    expect(Math.max(...blocks(marked).map(seq))).toBeLessThan(seq(terminals(marked)[0]));
    expect(foldsLast(marked).needsResync).toBe(false);
    const bare = drive(three);
    expect(blocks(bare).map((e) => e["reason"])).toEqual(["safety", "prohibited", "safety"]);
    const ends = terminals(bare);
    expect(ends).toHaveLength(3);
    const turnIds = ends.map((e) => (e as { turnId?: string }).turnId);
    expect(turnIds[1]).toBe(`${turnIds[0]}_g1`);
    expect(turnIds[2]).toBe(`${turnIds[0]}_g2`);
    // each later turn opens after a success close (the record never lands on the closed turn)
    for (const end of ends) expect(end).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    blocks(bare).forEach((rec, k) => {
      expect((rec as { turnId?: string }).turnId).toBe(turnIds[k]);
      expect(seq(rec)).toBeLessThan(seq(ends[k]!));
    });
    expect(foldsLast(bare).needsResync).toBe(false);
  });

  it("(f) a SAFETY event without errorMessage while an ask is pending → its record before the turn's one terminal", () => {
    const authConfig = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "k" };
    const out = drive([
      { ...inv, author: "agent", content: { role: "model", parts: [{ functionCall: { name: "read_mail", args: {}, id: "fc-1" } }] }, partial: false },
      { ...inv, author: "agent", content: { role: "model", parts: [{ functionCall: { name: "adk_request_credential", args: { functionCallId: "fc-1", authConfig }, id: "adk-cred-1" } }] }, partial: false, longRunningToolIds: ["adk-cred-1"] },
      { ...inv, author: "agent", content: { role: "user", parts: [{ functionResponse: { name: "read_mail", id: "fc-1", response: { status: "authorization requested" } } }] }, actions: { requestedAuthConfigs: { "fc-1": authConfig } } },
      { ...inv, errorCode: "SAFETY" },
    ] as unknown as JsonValue[]);
    expect(blocks(out)).toHaveLength(1);
    expect(terminals(out)).toHaveLength(1);
    expect(seq(blocks(out)[0])).toBeLessThan(seq(terminals(out)[0]));
    foldsLast(out);
  });

  it("(g) an event carrying both promptFeedback.blockReason and the errorCode shape → exactly one record", () => {
    const out = drive([{ ...inv, errorCode: "OTHER", promptFeedback: { blockReason: "SAFETY" } } as unknown as JsonValue]);
    expect(blocks(out)).toHaveLength(1);
    foldsLast(out);
  });

  it("(h) a SAFETY event without errorMessage carrying ADK node info, then the host-terminal event → one record and then turn.error", () => {
    const out = drive([{ ...inv, errorCode: "SAFETY", nodeInfo: { path: "wf/classify" } }, HOST_ERROR] as unknown as JsonValue[]);
    expect(blocks(out)).toHaveLength(1);
    expect(terminals(out)).toEqual([expect.objectContaining({ type: "turn.error" })]);
    expect(seq(blocks(out)[0])).toBeLessThan(seq(terminals(out)[0]));
    expect(foldsLast(out).needsResync).toBe(false);
  });

  it("(i) a repeated block event while the turn is open records its own prompt.blocked, and the same shape after the turn's error terminal records none", () => {
    const nodeBlock = { ...inv, errorCode: "SAFETY", nodeInfo: { path: "wf/classify" } };
    const out = drive([nodeBlock, nodeBlock, HOST_ERROR, { ...inv, errorCode: "SAFETY" }] as unknown as JsonValue[]);
    expect(blocks(out)).toHaveLength(2);
    expect(terminals(out)).toEqual([expect.objectContaining({ type: "turn.error" })]);
    expect(Math.max(...blocks(out).map(seq))).toBeLessThan(seq(terminals(out)[0]));
    expect(foldsLast(out).needsResync).toBe(false);
  });

  it("(j) bare, {errorCode:SAFETY, usageMetadata} with no errorMessage, finishReason, content parts, branch or node info, no ask pending and no earlier invocation error → push() on that event closes its turn turn.done{success} after the record: finishReason safety_blocked, no finishReasonRaw", () => {
    bareClose("SAFETY", "safety_blocked");
  });

  it("(k) the same bare shape with errorCode OTHER → turn.done{success} from push() after the record: finishReason other, no finishReasonRaw", () => {
    bareClose("OTHER", "other");
  });

  it("(l) the same bare shape with errorCode JAILBREAK → turn.done{success} from push() after the record: finishReason unknown, finishReasonRaw JAILBREAK byte for byte", () => {
    bareClose("JAILBREAK", "unknown", "JAILBREAK");
  });

  it("an event relayed from a remote agent (a2a:response in customMetadata) yields no prompt.blocked, and the same event unrelayed yields one", () => {
    const localMeta = { host_note: "kept" };
    const unrelayed = { ...inv, author: "remote_agent", turnComplete: true, errorCode: "SAFETY", errorMessage: "SAFETY", customMetadata: localMeta };
    const relayed = { ...unrelayed, customMetadata: { ...localMeta, "a2a:response": { kind: "message" } } };
    const a = drive([relayed as unknown as JsonValue]);
    const b = drive([unrelayed as unknown as JsonValue]);
    expect(blocks(a)).toHaveLength(0);
    expect(blocks(b)).toEqual([expect.objectContaining({ reason: "safety" })]);
    expect("reasonRaw" in blocks(b)[0]!).toBe(false);
    expect(terminals(a).map((e) => e["type"])).toEqual(terminals(b).map((e) => e["type"]));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.58 — Block finish reason whatever the outcome (rc.1; COVERED-BY, one
// row per leg). Each facet's own test proves its leg in the order its
// framework delivers the frames; this thin re-assertion re-drives the same
// native vectors through the reference normalizers and carries the item's
// parse, fold and record checks: the blocked turn has exactly one turn.done
// with the mapped finishReason, every event passes producer-strict AgEvent
// validation, reduce() needs no resync, and the turn record carries the mapped
// finishReason. Nothing is asserted about outcome.type (§4, "A block is not an
// outcome"). The claude leg feeds a refusal in the order the Claude Code CLI's
// bundle builds it (the notice, an API-error frame whose stop reason is refusal,
// then an erroring result), which the reference normalizer closes with turn.done.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.58 — block finish reason whatever the outcome (rc.1): exactly one turn.done with the mapped finishReason, every event valid, a clean fold and the turn record's finishReason", () => {
  const turnDones = (evs: AgEvent[], turnId: string) =>
    evs.filter((e) => e.type === "turn.done" && (e as { turnId?: string }).turnId === turnId) as unknown as Array<{ finishReason?: string }>;
  const firstTurnId = (evs: AgEvent[]): string => (evs.find((e) => e.type === "turn.start") as unknown as { turnId: string }).turnId;
  const blockChecks = (evs: AgEvent[], turnId: string, mapped: string, label: string): void => {
    for (const e of evs) expect(AgEvent.safeParse(e).success, `${label}: ${JSON.stringify(e)}`).toBe(true);
    const dones = turnDones(evs, turnId);
    expect(dones, label).toHaveLength(1);
    expect(dones[0]!.finishReason, label).toBe(mapped);
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync, label).toBe(false);
    expect(r.result().turns.find((t) => t.turnId === turnId)?.finishReason, label).toBe(mapped);
  };

  // OpenAI Agents (Responses model, @openai/agents 0.18.0 order): a message_output_created run-item
  // lands after its response's response.completed; a content_filter ends the stream at response.incomplete.
  const oaRaw = (event: Record<string, unknown>) => ({ type: "raw_model_stream_event", data: { type: "model", event } }) as unknown as JsonValue;
  const oaItem = (name: string, item: Record<string, unknown>) => ({ type: "run_item_stream_event", name, item }) as unknown as JsonValue;
  const OA_USAGE = { input_tokens: 20, output_tokens: 6, total_tokens: 26 };
  const oaRefusal = (id: string) => ({ type: "message", id, role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "I cannot help with that." }] });
  const oaLateRefusal = (id: string) => oaItem("message_output_created", { type: "message_output_item", rawItem: oaRefusal(id) });
  const OA_HOST_COMPLETE = { type: OPENAI_HOST_COMPLETE } as unknown as JsonValue;
  const oaDrive = (natives: JsonValue[]): AgEvent[] => {
    const n = createOpenaiNormalizer({ invokeId: "inv_c10" });
    return [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  };

  it("(openai-content-filter) a content_filter round ending at response.incomplete: one turn.done safety_blocked, every event valid, a clean fold, the record's safety_blocked", () => {
    const evs = oaDrive([
      oaRaw({ type: "response.created", response: { id: "resp_c10_a" } }),
      oaRaw({ type: "response.output_text.delta", item_id: "msg_c10_a", delta: "partial" }),
      oaRaw({ type: "response.incomplete", response: { id: "resp_c10_a", status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: OA_USAGE } }),
    ]);
    blockChecks(evs, "turn_resp_c10_a", "safety_blocked", "openai-content-filter");
  });

  it("(openai-refusal) a refusal response, response.completed before its message_output_created, closed by the host's completion: one turn.done refusal, every event valid, a clean fold, the record's refusal", () => {
    const natives: JsonValue[] = [
      oaRaw({ type: "response.created", response: { id: "resp_c10_b" } }),
      oaRaw({ type: "response.completed", response: { id: "resp_c10_b", status: "completed", output: [oaRefusal("msg_c10_b")], usage: OA_USAGE } }),
      oaLateRefusal("msg_c10_b"),
    ];
    // A response that holds a refusal alone does not close the run's turn by itself (§8.0 item 14, rule (b)):
    // the host's completion event closes it, and without that event flush closes it, never as a success.
    blockChecks(oaDrive([...natives, OA_HOST_COMPLETE]), "turn_resp_c10_b", "refusal", "openai-refusal");
    const cut = oaDrive(natives);
    expect(cut.filter((e) => e.type === "turn.done")).toEqual([]);
    expect(cut.at(-1)).toMatchObject({ type: "turn.abort", turnId: "turn_resp_c10_b" });
  });

  it("(openai-refusal-incomplete) a refusal whose response also ends incomplete: cut at the token limit it closes with one turn.done refusal, filtered with one turn.done safety_blocked; the outcome is error either way and the finish reason is carried whatever the outcome", () => {
    const ended = (id: string, reason: string) =>
      oaDrive([
        oaRaw({ type: "response.created", response: { id } }),
        oaRaw({ type: "response.incomplete", response: { id, status: "incomplete", incomplete_details: { reason }, output: [oaRefusal(`msg_${id}`)], usage: OA_USAGE } }),
        oaLateRefusal(`msg_${id}`),
      ]);
    for (const [id, reason, mapped] of [["resp_c10_e", "max_output_tokens", "refusal"], ["resp_c10_f", "content_filter", "safety_blocked"]] as const) {
      const evs = ended(id, reason);
      blockChecks(evs, `turn_${id}`, mapped, `openai-refusal-incomplete ${reason}`);
      const done = evs.find((e) => e.type === "turn.done") as unknown as { outcome: { type: string; code?: string } };
      expect(done.outcome.type, reason).toBe("error");
      // no other terminal: the cut or filtered refusal is one turn.done, never also a turn.error
      expect(evs.filter((e) => e.type === "turn.error" || e.type === "turn.abort"), reason).toEqual([]);
    }
  });

  it("(openai-deferred) a refusal response behind a pending call: the run's turn closes after that call's tool.done, on the host's completion, with one turn.done refusal; where a later response of the run closes the turn, the turn carries that response's stop; every event valid, a clean fold", () => {
    const refusalBehindCall: JsonValue[] = [
      oaRaw({ type: "response.created", response: { id: "resp_c10_c" } }),
      oaRaw({ type: "response.output_item.added", item: { id: "fc_c10_c", type: "function_call", call_id: "call_c10_c", name: "echo", arguments: "" } }),
      oaRaw({ type: "response.completed", response: { id: "resp_c10_c", status: "completed", output: [oaRefusal("msg_c10_c")], usage: OA_USAGE } }),
      oaLateRefusal("msg_c10_c"),
      oaItem("tool_output", {
        type: "tool_call_output_item",
        rawItem: { type: "function_call_result", name: "echo", callId: "call_c10_c", status: "completed", output: "ok" },
        output: "ok",
      }),
    ];
    const released = oaDrive([...refusalBehindCall, OA_HOST_COMPLETE]);
    blockChecks(released, "turn_resp_c10_c", "refusal", "openai-deferred");
    const iTool = released.findIndex((e) => e.type === "tool.done" && (e as { toolCallId?: string }).toolCallId === "call_c10_c");
    const iDone = released.findIndex((e) => e.type === "turn.done" && (e as { turnId?: string }).turnId === "turn_resp_c10_c");
    expect(iTool).toBeGreaterThanOrEqual(0);
    expect(iDone).toBeGreaterThan(iTool);

    // One turn holds the run's responses (§8.0 item 14): a later response that closes the turn gives it its own finish reason.
    const wentOn = oaDrive([
      ...refusalBehindCall,
      oaRaw({ type: "response.created", response: { id: "resp_c10_d" } }),
      oaRaw({ type: "response.output_text.delta", item_id: "msg_c10_d", delta: "fine" }),
      oaRaw({
        type: "response.completed",
        response: {
          id: "resp_c10_d",
          status: "completed",
          output: [{ type: "message", id: "msg_c10_d", role: "assistant", status: "completed", content: [{ type: "output_text", text: "fine", annotations: [] }] }],
        },
      }),
    ]);
    expect(wentOn.filter((e) => e.type === "turn.start")).toHaveLength(1);
    blockChecks(wentOn, "turn_resp_c10_c", "stop", "openai-later-response");
  });

  // Google ADK: a blocked final as ADK builds it (errorCode and finishReason, no content, no errorMessage),
  // for each value the mapping sends to "safety_blocked".
  const ADK_BLOCK_VALUES = ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION"];
  const adkDrive = (natives: JsonValue[], hostCompletion = false): AgEvent[] => {
    const n = createAdkNormalizer(hostCompletion ? { invokeId: "adk_c10", hostCompletion: true } : { invokeId: "adk_c10" });
    return [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  };

  it("(adk) a blocked final for each of the eight block values: one turn.done safety_blocked, every event valid, a clean fold, the record's safety_blocked", () => {
    for (const raw of ADK_BLOCK_VALUES) {
      const evs = adkDrive([{ invocationId: "inv_c10", errorCode: raw, finishReason: raw } as unknown as JsonValue]);
      blockChecks(evs, firstTurnId(evs), "safety_blocked", `adk ${raw}`);
    }
  });

  it("(adk-host-completion) with host completion, the stashed blocked final of each block value released by the host-completion event: one turn.done safety_blocked, every event valid, a clean fold, the record's safety_blocked", () => {
    for (const raw of ADK_BLOCK_VALUES) {
      const evs = adkDrive([{ invocationId: "inv_c10", errorCode: raw, finishReason: raw } as unknown as JsonValue, { type: ADK_HOST_COMPLETE_TYPE } as unknown as JsonValue], true);
      blockChecks(evs, firstTurnId(evs), "safety_blocked", `adk-host-completion ${raw}`);
    }
  });

  it("(vercel) a content-filter finish in fullStream order: one turn.done safety_blocked, every event valid, a clean fold, the record's safety_blocked", () => {
    const n = createVercelNormalizer();
    const parts: JsonValue[] = [
      { type: "start" },
      { type: "start-step", request: {}, warnings: [] },
      { type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", text: "redac" }, { type: "text-end", id: "t1" },
      { type: "finish-step", finishReason: "content-filter", usage: { inputTokens: 1, outputTokens: 1 }, response: { id: "resp_v_c10", timestamp: "1970-01-01T00:00:00.000Z", modelId: "mock-model" } },
      { type: "finish", finishReason: "content-filter", totalUsage: { inputTokens: 1, outputTokens: 1 } },
    ];
    const evs = [...parts.flatMap((p) => n.push(p)), ...n.flush()];
    blockChecks(evs, firstTurnId(evs), "safety_blocked", "vercel");
  });

  it("(claude) a refusal in the Claude Code CLI's bundle-read order (the notice, an API-error frame whose stop reason is refusal, an erroring result): one turn.done refusal, every event valid, a clean fold, the record's refusal", () => {
    const STOP = { type: "refusal", category: "cyber", explanation: "declined", recommended_model: "claude-test-2" };
    const TEXT = "API Error: Claude can't help with this.";
    const evs = rDrive([
      { type: "system", subtype: "model_refusal_no_fallback", original_model: "claude-test", request_id: "req_c10", api_refusal_category: "cyber", api_refusal_explanation: "declined", refused_user_message_uuid: "00000000-0000-0000-0000-00000000c1a1", content: "declined", uuid: "00000000-0000-0000-0000-00000000c1a2", session_id: "sess_s10_remedy" },
      rAssistant("msg_c10_refusal", [{ type: "text", text: TEXT, citations: null }], { error: "invalid_request", is_api_error_message: true }, { stop_reason: "refusal", stop_details: STOP }),
      { ...rResult("refusal"), is_error: true, result: TEXT },
    ]);
    blockChecks(evs, firstTurnId(evs), "refusal", "claude");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.59 — OpenAI built-in round and hosted-MCP approval (rc.1). The facet
// and e2e legs the manifest cites prove the lifecycle in the order
// @openai/agents streams it; this leg re-drives two engine fixtures and checks
// the item's naming clause: a hosted mcp_call and an mcp_approval_request name
// the MCP tool (providerData.name) in tool.start, with its server_label as
// serverName; every event parses producer-strict and the fold does not resync.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.59 — OpenAI built-in round and hosted-MCP approval (rc.1)", () => {
  const drive = (name: string): AgEvent[] => {
    const natives = JSON.parse(readFileSync(new URL(`../fixtures/openai-hosted/${name}.native.json`, import.meta.url), "utf8")) as JsonValue[];
    const n = createOpenaiNormalizer({ invokeId: "c10" });
    const evs = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
    for (const e of evs) expect(AgEvent.safeParse(e).success, `${name}: ${JSON.stringify(e)}`).toBe(true);
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync, name).toBe(false);
    return evs;
  };

  it("a hosted mcp_call and an approval request name the MCP tool (providerData.name) in tool.start, with its server_label as serverName", () => {
    for (const [fixture, type] of [["hosted-websearch-mcp-complete", "mcp_call"], ["hosted-mcp-approval", "mcp_approval_request"]] as const) {
      const starts = drive(fixture).filter((e) => e.type === "tool.start" && (e as { providerMetadata?: { type?: string } }).providerMetadata?.type === type) as unknown as Array<{ name: string; serverName?: string }>;
      expect(starts.length, fixture).toBeGreaterThan(0);
      for (const s of starts) expect(s, fixture).toMatchObject({ name: "ask_question", serverName: "deepwiki" });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.61 — ADK relay bookkeeping off carries (rc.1), RUNNABLE, facet-driven
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.61 — ADK relay bookkeeping off carries (rc.1; rc.9): the five relay entries reach no emitted event, and the stream equals the one from natives without them", () => {
  const RELAY_KEYS = ["a2a:request", "a2a:response", "a2a:task_id", "a2a:context_id", "a2a:error"] as const;
  const LEAVES: string[] = [];
  const leaf = (tag: string): string => {
    const v = `S10R-${tag}-${LEAVES.length}`;
    LEAVES.push(v);
    return v;
  };
  const model = (t: string) => ({ role: "model", parts: [{ text: t }] });
  /** The relay's send request as the host issued it, with a distinct leaf at each secret position. */
  const request = (tag: string) => {
    const text = leaf(`${tag}-forwarded`);
    const user = leaf(`${tag}-user`);
    const session = leaf(`${tag}-session`);
    return {
      value: {
        message: { kind: "message", role: "user", parts: [{ kind: "text", text }], metadata: { adk_user_id: user, adk_session_id: session } },
        configuration: { pushNotificationConfig: { url: "https://push.example/cb", token: leaf(`${tag}-token`), authentication: { schemes: ["Bearer"], credentials: leaf(`${tag}-credentials`) } } },
        metadata: { tenantKey: leaf(`${tag}-metadata`) },
      },
      repeated: { text, user, session },
    };
  };
  const fiveKeys = (tag: string) => {
    const req = request(tag);
    return {
      "a2a:request": req.value,
      // a Task at completed whose status carries no message and whose history repeats the request's leaves
      "a2a:response": {
        kind: "task",
        id: leaf(`${tag}-task-in-response`),
        status: { state: "completed" },
        history: [{ kind: "message", role: "user", parts: [{ kind: "text", text: req.repeated.text }], metadata: { adk_user_id: req.repeated.user, adk_session_id: req.repeated.session } }],
      },
      "a2a:task_id": leaf(`${tag}-task-id`),
      "a2a:context_id": leaf(`${tag}-context-id`),
      "a2a:error": leaf(`${tag}-error`),
    };
  };
  const inv = { invocationId: "inv_s10_relay" };
  // (a) completes a turn, with a member `other`; (b) does not complete a turn; (c) no branch/nodeInfo, the five keys only;
  // (d) cannot be mapped (no content, no invocationId), camelCase and snake_case.
  const shapeA = (i: number) => ({ ...inv, author: `relay-a${i}`, content: model(`Done ${i}.`), turnComplete: true, customMetadata: { ...fiveKeys(`a${i}`), other: { note: `kept-${i}`, nested: [i, { deeper: true }] } } });
  const shapeB = (i: number) => ({ ...inv, author: `relay-b${i}`, content: model(`Hel${i}`), partial: true, customMetadata: { "a2a:request": request(`b${i}`).value } });
  const shapeC = (i: number) => ({ ...inv, author: `relay-c${i}`, content: model(`Ok ${i}.`), customMetadata: fiveKeys(`c${i}`) });
  const shapeD = (i: number) => ({ author: `relay-d${i}`, turnComplete: true, customMetadata: fiveKeys(`d${i}`) });
  const shapeDs = (i: number) => ({ author: `relay-ds${i}`, turn_complete: true, custom_metadata: fiveKeys(`ds${i}`) });
  const shapes = { a: [shapeA(1), shapeA(2)], b: [shapeB(1), shapeB(2)], c: [shapeC(1), shapeC(2)], d: [shapeD(1), shapeD(2), shapeDs(1), shapeDs(2)] };
  const all = [...shapes.a, ...shapes.b, ...shapes.c, ...shapes.d];

  /** The same native with the five keys removed, and the metadata member removed where that removal empties it. */
  const stripped = (native: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...native };
    for (const member of ["customMetadata", "custom_metadata"]) {
      const bag = out[member];
      if (bag === null || typeof bag !== "object" || Array.isArray(bag)) continue;
      const kept = Object.fromEntries(Object.entries(bag as Record<string, unknown>).filter(([k]) => !(RELAY_KEYS as readonly string[]).includes(k)));
      if (Object.keys(kept).length === 0) delete out[member];
      else out[member] = kept;
    }
    return out;
  };
  const drive = (natives: Record<string, unknown>[]): AgEvent[] => {
    const n = createAdkNormalizer({ invokeId: "s10-relay" });
    const out: AgEvent[] = [];
    for (const native of natives) expect(() => out.push(...n.push(toJsonValue(native)))).not.toThrow();
    expect(() => out.push(...n.flush())).not.toThrow();
    return out;
  };
  const providerRaws = (out: AgEvent[]): Array<Record<string, unknown>> =>
    out.flatMap((e) => {
      if (e.type !== "content.block") return [];
      const block: unknown = Reflect.get(e, "block");
      if (typeof block !== "object" || block === null || Reflect.get(block, "type") !== "provider-raw") return [];
      const raw: unknown = Reflect.get(block, "raw");
      return typeof raw === "object" && raw !== null ? [raw as Record<string, unknown>] : [];
    });
  const textConcats = (out: AgEvent[]): string[] => {
    const by = new Map<string, string>();
    for (const e of out) {
      if (e.type !== "text.delta") continue;
      const id = String(Reflect.get(e, "blockId") ?? Reflect.get(e, "id") ?? "");
      by.set(id, (by.get(id) ?? "") + String(Reflect.get(e, "delta") ?? ""));
    }
    return [...by.values()];
  };
  const expectNoLeaf = (value: unknown, label: string) => {
    const wire = JSON.stringify(value);
    for (const v of LEAVES) {
      expect(wire.includes(v), `${label}: raw ${v}`).toBe(false);
      expect(wire.includes(JSON.stringify(v).slice(1, -1)), `${label}: escaped ${v}`).toBe(false);
    }
  };

  it("in one fold of every shape (two of each, the unmappable shape once per spelling), no secret leaf reaches an emitted event or any text block's deltas, and no provider-raw block's raw.customMetadata holds a relay entry", () => {
    const out = drive(all);
    expectNoLeaf(out, "the fold's events");
    for (const text of textConcats(out)) for (const v of LEAVES) expect(text.includes(v), `a text block's deltas: ${v}`).toBe(false);
    for (const raw of providerRaws(out)) {
      const bag = raw["customMetadata"];
      if (bag !== null && typeof bag === "object") for (const k of RELAY_KEYS) expect(Object.hasOwn(bag, k), k).toBe(false);
    }
  });

  it("per shape: (a)'s other rides byte-identical to the native's, (c) leaves no provider-raw customMetadata member, and (d)'s ext.google.unparsed native holds no leaf and no emptied metadata member under either spelling", () => {
    for (const native of shapes.a) {
      const carried = providerRaws(drive([native])).map((raw) => raw["customMetadata"]).filter((b) => b !== undefined);
      expect(carried.map((b) => JSON.stringify(Reflect.get(b as object, "other"))), String(native.author)).toEqual([JSON.stringify(native.customMetadata.other)]);
    }
    for (const native of shapes.c) {
      for (const raw of providerRaws(drive([native]))) expect(Object.hasOwn(raw, "customMetadata"), String(native.author)).toBe(false);
    }
    for (const native of shapes.d) {
      const ext = drive([native]).filter((e) => e.type === "ext.google.unparsed");
      expect(ext.length, String(native.author)).toBeGreaterThan(0);
      for (const e of ext) {
        expectNoLeaf(e, String(native.author));
        const carriedNative: unknown = Reflect.get(e, "native");
        for (const member of ["customMetadata", "custom_metadata"]) {
          const bag = carriedNative !== null && typeof carriedNative === "object" ? Reflect.get(carriedNative, member) : undefined;
          expect(bag !== undefined && bag !== null && typeof bag === "object" && Object.keys(bag).length === 0, `${String(native.author)}: emptied ${member}`).toBe(false);
        }
      }
    }
  });

  it("the emitted events, and the fold of them, deep-equal those from the same natives with the four keys removed (and the metadata member removed where that empties it), with the same invoke id", () => {
    const out = drive(all);
    const ref = drive(all.map(stripped));
    expect(isDeepStrictEqual(JSON.parse(JSON.stringify(out)), JSON.parse(JSON.stringify(ref)))).toBe(true);
    expect(isDeepStrictEqual(JSON.parse(JSON.stringify(reduce(out))), JSON.parse(JSON.stringify(reduce(ref))))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.68 — ADK internal metadata off carries (rc.2), RUNNABLE, facet-driven.
// Fresh synthetic natives shaped as ADK 2.2.1 stamps them (customMetadata
// entries named with ADK's reserved `__adk_internal_` prefix: the tool-call
// integrity stamp, the restored-history marker, a third prefixed entry). The
// controls: a nested prefixed key BELOW a kept entry stays, and the near-miss
// name `__adk_internalx` (no trailing underscore) is kept.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.68 — ADK internal metadata off carries (rc.2): no top-level __adk_internal_ entry reaches an emitted event, every other entry rides, and the stream equals the one from natives without them", () => {
  const PREFIX = "__adk_internal_";
  const NEAR_MISS = "__adk_internalx";
  const LEAVES: string[] = [];
  const leaf = (tag: string): string => {
    const v = `S10I-${tag}-${LEAVES.length}`;
    LEAVES.push(v);
    return v;
  };
  let stampN = 0;
  /** `"v1:"` + 64 lowercase hex characters, distinct per instance. */
  const stamp = (): string => {
    stampN += 1;
    const v = `v1:${stampN.toString(16).padStart(64, "0")}`;
    LEAVES.push(v);
    return v;
  };
  const model = (t: string) => ({ role: "model", parts: [{ text: t }] });
  const call = (i: number) => ({ role: "model", parts: [{ functionCall: { name: "lookup", args: { q: `q${i}` }, id: `call_s10i_${i}` } }] });
  const bag = (tag: string, callId: string) => ({
    [`${PREFIX}fc_hmac`]: { [callId]: stamp() },
    [`${PREFIX}restored_event`]: true,
    [`${PREFIX}audit_leaf`]: leaf(`${tag}-third`),
    other: { note: `kept-${tag}`, nested: [1, { deeper: true }] },
    host: { tenant: `t-${tag}`, [`${PREFIX}nested_below_a_kept_entry`]: `stays-${tag}` },
    [NEAR_MISS]: `near-miss-kept-${tag}`,
  });
  const inv = { invocationId: "inv_s10_internal" };
  // (a) an id-bearing function-call event, partial then final, both carrying the bag;
  // (b) no branch, no nodeInfo, the only unmapped value a customMetadata of prefixed entries only;
  // (c) unmappable (no content, no invocationId): the bag beside `other`, camelCase and snake_case.
  const shapeA = (i: number) => {
    const id = `call_s10i_${i}`;
    return [
      { ...inv, author: `agent-a${i}`, content: call(i), partial: true, customMetadata: bag(`a${i}p`, id) },
      { ...inv, author: `agent-a${i}`, content: call(i), partial: false, turnComplete: true, customMetadata: bag(`a${i}f`, id) },
    ];
  };
  const shapeB = (i: number) => ({ ...inv, author: `agent-b${i}`, content: model(`Ok ${i}.`), turnComplete: true, customMetadata: { [`${PREFIX}fc_hmac`]: { [`call_b${i}`]: stamp() }, [`${PREFIX}restored_event`]: true, [`${PREFIX}audit_leaf`]: leaf(`b${i}-third`) } });
  const shapeC = (i: number) => ({ author: `agent-c${i}`, turnComplete: true, customMetadata: { ...bag(`c${i}`, `call_c${i}`) } });
  const shapeCs = (i: number) => ({ author: `agent-cs${i}`, turn_complete: true, custom_metadata: { ...bag(`cs${i}`, `call_cs${i}`) } });
  const shapes = { a: [...shapeA(1), ...shapeA(2)], b: [shapeB(1), shapeB(2)], c: [shapeC(1), shapeC(2), shapeCs(1), shapeCs(2)] };
  const all = [...shapes.a, ...shapes.b, ...shapes.c];

  /** The same native with the prefixed entries removed, and the metadata member removed where that removal empties it. */
  const stripped = (native: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...native };
    for (const member of ["customMetadata", "custom_metadata"]) {
      const b = out[member];
      if (b === null || typeof b !== "object" || Array.isArray(b)) continue;
      const kept = Object.fromEntries(Object.entries(b as Record<string, unknown>).filter(([k]) => !k.startsWith(PREFIX)));
      if (Object.keys(kept).length === 0) delete out[member];
      else out[member] = kept;
    }
    return out;
  };
  const drive = (natives: Record<string, unknown>[]): AgEvent[] => {
    const n = createAdkNormalizer({ invokeId: "s10-internal" });
    const out: AgEvent[] = [];
    for (const native of natives) expect(() => out.push(...n.push(toJsonValue(native)))).not.toThrow();
    expect(() => out.push(...n.flush())).not.toThrow();
    return out;
  };
  const providerRaws = (out: AgEvent[]): Array<Record<string, unknown>> =>
    out.flatMap((e) => {
      if (e.type !== "content.block") return [];
      const block: unknown = Reflect.get(e, "block");
      if (typeof block !== "object" || block === null || Reflect.get(block, "type") !== "provider-raw") return [];
      const raw: unknown = Reflect.get(block, "raw");
      return typeof raw === "object" && raw !== null ? [raw as Record<string, unknown>] : [];
    });
  const textConcats = (out: AgEvent[]): string[] => {
    const by = new Map<string, string>();
    for (const e of out) {
      if (e.type !== "text.delta") continue;
      const id = String(Reflect.get(e, "blockId") ?? Reflect.get(e, "id") ?? "");
      by.set(id, (by.get(id) ?? "") + String(Reflect.get(e, "delta") ?? ""));
    }
    return [...by.values()];
  };
  const expectNoLeaf = (value: unknown, label: string) => {
    const wire = JSON.stringify(value);
    for (const v of LEAVES) {
      expect(wire.includes(v), `${label}: raw ${v}`).toBe(false);
      expect(wire.includes(JSON.stringify(v).slice(1, -1)), `${label}: escaped ${v}`).toBe(false);
    }
  };
  const topLevelPrefixed = (b: unknown): string[] => (b !== null && typeof b === "object" && !Array.isArray(b) ? Object.keys(b).filter((k) => k.startsWith(PREFIX)) : []);

  it("in one fold of every shape (two of each), no provider-raw raw.customMetadata and no ext.google.unparsed native holds a top-level __adk_internal_ entry, and no stamp or third-entry leaf reaches the serialized stream or any text block's deltas", () => {
    const out = drive(all);
    expectNoLeaf(out, "the fold's events");
    for (const text of textConcats(out)) for (const v of LEAVES) expect(text.includes(v), `a text block's deltas: ${v}`).toBe(false);
    for (const raw of providerRaws(out)) expect(topLevelPrefixed(raw["customMetadata"])).toEqual([]);
    const ext = out.filter((e) => e.type === "ext.google.unparsed");
    expect(ext.length).toBeGreaterThan(0);
    for (const e of ext) {
      const carriedNative: unknown = Reflect.get(e, "native");
      for (const member of ["customMetadata", "custom_metadata"]) expect(topLevelPrefixed(carriedNative !== null && typeof carriedNative === "object" ? Reflect.get(carriedNative, member) : undefined), member).toEqual([]);
    }
  });

  it("per shape: (a)'s other and host ride byte-identical, the nested prefixed key below host and the near-miss name included; (b) leaves no provider-raw customMetadata member and, with nothing else unmapped, no provider-raw block; (c)'s ext.google.unparsed native holds no leaf and no emptied member under either spelling", () => {
    for (const native of shapes.a) {
      const carried = providerRaws(drive([native])).map((raw) => raw["customMetadata"]).filter((b) => b !== undefined);
      expect(carried.length, String(native.author)).toBe(1);
      const b = carried[0] as Record<string, unknown>;
      for (const k of ["other", "host", NEAR_MISS]) expect(JSON.stringify(b[k]), `${String(native.author)}: ${k}`).toBe(JSON.stringify((native.customMetadata as Record<string, unknown>)[k]));
      expect(Object.hasOwn(b["host"] as object, `${PREFIX}nested_below_a_kept_entry`), `${String(native.author)}: the nested key below host stays`).toBe(true);
      expect(topLevelPrefixed(b)).toEqual([]);
    }
    for (const native of shapes.b) {
      const raws = providerRaws(drive([native]));
      for (const raw of raws) expect(Object.hasOwn(raw, "customMetadata"), String(native.author)).toBe(false);
      expect(raws.length, `${String(native.author)}: no provider-raw block when the bag was the only unmapped value`).toBe(0);
    }
    for (const native of shapes.c) {
      const ext = drive([native]).filter((e) => e.type === "ext.google.unparsed");
      expect(ext.length, String(native.author)).toBeGreaterThan(0);
      for (const e of ext) {
        expectNoLeaf(e, String(native.author));
        const carriedNative: unknown = Reflect.get(e, "native");
        for (const member of ["customMetadata", "custom_metadata"]) {
          const b = carriedNative !== null && typeof carriedNative === "object" ? Reflect.get(carriedNative, member) : undefined;
          expect(b !== undefined && b !== null && typeof b === "object" && Object.keys(b).length === 0, `${String(native.author)}: emptied ${member}`).toBe(false);
          if (b !== undefined && b !== null && typeof b === "object") expect(Object.hasOwn(b, "other"), `${String(native.author)}: other stays`).toBe(true);
        }
      }
    }
  });

  it("the emitted events, and the fold of them, deep-equal those from the same natives with the prefixed entries removed (and the metadata member removed where that empties it), with the same invoke id", () => {
    const out = drive(all);
    const ref = drive(all.map(stripped));
    expect(isDeepStrictEqual(JSON.parse(JSON.stringify(out)), JSON.parse(JSON.stringify(ref)))).toBe(true);
    expect(isDeepStrictEqual(JSON.parse(JSON.stringify(reduce(out))), JSON.parse(JSON.stringify(reduce(ref))))).toBe(true);
  });

  /**
   * Every `customMetadata` / `custom_metadata` object member found anywhere in a parsed JSON value, a JSON
   * document held in a string leaf included, that has a top-level entry named with the prefix. The prefix
   * anywhere else (a state key, a nested key below a kept entry, a string value) is not this item's surface.
   */
  const prefixedMetadata = (root: unknown): { found: string[]; seen: number } => {
    const found: string[] = [];
    let seen = 0;
    const stack: { v: unknown; at: string }[] = [{ v: root, at: "$" }];
    while (stack.length > 0) {
      const { v, at } = stack.pop()!;
      if (typeof v === "string") {
        const c = v.trimStart()[0];
        if ((c === "{" || c === "[") && v.includes("etadata")) {
          try {
            stack.push({ v: JSON.parse(v), at: `${at}<json>` });
          } catch {
            // not a JSON document: a plain string leaf
          }
        }
        continue;
      }
      if (v === null || typeof v !== "object") continue;
      if (Array.isArray(v)) {
        v.forEach((x, i) => stack.push({ v: x, at: `${at}[${i}]` }));
        continue;
      }
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if ((k === "customMetadata" || k === "custom_metadata") && x !== null && typeof x === "object" && !Array.isArray(x)) {
          seen += 1;
          for (const name of Object.keys(x as Record<string, unknown>)) if (name.startsWith(PREFIX)) found.push(`${at}.${k}.${name}`);
        }
        stack.push({ v: x, at: `${at}.${k}` });
      }
    }
    return { found, seen };
  };

  it("the corpus walk finds a top-level prefixed entry under either spelling of the member, at any depth and inside a JSON string leaf, and nothing else", () => {
    const planted = {
      events: [
        { customMetadata: { [`${PREFIX}a`]: 1, other: { [`${PREFIX}nested`]: 2 }, [NEAR_MISS]: 3 } },
        { deep: [{ raw: { custom_metadata: { [`${PREFIX}b`]: true } } }] },
        { body: JSON.stringify({ customMetadata: { [`${PREFIX}c`]: "x" } }) },
      ],
    };
    expect(prefixedMetadata(planted).found.sort()).toEqual([
      `$.events[0].customMetadata.${PREFIX}a`,
      `$.events[1].deep[0].raw.custom_metadata.${PREFIX}b`,
      `$.events[2].body<json>.customMetadata.${PREFIX}c`,
    ]);
    const clean = {
      actions: { stateDelta: { [`${PREFIX}state_key`]: "v", [`user:${PREFIX}state_key`]: "v" } },
      customMetadata: { other: { [`${PREFIX}nested`]: 1 }, [NEAR_MISS]: 2, note: `${PREFIX}in_a_value` },
      custom_metadata: [`${PREFIX}in_an_array`],
      text: `{"customMetadata": not json ${PREFIX}`,
    };
    expect(prefixedMetadata(clean)).toEqual({ found: [], seen: 1 });
  });

  it("no committed corpus native, golden or engine fixture holds a top-level prefixed entry under a customMetadata or custom_metadata member, so the rule changes no byte of any replay golden (the replay gate holds them)", () => {
    const hits: string[] = [];
    let files = 0;
    let members = 0;
    const walk = (dir: URL) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = new URL(name.isDirectory() ? `${name.name}/` : name.name, dir);
        if (name.isDirectory()) walk(p);
        else if (name.isFile() && name.name.endsWith(".json")) {
          files += 1;
          let parsed: unknown;
          try {
            parsed = JSON.parse(readFileSync(p, "utf8"));
          } catch {
            hits.push(`${p.pathname}: not JSON`);
            continue;
          }
          const { found, seen } = prefixedMetadata(parsed);
          members += seen;
          for (const at of found) hits.push(`${p.pathname}: ${at}`);
        }
      }
    };
    for (const root of [new URL("../corpus/", import.meta.url), new URL("../fixtures/", import.meta.url)]) if (existsSync(root)) walk(root);
    expect(hits).toEqual([]);
    // The walk read the corpus and met the member it guards: an empty pass is not a pass.
    expect(files).toBeGreaterThan(0);
    expect(members).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.69 — OpenAI refused computer action and screenshot bytes (rc.2), RUNNABLE,
// over the engine fixtures under fixtures/openai-hosted/ (built at the e2e pin
// from a scripted model, no live capture; see FIXTURES.md, OpenAI computer-tool
// engine fixtures). The item's four legs; headerless-verbatim and replay-control
// are COVERED-BY rows.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.69 — OpenAI refused computer action and screenshot bytes (rc.2): the executed round closes ok with the screenshot as bytes, the refused round closes denied with the message as text, the resumed rejection leads a fresh invoke, and a cancellation is not denied", () => {
  const CALL = "call_cu_1";
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const load = (name: string): JsonValue[] => JSON.parse(readFileSync(new URL(`../fixtures/openai-hosted/${name}.native.json`, import.meta.url), "utf8")) as JsonValue[];
  const drive = (name: string, invokeId: string, r: Reducer = new Reducer()): { out: AgEvent[]; r: Reducer } => {
    const natives = load(name);
    const n = createOpenaiNormalizer({ invokeId });
    const out = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
    for (const e of out) expect(AgEvent.safeParse(e).success, `${name}: ${JSON.stringify(e)}`).toBe(true);
    for (const e of out) r.push(e);
    return { out, r };
  };
  type Rec = Record<string, unknown>;
  const asRec = (v: unknown): Rec => v as Rec;
  const donesFor = (out: AgEvent[]) => out.filter((e) => e.type === "tool.done" && asRec(e)["toolCallId"] === CALL).map(asRec);
  const deniedCount = (out: AgEvent[]) => out.filter((e) => e.type === "tool.done" && asRec(e)["outcome"] === "denied").length;
  /** Every object in a tree with the given type and toolCallId. */
  const blocksOf = (tree: unknown, type: string): Rec[] => {
    const hits: Rec[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) { for (const x of v) walk(x); return; }
      if (v !== null && typeof v === "object") {
        const o = v as Rec;
        if (o["type"] === type && o["toolCallId"] === CALL) hits.push(o);
        for (const x of Object.values(o)) walk(x);
      }
    };
    walk(tree);
    return hits;
  };
  /** The first value of a key anywhere in a tree. */
  const findKey = (tree: unknown, key: string): unknown => {
    if (Array.isArray(tree)) { for (const x of tree) { const f = findKey(x, key); if (f !== undefined) return f; } return undefined; }
    if (tree !== null && typeof tree === "object") {
      const o = tree as Rec;
      if (Object.hasOwn(o, key)) return o[key];
      for (const x of Object.values(o)) { const f = findKey(x, key); if (f !== undefined) return f; }
    }
    return undefined;
  };
  const expectPngBytes = (file: Rec, label: string) => {
    const source = asRec(file["source"]);
    expect(source, label).toMatchObject({ type: "base64", mediaType: "image/png" });
    const data = String(source["data"]);
    expect(data.startsWith("data:"), `${label}: no data: header in source.data`).toBe(false);
    expect([...Buffer.from(data, "base64").subarray(0, 8)], `${label}: PNG signature`).toEqual(PNG);
  };

  it("§10.69(executed): the acknowledged-safety-check round closes one tool.done ok for call_cu_1 with the screenshot as base64 bytes (PNG signature) and mediaType image/png, carries executionStatus executed and the acknowledged safety checks verbatim, emits no denied close, and folds to one tool-result with no resync", () => {
    const { out, r } = drive("computer-safety-ack", "c69-ack");
    const dones = donesFor(out);
    expect(dones).toHaveLength(1);
    const d = dones[0]!;
    expect(d["outcome"]).toBe("ok");
    expect(deniedCount(out)).toBe(0);
    const files = (d["content"] as Rec[]).filter((b) => b["type"] === "image");
    expect(files).toHaveLength(1);
    expectPngBytes(files[0]!, "executed");
    const meta = asRec(d["providerMetadata"]);
    expect(meta["executionStatus"]).toBe("executed");
    const acks = findKey(load("computer-safety-ack"), "acknowledgedSafetyChecks");
    expect(acks, "the native carries acknowledgedSafetyChecks").toBeDefined();
    expect(meta["acknowledgedSafetyChecks"]).toEqual(acks);
    expect(r.needsResync).toBe(false);
    expect(blocksOf(r.result(), "tool-result")).toHaveLength(1);
  });

  it("§10.69(rejected-same-invoke): the refused round (output.providerData.approvalStatus rejected, no executionStatus) closes one tool.done denied for call_cu_1 with no isError, errorText or errorCode, the message as one text block before the image block, approvalStatus and message on providerMetadata; the fold holds the text once and no late-message", () => {
    const natives = load("computer-safety-reject");
    const rejection = ((): Rec => {
      const hits: Rec[] = [];
      const walk = (v: unknown) => {
        if (Array.isArray(v)) { for (const x of v) walk(x); return; }
        if (v !== null && typeof v === "object") { const o = v as Rec; if (o["approvalStatus"] === "rejected") hits.push(o); for (const x of Object.values(o)) walk(x); }
      };
      walk(natives);
      return hits[0] ?? {};
    })();
    expect(rejection["message"], "the native's rejection result carries a message").toBeDefined();
    const message = String(rejection["message"]);
    expect(message.length, "the native's rejection message").toBeGreaterThan(0);
    const { out, r } = drive("computer-safety-reject", "c69-reject");
    const dones = donesFor(out);
    expect(dones).toHaveLength(1);
    const d = dones[0]!;
    expect(d["outcome"]).toBe("denied");
    for (const k of ["isError", "errorText", "errorCode"]) expect(k in d, `no ${k} on the denied close`).toBe(false);
    const content = d["content"] as Rec[];
    expect(content).toHaveLength(2);
    expect(content[0]).toMatchObject({ type: "text", text: message });
    expect(content[1]!["type"]).toBe("image");
    expectPngBytes(content[1]!, "rejected");
    const meta = asRec(d["providerMetadata"]);
    expect(meta["approvalStatus"]).toBe("rejected");
    expect(meta["message"]).toBe(message);
    expect("executionStatus" in meta, "no executionStatus on the refused result").toBe(false);
    expect(r.needsResync).toBe(false);
    const results = blocksOf(r.result(), "tool-result");
    expect(results).toHaveLength(1);
    const texts = (results[0]!["content"] as Rec[]).filter((b) => b["type"] === "text" && b["text"] === message);
    expect(texts, "the folded tool-result holds the message once, as its text block").toHaveLength(1);
    expect(JSON.stringify(r.result()).includes("late-message"), "no late-message in the fold").toBe(false);
  });

  it("§10.69(rejected-resume): a rejected computer approval resumed in a fresh invoke emits a leading denied tool.done for call_cu_1 with a messageId that no message of the first invoke uses, in a turn no earlier invoke used and no tool.start for that id; the pair folded through one Reducer holds one tool-result for the call with no resync", () => {
    const shared = new Reducer();
    const { out: out1, r: r1 } = drive("computer-approval-reject.invoke1", "c69-r1");
    const { out: out2, r: r2 } = drive("computer-approval-reject.invoke2", "c69-r2");
    expect(r1.needsResync).toBe(false);
    expect(r2.needsResync).toBe(false);
    const turns1 = new Set<unknown>(out1.map((e) => asRec(e)["turnId"]).filter((t) => t !== undefined));
    const dones2 = out2.filter((e) => e.type === "tool.done").map(asRec);
    expect(dones2.length).toBeGreaterThan(0);
    const lead = dones2[0]!;
    expect(lead).toMatchObject({ toolCallId: CALL, outcome: "denied" });
    // INV-XINV states the property and no form: the result's message id is one that no message of the first invoke uses.
    expect(typeof lead["messageId"]).toBe("string");
    const ids1 = new Set<unknown>(out1.flatMap((e) => [e.type === "message.start" ? asRec(e)["id"] : undefined, asRec(e)["messageId"]]).filter((id) => id !== undefined));
    expect(ids1.has(lead["messageId"]), "a message id that the first invoke did not use").toBe(false);
    expect(turns1.has(lead["turnId"]), "a turn no earlier invoke used").toBe(false);
    expect(out2.some((e) => e.type === "tool.start" && asRec(e)["toolCallId"] === CALL), "no tool.start for the call in the resuming invoke").toBe(false);
    for (const k of ["isError", "errorText", "errorCode"]) expect(k in lead, `no ${k}`).toBe(false);
    expect(asRec(lead["providerMetadata"])["approvalStatus"]).toBe("rejected");
    for (const e of [...out1, ...out2]) shared.push(e);
    expect(shared.needsResync).toBe(false);
    expect(blocksOf(shared.result(), "tool-result")).toHaveLength(1);
  });

  it("§10.69(abort-not-denied): the SDK's cancellation result (providerData.status incomplete, no approvalStatus, no executionStatus) closes no tool.done denied — the call closes ok as today, the shape's own mapping being deferred", () => {
    const natives = load("computer-abort");
    expect(findKey(natives, "approvalStatus")).toBeUndefined();
    expect(findKey(natives, "executionStatus")).toBeUndefined();
    const { out, r } = drive("computer-abort", "c69-abort");
    expect(deniedCount(out)).toBe(0);
    const dones = donesFor(out);
    expect(dones).toHaveLength(1);
    expect(dones[0]!["outcome"]).toBe("ok");
    expect(r.needsResync).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.70 — ADK client-abort close (rc.3), RUNNABLE, over the engine-built
// fixtures under fixtures/adk-abort/ (@google/adk 2.3.0's real InMemoryRunner
// and LlmAgent, a scripted stub model, the host's abortSignal fired mid-run and
// runAsync read to its end — see FIXTURES.md). The item's normative legs feed
// no host-completion event (host obligation 4 sends none after an abort).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.70 — ADK client-abort close (rc.3): the INVOCATION_ABORTED seal closes the turn from push() as turn.abort cancelled, after its sealed calls close; an answered ask is no longer pending; the paused control and the lone-429 differential hold", () => {
  const SEAL_CODE = "INVOCATION_ABORTED";
  const SEAL_MESSAGE = "Invocation was aborted by client.";
  const TERM = new Set(["turn.done", "turn.error", "turn.abort"]);
  const ABORTED = ["a-text", "b-one-call", "b-two-calls", "c-ask-pending", "c-after-pause"] as const;
  const ASK_SHAPES = new Set(["c-ask-pending", "c-after-pause"]);
  type Rec = Record<string, unknown>;
  const asRec = (v: unknown): Rec => v as Rec;
  const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
  const load = (rel: string): Rec[] => (JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as unknown[]).filter(isRec);
  const fixtureNames = (shape: string): string[] => (["none", "sse"] as const).flatMap((mode) => [1, 2].map((i) => `${shape}.${mode}.${i}`));
  /** Drives one native stream through a fresh reference ADK normalizer: per-native outputs, the flush, and the fold. */
  const drive = (natives: Rec[], label: string) => {
    const n = createAdkNormalizer({ invokeId: `s10-abort-${label}` });
    const perNative: AgEvent[][] = [];
    for (const native of natives) {
      let evs: AgEvent[] = [];
      expect(() => { evs = n.push(toJsonValue(native)); }, `${label}: push() throws nothing`).not.toThrow();
      perNative.push(evs);
    }
    let flushed: AgEvent[] = [];
    expect(() => { flushed = n.flush(); }, `${label}: flush() throws nothing`).not.toThrow();
    const all = [...perNative.flat(), ...flushed];
    for (const e of all) expect(AgEvent.safeParse(e).success, `${label}: ${JSON.stringify(e).slice(0, 160)}`).toBe(true);
    const r = new Reducer();
    for (const e of all) r.push(e);
    return { perNative, flushed, all, r };
  };
  const responsesOf = (native: Rec): string[] => {
    const content = native["content"];
    const parts = isRec(content) && Array.isArray(content["parts"]) ? (content["parts"] as unknown[]) : [];
    return parts.flatMap((p) => (isRec(p) && isRec(p["functionResponse"]) && typeof p["functionResponse"]["id"] === "string" ? [p["functionResponse"]["id"] as string] : []));
  };
  /** The ids of ADK's own calls, which ask a person something (`adk_request_*`). */
  const helperCallIds = (natives: Rec[]): Set<string> => new Set(natives.flatMap((native) => {
    const content = native["content"];
    const parts = isRec(content) && Array.isArray(content["parts"]) ? (content["parts"] as unknown[]) : [];
    return parts.flatMap((p) => (isRec(p) && isRec(p["functionCall"]) && String(p["functionCall"]["name"]).startsWith("adk_request_") && typeof p["functionCall"]["id"] === "string" ? [p["functionCall"]["id"] as string] : []));
  }));
  const confirmationCallId = (natives: Rec[]): string | undefined => {
    for (const native of natives) {
      const content = native["content"];
      const parts = isRec(content) && Array.isArray(content["parts"]) ? (content["parts"] as unknown[]) : [];
      for (const p of parts) if (isRec(p) && isRec(p["functionCall"]) && p["functionCall"]["name"] === "adk_request_confirmation" && typeof p["functionCall"]["id"] === "string") return p["functionCall"]["id"] as string;
    }
    return undefined;
  };
  /** Every object in a tree with the given type (and toolCallId, when given). */
  const blocksOf = (tree: unknown, type: string, toolCallId?: string): Rec[] => {
    const hits: Rec[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) { for (const x of v) walk(x); return; }
      if (isRec(v)) { if (v["type"] === type && (toolCallId === undefined || v["toolCallId"] === toolCallId)) hits.push(v); for (const x of Object.values(v)) walk(x); }
    };
    walk(tree);
    return hits;
  };
  /** The folded turn record for a turn id: the object carrying that turnId and an outcome. */
  const turnRecord = (tree: unknown, turnId: unknown): Rec | undefined => {
    let found: Rec | undefined;
    const walk = (v: unknown) => {
      if (found) return;
      if (Array.isArray(v)) { for (const x of v) walk(x); return; }
      if (isRec(v)) { if (v["turnId"] === turnId && "outcome" in v && !("type" in v)) { found = v; return; } for (const x of Object.values(v)) walk(x); }
    };
    walk(tree);
    return found;
  };
  const sumUsage = (natives: Rec[], key: string): number => natives.filter((e) => e["partial"] !== true && isRec(e["usageMetadata"])).reduce((acc, e) => acc + Number(asRec(e["usageMetadata"])[key] ?? 0), 0);

  it("§10.70(adk): each captured 2.3.0 abort stream closes from the seal's push() with exactly one turn.abort reason cancelled as its last event — no error event, no turn.error, no paused or success close, one tool.done error per sealed call before it, nothing at flush; the fold needs no resync and holds an aborted record with no asks and one tool-result per sealed call", () => {
    let runs = 0;
    for (const shape of ABORTED) for (const name of fixtureNames(shape)) {
      const natives = load(`../fixtures/adk-abort/${name}.native.json`);
      const seal = natives[natives.length - 1]!;
      expect(seal["errorCode"], `${name}: the stream ends with the seal`).toBe(SEAL_CODE);
      expect(seal["errorMessage"], name).toBe(SEAL_MESSAGE);
      // §10 item 70 still counts a tool.done for ADK's own confirmation call. §8.0 item 26 allows no tool event for that call,
      // and it stands; the wording of item 70 waits for its correction. So the call is left out of the count here.
      const helpers = helperCallIds(natives);
      const sealed = responsesOf(seal).filter((id) => !helpers.has(id));
      const { perNative, flushed, all, r } = drive(natives, name);
      const fromSeal = perNative[perNative.length - 1]!;
      const aborts = all.filter((e) => e.type === "turn.abort").map(asRec);
      expect(aborts, `${name}: exactly one turn.abort`).toHaveLength(1);
      expect(aborts[0]!["reason"], name).toBe("cancelled");
      expect(fromSeal.length, `${name}: the seal's push() emits`).toBeGreaterThan(0);
      expect(asRec(fromSeal[fromSeal.length - 1])["type"], `${name}: the turn.abort is the last event of the seal's push()`).toBe("turn.abort");
      expect(flushed, `${name}: flush() emits nothing`).toEqual([]);
      const turnId = aborts[0]!["turnId"];
      expect(all.filter((e) => TERM.has(e.type) && asRec(e)["turnId"] === turnId), `${name}: one terminal for the turn`).toHaveLength(1);
      expect(all.filter((e) => e.type === "error"), `${name}: no error event`).toHaveLength(0);
      expect(all.filter((e) => e.type === "turn.error"), `${name}: no turn.error`).toHaveLength(0);
      expect(all.filter((e) => e.type === "turn.done"), `${name}: no paused or success close`).toHaveLength(0);
      const abortIndex = all.findIndex((e) => e.type === "turn.abort");
      const dones = all.filter((e) => e.type === "tool.done").map(asRec);
      expect(dones.map((d) => d["toolCallId"]).sort(), `${name}: one tool.done per sealed call`).toEqual([...sealed].sort());
      for (const d of dones) {
        expect(d, `${name}: ${String(d["toolCallId"])}`).toMatchObject({ outcome: "error", isError: true, errorText: SEAL_MESSAGE });
        expect(all.indexOf(d as unknown as AgEvent), `${name}: tool.done precedes the turn.abort`).toBeLessThan(abortIndex);
      }
      expect(all.filter((e) => e.type === "hitl.ask"), `${name}: hitl.ask count`).toHaveLength(ASK_SHAPES.has(shape) ? 1 : 0);
      expect(r.needsResync, name).toBe(false);
      const rec = turnRecord(r.result(), turnId);
      expect(rec, `${name}: the turn record`).toBeDefined();
      expect(rec!["outcome"], name).toEqual({ type: "aborted", reason: "cancelled" });
      const asks = rec!["asks"];
      expect(asks === undefined || (Array.isArray(asks) && asks.length === 0), `${name}: no asks on the aborted record`).toBe(true);
      expect(blocksOf(r.result(), "tool-result"), `${name}: one tool-result per sealed call`).toHaveLength(sealed.length);
      // informative: the message.end before the turn.abort carries the turn's usage iff a non-partial model event reported one
      const before = all.slice(0, abortIndex);
      const end = [...before].reverse().find((e) => e.type === "message.end");
      const total = sumUsage(natives, "totalTokenCount");
      if (total > 0) {
        expect(end, `${name}: a message.end precedes the turn.abort`).toBeDefined();
        expect(asRec(asRec(end)["usage"])["totalTokens"], `${name}: usage totalTokens`).toBe(total);
      } else expect(end === undefined || asRec(end)["usage"] === undefined, `${name}: no usage when no report`).toBe(true);
      runs++;
    }
    expect(runs).toBe(20);
  });

  it("§10.70(controls): the paused control still closes paused at flush naming the confirmation ask, and the engine-built lone 429 still emits one error and closes turn.error with that code and no turn.abort — the carve-out is keyed on the value", () => {
    for (const name of fixtureNames("c-control")) {
      const natives = load(`../fixtures/adk-abort/${name}.native.json`);
      expect(natives.some((e) => e["errorCode"] === SEAL_CODE), `${name}: no seal in the control`).toBe(false);
      const askId = confirmationCallId(natives);
      expect(askId, `${name}: the confirmation call`).toBeDefined();
      const { flushed, all, r } = drive(natives, name);
      const terms = all.filter((e) => TERM.has(e.type)).map(asRec);
      expect(terms, `${name}: one terminal`).toHaveLength(1);
      expect(terms[0]!["type"], name).toBe("turn.done");
      expect(flushed.some((e) => e.type === "turn.done"), `${name}: the paused close comes at flush`).toBe(true);
      const outcome = asRec(terms[0]!["outcome"]);
      expect(outcome["type"], name).toBe("paused");
      const asks = outcome["asks"] as Rec[];
      expect(asks, `${name}: one pending ask`).toHaveLength(1);
      expect(asRec(asks[0]!["metadata"])["requestCallId"], name).toBe(askId);
      expect(r.needsResync, name).toBe(false);
    }
    for (const mode of ["none", "sse"] as const) {
      const name = `lone-429.${mode}`;
      const natives = load(`../fixtures/adk-error/${name}.native.json`);
      const last = natives[natives.length - 1]!;
      expect(typeof last["errorCode"] === "string" && last["errorCode"] !== SEAL_CODE && typeof last["errorMessage"] === "string", `${name}: an errorCode other than the seal beside an errorMessage`).toBe(true);
      const { all, r } = drive(natives, name);
      const errors = all.filter((e) => e.type === "error").map(asRec);
      expect(errors, `${name}: one error event`).toHaveLength(1);
      expect(errors[0]!["code"], name).toBe(last["errorCode"]);
      const terms = all.filter((e) => TERM.has(e.type)).map(asRec);
      expect(terms.map((t) => t["type"]), `${name}: one turn.error, no turn.abort`).toEqual(["turn.error"]);
      expect(terms[0]!["code"], name).toBe(last["errorCode"]);
      expect(r.needsResync, name).toBe(false);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.65 — Wire-selected prototypes at the decode (rc.1; §13.7 (2)). The two
// receivers core's own legs leave out: a consuming ingest of an `ext.*` event,
// and the request carriers of an `AgClientCapabilities`
// (`AgInputEnvelope.capabilities`) and an `AgHitlAnswer` (a resume's
// `answers[]`), whose reference receiver is checkAgInput. Each value leg plants
// the member at the top level and nested; the bare parse is the negative
// control. Prototypes are asserted directly (toEqual ignores them).
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.65 — wire-selected prototypes at the decode (rc.1): an ext.* ingest and the request carriers of AgClientCapabilities and AgHitlAnswer drop an own __proto__ at every depth", () => {
  const VALUE_LEGS: Array<[string, string]> = [["object", '{"p":1}'], ["null", "null"], ["array", "[1]"], ["primitive", '"s"']];
  /** Every own `__proto__` and every non-ordinary prototype, by path (core's ingest.test.ts helper, repeated here). */
  const protoOffenders = (v: unknown, path = "$"): string[] => {
    if (v === null || typeof v !== "object") return [];
    const out: string[] = [];
    if (Object.getPrototypeOf(v) !== (Array.isArray(v) ? Array.prototype : Object.prototype)) out.push(`${path} prototype`);
    if (Object.hasOwn(v, "__proto__")) out.push(`${path}.__proto__`);
    for (const k of Object.keys(v)) out.push(...protoOffenders((v as Record<string, unknown>)[k], `${path}.${k}`));
    return out;
  };
  const extPlanted = (v: string) => `{"type":"ext.vendor.x","seq":3,"__proto__":${v},"payload":{"k":{"__proto__":${v},"v":[{"__proto__":${v},"w":"s"}]},"__proto__":${v}}}`;
  const EXT_PLAIN = '{"type":"ext.vendor.x","seq":3,"payload":{"k":{"v":[{"w":"s"}]}}}';
  const requestPlanted = (v: string) =>
    `{"protocol":"agjson","version":"${AGJSON_VERSION}","threadId":"th","turnId":"t","kind":"send","inputId":"in-2","forInputId":"in-1","__proto__":${v},"capabilities":{"__proto__":${v},"hitl":{"ask":true,"__proto__":${v}}},"answers":[{"askId":"a1","status":"resolved","__proto__":${v},"reply":{"__proto__":${v},"q":[{"__proto__":${v},"r":1}]}}]}`;
  const REQUEST_PLAIN = `{"protocol":"agjson","version":"${AGJSON_VERSION}","threadId":"th","turnId":"t","kind":"send","inputId":"in-2","forInputId":"in-1","capabilities":{"hitl":{"ask":true}},"answers":[{"askId":"a1","status":"resolved","reply":{"q":[{"r":1}]}}]}`;

  for (const [leg, v] of VALUE_LEGS) {
    it(`(ext ${leg}) ingestAgEvent on an ext.vendor.x event with the member planted at the top level and at three depths of its payload returns the event, not a stub, with no own __proto__ at any depth, ordinary prototypes and the other members deep-equal the unplanted event's; the bare parse keeps the member`, () => {
      const planted = JSON.parse(extPlanted(v)) as JsonValue;
      expect(protoOffenders(planted)).toEqual(["$.__proto__", "$.payload.__proto__", "$.payload.k.__proto__", "$.payload.k.v.0.__proto__"]);
      const e = ingestAgEvent(planted);
      expect(e).toBeDefined();
      expect(e?.type).toBe("ext.vendor.x");
      expect(protoOffenders(e)).toEqual([]);
      expect(e).toEqual(JSON.parse(EXT_PLAIN));
      expect(ingestAgEvent(JSON.parse(EXT_PLAIN) as JsonValue)).toEqual(e);
    });
    it(`(request ${leg}) checkAgInput on an AgInput that carries an answer, with the member planted at the top level, inside capabilities and its hitl, and inside an answer and its reply, accepts it with no own __proto__ at any depth, ordinary prototypes and the input deep-equal the unplanted one; the bare parse keeps the member`, () => {
      const planted = JSON.parse(requestPlanted(v)) as unknown;
      expect(protoOffenders(planted)).toEqual(["$.__proto__", "$.capabilities.__proto__", "$.capabilities.hitl.__proto__", "$.answers.0.__proto__", "$.answers.0.reply.__proto__", "$.answers.0.reply.q.0.__proto__"]);
      const r = checkAgInput(planted);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(protoOffenders(r.input)).toEqual([]);
      const plain = checkAgInput(JSON.parse(REQUEST_PLAIN));
      expect(plain.ok).toBe(true);
      if (plain.ok) expect(r.input).toEqual(plain.input);
    });
  }
  it("Object.prototype gains no member from any leg, and the planted object leg's member is not reachable through an ordinary object", () => {
    expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain("p");
    expect((({}) as Record<string, unknown>)["p"]).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.64 — Wire-selected prototypes at the fold (rc.1; §13.7 (3)): the item's
// named planted set, beyond core's own stream (reduce.test.ts plants tool.args,
// tool.done content[], text.start providerMetadata, state.delta, memory.write
// and a turn.done): turn.done.outcome.asks[].schema, usage with a byModel entry
// on turn.done, turn.error and message.end, block citations, tool-result
// content[] and structuredContent, messages.snapshot records, state.snapshot,
// both state.delta shapes and memory.write. The member is DEFINED as an own
// data property at every object node (never assigned: an assignment would run
// Object.prototype's setter). Folds are compared as JSON text (order-sensitive);
// prototypes are asserted directly.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.64 — wire-selected prototypes at the fold (rc.1): the item's named planted set, once per value leg, folds with no own __proto__ at any depth, ordinary prototypes, no resync, byte-equal to the unplanted fold and to the fold after a consuming ingest, and batch == incremental", () => {
  const VALUE_LEGS: Array<[string, JsonValue]> = [["object", { p: 1 }], ["null", null], ["array", [1]], ["primitive", "s"]];
  const protoOffenders = (v: unknown, path = "$"): string[] => {
    if (v === null || typeof v !== "object") return [];
    const out: string[] = [];
    if (Object.getPrototypeOf(v) !== (Array.isArray(v) ? Array.prototype : Object.prototype)) out.push(`${path} prototype`);
    if (Object.hasOwn(v, "__proto__")) out.push(`${path}.__proto__`);
    for (const k of Object.keys(v)) out.push(...protoOffenders((v as Record<string, unknown>)[k], `${path}.${k}`));
    return out;
  };
  /** Every object node below the event root gets an own `__proto__` data member; the event's own members are the carried siblings. */
  const plant = (v: unknown, value: JsonValue, top: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => plant(x, value, false));
    if (v === null || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) out[k] = plant((v as Record<string, unknown>)[k], value, false);
    if (!top) Object.defineProperty(out, "__proto__", { value: structuredClone(value), enumerable: true, writable: true, configurable: true });
    return out;
  };
  const T = "t1", M = "m1", TH = "th1";
  const USAGE = { inputTokens: 3, outputTokens: 4, byModel: { "model-a": { inputTokens: 3, outputTokens: 4 } } };
  const CITE = { kind: "char", citedText: "hi", documentIndex: 0, startCharIndex: 0, endCharIndex: 2 };
  const ASK = { askId: "a1", kind: "text", schema: { type: "object", properties: { x: { type: "string" } } } };
  const stream = (): Array<Record<string, unknown>> => [
    { type: "turn.start", seq: 0, threadId: TH, turnId: T },
    { type: "message.start", seq: 1, id: M, role: "assistant", turnId: T, threadId: TH },
    { type: "content.block", seq: 2, turnId: T, messageId: M, block: { type: "text", text: "hi", citations: [CITE] } },
    { type: "tool.start", seq: 3, toolCallId: "c1", name: "echo", turnId: T, messageId: M },
    { type: "tool.args.assembled", seq: 4, toolCallId: "c1", input: { q: { deep: [{ k: 1 }] } } },
    { type: "tool.done", seq: 5, toolCallId: "c1", turnId: T, content: [{ type: "text", text: "r" }], structuredContent: { a: [{ b: 1 }] }, outcome: "ok" },
    { type: "message.end", seq: 6, id: M, usage: USAGE },
    { type: "state.snapshot", seq: 7, snapshot: { cfg: { a: [{ b: 1 }] } } },
    { type: "state.delta", seq: 8, patch: { cfg: { a: 2, list: [{ x: 1 }] } } },
    { type: "state.delta", seq: 9, patch: [{ op: "add", path: "/cfg/b", value: { c: [{ d: 3 }] } }] },
    { type: "memory.write", seq: 10, scope: "user", key: "k", value: { pref: { tone: ["short"] } } },
    { type: "turn.done", seq: 11, turnId: T, outcome: { type: "paused", asks: [ASK] }, finishReason: "paused", usage: USAGE },
    { type: "turn.start", seq: 12, threadId: TH, turnId: "t2" },
    { type: "turn.error", seq: 13, turnId: "t2", message: "boom", usage: USAGE },
  ];
  // a messages.snapshot replaces the fold's messages, so its records are planted in a fold of their own
  const snapshotStream = (): Array<Record<string, unknown>> => [
    { type: "turn.start", seq: 0, threadId: TH, turnId: T },
    { type: "messages.snapshot", seq: 1, messages: [{ id: M, role: "assistant", content: [{ type: "text", text: "hi", citations: [CITE] }, { type: "tool-result", toolCallId: "c1", content: [{ type: "text", text: "r" }], structuredContent: { a: [{ b: 1 }] }, outcome: "ok" }], turnId: T, threadId: TH }], turns: [{ turnId: T, threadId: TH, usage: USAGE }] },
    { type: "turn.done", seq: 2, turnId: T, outcome: { type: "success" }, finishReason: "stop", usage: USAGE },
  ];
  const STREAMS: Array<[string, () => Array<Record<string, unknown>>]> = [["live", stream], ["snapshot", snapshotStream]];
  const fold = (evs: AgEvent[]) => {
    const batch = reduce(evs);
    const acc = new Reducer();
    for (const e of evs) acc.push(e);
    expect(JSON.stringify(acc.result())).toBe(JSON.stringify(batch.result));
    expect(acc.needsResync).toBe(batch.needsResync);
    return batch;
  };

  it("the unplanted streams are producer-strict valid and fold without a resync, and every member of the named set reaches a result (the set is a real fold, not a vacuous one)", () => {
    const texts = STREAMS.map(([, s]) => {
      const r = fold(s().map((e) => AgEvent.parse(e)));
      expect(r.needsResync).toBe(false);
      return JSON.stringify(r.result);
    });
    const text = texts.join("\n");
    for (const needle of ['"citations"', '"byModel"', '"schema"', '"state"', '"memory"', '{"a":[{"b":1}]}', '"tool-result"']) expect(text, needle).toContain(needle);
    expect(texts[1]).toContain('"citations"'); // the snapshot's own records carry the planted nodes
  });
  const firstDifference = (a: string, b: string): string => {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return `at ${i}: planted …${a.slice(Math.max(0, i - 140), i + 140)}… | control …${b.slice(Math.max(0, i - 140), i + 140)}…`;
  };

  for (const [leg, value] of VALUE_LEGS) {
    it(`(planted-set ${leg}) each planted stream folds with no own __proto__ at any depth and ordinary prototypes, needsResync false, byte-equal to the unplanted fold and to the fold after ingestAgEvents, batch == incremental, and no pushed event is mutated`, () => {
      for (const [name, s] of STREAMS) {
        const valid = s().map((e) => AgEvent.parse(e));
        const planted = valid.map((e) => plant(e, value, true)) as AgEvent[];
        const before = JSON.stringify(planted);
        expect((before.match(/"__proto__":/g) ?? []).length, name).toBeGreaterThanOrEqual(10); // non-vacuity: own data at every object node below the roots
        expect(JSON.stringify(valid), name).not.toContain('"__proto__"');
        const want = fold(valid);
        const got = fold(planted);
        expect(got.needsResync, name).toBe(false);
        expect(protoOffenders(got.result), name).toEqual([]);
        const gotText = JSON.stringify(got.result), wantText = JSON.stringify(want.result);
        expect(gotText === wantText ? "same" : firstDifference(gotText, wantText), name).toBe("same");
        expect(JSON.stringify(planted), name).toBe(before);
        const decoded = ingestAgEvents(JSON.parse(before) as JsonValue[]);
        expect(decoded, name).toHaveLength(planted.length);
        const decodedText = JSON.stringify(fold(decoded).result);
        expect(decodedText === wantText ? "same" : firstDifference(decodedText, wantText), `${name} after ingest`).toBe("same");
      }
      expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain("p");
      expect((({}) as Record<string, unknown>)["p"]).toBeUndefined();
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.66 — ADK interrupted close (rc.1; §8.0 item 17). The two Live barge-in
// captures (three interrupted generations) through the reference ADK
// normalizer, whole and cut after each generation's usage-only report before
// its turnComplete; cut points are derived from the natives, never pinned.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.66 — ADK interrupted close (rc.1): a Live stream whose interrupted event precedes the generation's usage-only report and turnComplete closes that turn with exactly one turn.abort{interrupted}, whole and cut before turnComplete", () => {
  type Ev = { type: string; turnId?: string; reason?: string; usage?: unknown };
  const corpus = new URL("../corpus/", import.meta.url);
  const TERM = new Set(["turn.done", "turn.error", "turn.abort"]);
  const DIRS = ["live-bargein-gemini38live", "live-bargein2-gemini38live"];
  const natives = (dir: string) => splitHostCompleteMarker(JSON.parse(readFileSync(new URL(`${dir}/adk.native.json`, corpus), "utf8")) as JsonValue[]).native;
  const obj = (n: JsonValue): Record<string, unknown> | undefined => (n !== null && typeof n === "object" && !Array.isArray(n) ? (n as Record<string, unknown>) : undefined);
  const partsOf = (n: JsonValue): unknown[] => ((obj(n)?.["content"] as { parts?: unknown[] } | undefined)?.parts ?? []);
  const isUsageOnly = (n: JsonValue) => obj(n) !== undefined && "usageMetadata" in obj(n)! && partsOf(n).length === 0 && obj(n)!["turnComplete"] !== true && obj(n)!["interrupted"] !== true;
  /** Each interrupted event's index, the usage-only report after it and the turnComplete after that. */
  const cuts = (nat: JsonValue[]): Array<{ i: number; u: number; c: number }> => {
    const out: Array<{ i: number; u: number; c: number }> = [];
    nat.forEach((n, i) => {
      if (obj(n)?.["interrupted"] !== true) return;
      const u = nat.findIndex((m, j) => j > i && isUsageOnly(m));
      const c = nat.findIndex((m, j) => j > i && obj(m)?.["turnComplete"] === true);
      expect(u, `interrupted at ${i}: a usage-only report follows`).toBeGreaterThan(i);
      expect(c, `interrupted at ${i}: turnComplete follows the report`).toBeGreaterThan(u);
      out.push({ i, u, c });
    });
    return out;
  };
  const checkCloses = (evs: Ev[], label: string): Ev[] => {
    for (const e of evs) expect(AgEvent.safeParse(e).success, `${label}: ${JSON.stringify(e).slice(0, 160)}`).toBe(true);
    const aborts = evs.filter((e) => e.type === "turn.abort" && e.reason === "interrupted");
    for (const a of aborts) {
      expect(evs.filter((e) => TERM.has(e.type) && e.turnId === a.turnId), `${label}: ${a.turnId} has one terminal`).toHaveLength(1);
      expect(evs.filter((e) => e.type === "turn.done" && e.turnId === a.turnId), `${label}: ${a.turnId} never closes done`).toHaveLength(0);
    }
    return aborts;
  };

  it("(adk) fed whole: one turn.abort{interrupted} per interrupted generation, that turn's only terminal, never a later turn.done, every event producer-strict valid; on the corpus each such abort directly follows a message.end carrying the turn's usage (the item's informative sentence)", async () => {
    let total = 0;
    for (const dir of DIRS) {
      const bare = natives(dir);
      const ks = cuts(bare);
      expect(ks.length, dir).toBeGreaterThan(0);
      const out = (await replayNatives(bare, "adk")).agjson as unknown as Ev[];
      const aborts = checkCloses(out, dir);
      expect(aborts.length, dir).toBe(ks.length);
      for (const a of aborts) {
        const prev = out[out.indexOf(a) - 1];
        expect(prev?.type, `${dir}: the event before ${a.turnId}'s abort`).toBe("message.end");
        expect(prev?.usage, `${dir}: that message.end carries usage`).toBeDefined();
      }
      total += aborts.length;
    }
    expect(total).toBe(3);
  });
  it("(adk-cut) fed cut after the usage-only report, before turnComplete: the interrupted turn's turn.abort{interrupted} is emitted by the end of flush(), that turn's only terminal, never a turn.done", async () => {
    let runs = 0;
    for (const dir of DIRS) {
      const bare = natives(dir);
      const ks = cuts(bare);
      for (const k of ks) {
        const label = `${dir} cut after native ${k.u}`;
        const out = (await replayNatives(bare.slice(0, k.u + 1), "adk")).agjson as unknown as Ev[];
        const aborts = checkCloses(out, label);
        expect(aborts.length, label).toBe(ks.filter((x) => x.u <= k.u).length);
        runs++;
      }
    }
    expect(runs).toBe(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.36 (rc.1 MAY-omit arm) — the core StreamAssembler's flush over an open
// nested turn: INV-TURN lets the subagent.done be omitted after a nested turn
// closed at flush. Driver named in the title; the claude facet's own flush emits
// turn.abort then subagent.done (its row) and is not this leg.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.36 — nested-turn closure at flush (rc.1): the subagent.done MAY be omitted after a nested turn closed at flush", () => {
  it("(core-flush) the core StreamAssembler's flush over an open nested turn emits exactly one turn.abort{stream-truncated} with that turnId, no usage and no subagent.done; the fold needs no resync", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.subagentStart("S", "t1");
    a.openMessage({ id: "ms", role: "assistant", turnId: "S", threadId: "th1" });
    const evs = [...a.drain(), ...a.flush()];
    for (const e of evs) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
    const types = evs.map((e) => e.type);
    expect(types).not.toContain("subagent.done");
    const nestedTerms = evs.filter((e) => ["turn.done", "turn.error", "turn.abort"].includes(e.type) && (e as { turnId?: string }).turnId === "S");
    expect(nestedTerms).toHaveLength(1);
    expect(nestedTerms[0]).toMatchObject({ type: "turn.abort", reason: "stream-truncated" });
    expect((nestedTerms[0] as { usage?: unknown }).usage).toBeUndefined();
    // innermost first: the nested turn closes before its parent
    expect(types.indexOf("turn.abort")).toBeLessThan(types.lastIndexOf("turn.abort"));
    const r = reduce(evs);
    expect(r.needsResync).toBe(false);
    expect(r.result.turns.find((t) => t.turnId === "S")?.outcome?.type).toBe("aborted");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.67 — Terminal usage coverage (rc.1; §4). A field-wise sweep over every
// committed golden: a top-level turn.done's per-step token counters are at
// least the final message.end.usage of each of the turn's own messages;
// nested terminals and turn.abort carry no usage; turn.error is outside the
// ≥ leg (the §4 costUsd-scope carve-out). The exercised set is counted and
// printed, since only message.end events that carry usage exercise the ≥ leg.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.67 — terminal usage coverage (rc.1): a top-level turn.done's usage is at least each own message's final message.end.usage, field-wise; nested terminals and aborts carry none", () => {
  const COUNTERS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "toolUseInputTokens", "totalTokens"] as const;
  type Ev = Record<string, unknown>;
  it("on every replay golden, over the seven token counters whatever either object's cumulative flag: 0 field-wise violations; every nested terminal and every turn.abort usage-less; the exercised population is printed and disclosed (pairs on claude, pi and vercel goldens only; toolUseInputTokens compared nowhere)", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const bad: string[] = [];
    let goldens = 0, topDone = 0, comparisons = 0, nested = 0, aborts = 0, errors = 0;
    const pairsBy: Record<string, number> = {}; // (terminal, own message with usage) pairs per framework
    const fieldsCompared = new Set<string>();
    for (const dir of readdirSync(corpus).sort()) {
      for (const f of readdirSync(new URL(`${dir}/`, corpus)).filter((x) => x.endsWith(".agjson.json")).sort()) {
        goldens++;
        const evs = JSON.parse(readFileSync(new URL(`${dir}/${f}`, corpus), "utf8")) as Ev[];
        const tag = `${dir}/${f}`;
        const nestedIds = new Set(evs.filter((e) => e["type"] === "subagent.start").map((e) => e["turnId"] as string));
        const msgTurn = new Map<string, string>();
        const lastUsage = new Map<string, Record<string, number>>(); // messageId → the final message.end.usage
        for (const e of evs) {
          if (e["type"] === "message.start" && typeof e["turnId"] === "string") msgTurn.set(e["id"] as string, e["turnId"] as string);
          if (e["type"] === "message.end" && e["usage"] && typeof e["usage"] === "object") lastUsage.set(e["id"] as string, e["usage"] as Record<string, number>);
        }
        for (const e of evs) {
          const type = e["type"] as string;
          if (!["turn.done", "turn.error", "turn.abort"].includes(type)) continue;
          const turnId = e["turnId"] as string | undefined;
          if (turnId !== undefined && nestedIds.has(turnId)) {
            nested++;
            if (e["usage"] !== undefined) bad.push(`${tag}: nested terminal ${turnId} carries usage`);
            continue;
          }
          if (type === "turn.abort") {
            aborts++;
            if (e["usage"] !== undefined) bad.push(`${tag}: turn.abort ${String(turnId)} carries usage`);
            continue;
          }
          if (type === "turn.error") { errors++; continue; } // outside the ≥ leg (§4 costUsd-scope carve-out)
          const usage = e["usage"] as Record<string, number> | undefined;
          if (usage === undefined) continue;
          topDone++;
          for (const [mid, mu] of lastUsage) {
            if (msgTurn.get(mid) !== turnId) continue;
            const fw = f.slice(0, -".agjson.json".length);
            pairsBy[fw] = (pairsBy[fw] ?? 0) + 1;
            for (const k of COUNTERS) {
              if (typeof usage[k] !== "number" || typeof mu[k] !== "number") continue;
              comparisons++;
              fieldsCompared.add(k);
              if (usage[k] < mu[k]) bad.push(`${tag}: ${String(turnId)}.${k} ${usage[k]} < ${mid}'s final message.end ${mu[k]}`);
            }
          }
        }
      }
    }
    // the exercised set, for the row's disclosure
    console.info(`§10.67 sweep: goldens ${goldens}, top-level turn.done with usage ${topDone}, pairs ${JSON.stringify(pairsBy)}, field comparisons ${comparisons} over ${[...fieldsCompared].sort().join(",")}, nested terminals ${nested}, aborts ${aborts}, turn.error (outside the ≥ leg) ${errors}`);
    expect(goldens).toBeGreaterThanOrEqual(81);
    expect(comparisons).toBeGreaterThan(0);
    // the disclosed population: pairs exist only where a message.end carries usage
    expect(Object.keys(pairsBy).sort()).toEqual(["claude", "openai", "pi", "vercel"]);
    expect(fieldsCompared.has("toolUseInputTokens")).toBe(false);
    expect(bad).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.22 (depth) — §0.2's depth bound (rc.1): a well-formed envelope past the
// consumer's bound is ignored in place with its seq slot kept, never a park and
// never a parse failure. Binds a consumer that adopts a bound; the reference's
// is AG_EVENT_MAX_DEPTH, counted from the event root (root at depth 0, a
// node's depth = the containers above it). Runs only on a core at or after the
// depth-guard commit; on the earlier guard it is red by design.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.22 (depth) — an envelope past the consumer's depth bound is ignored with its seq slot kept (rc.1, §0.2)", () => {
  const nest = (levels: number): JsonValue => { let v: JsonValue = 1; for (let i = 0; i < levels; i++) v = { a: v }; return v; };
  const open = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "tool.start", seq: 2, toolCallId: "c1", name: "calc", turnId: "t1", messageId: "m1" },
  ] as unknown as JsonValue[];
  const assembled = (levels: number) => ({ type: "tool.args.assembled", seq: 3, toolCallId: "c1", input: nest(levels) }) as unknown as JsonValue;
  const next = { type: "text.start", seq: 4, id: "b1", turnId: "t1", messageId: "m1" } as unknown as JsonValue;
  const maxNesting = (v: unknown, d = 0): number => (v !== null && typeof v === "object" ? Math.max(d, ...Object.values(v as Record<string, unknown>).map((x) => maxNesting(x, d + 1))) : d);

  it("a well-formed envelope past AG_EVENT_MAX_DEPTH is ignored in place with its seq slot kept: the ingest stub (raw cut at JSON_SAFE_MAX_DEPTH) and a direct push both leave the fold unparked and the next seq folds; an envelope at the bound folds normally; the bound counts containers above a node from the event root", () => {
    // the boundary, calibrated against the reference's own count: the first nesting the ingest stubs must sit at the
    // bound (`input` is at depth 1 below the event root; each `{a: …}` adds one container), within one level either way
    const rejects: unknown[] = [];
    let firstStubbed = -1;
    for (let k = AG_EVENT_MAX_DEPTH - 4; k <= AG_EVENT_MAX_DEPTH + 2; k++) {
      if (ingestAgEvent(assembled(k), { onReject: (r) => rejects.push(r) })?.type === "ext.agjson.ignored") { firstStubbed = k; break; }
    }
    expect(firstStubbed).toBeGreaterThanOrEqual(AG_EVENT_MAX_DEPTH - 2);
    expect(firstStubbed).toBeLessThanOrEqual(AG_EVENT_MAX_DEPTH);
    const atBound = firstStubbed - 1; // the deepest envelope the ingest still parses
    const okEv = ingestAgEvent(assembled(atBound), { onReject: (r) => rejects.push(r) });
    expect(okEv?.type).toBe("tool.args.assembled");
    const deepEv = assembled(firstStubbed); // one container deeper than the bound
    const stub = ingestAgEvent(deepEv, { onReject: (r) => rejects.push(r) }) as unknown as { type: string; seq: number; ignoredType?: string; raw?: unknown } | undefined;
    expect(rejects).toEqual([]); // a well-formed envelope is never a reject
    expect(stub).toMatchObject({ type: "ext.agjson.ignored", seq: 3, ignoredType: "tool.args.assembled" });
    expect(stub?.raw).toBeDefined();
    expect(maxNesting(stub)).toBeLessThanOrEqual(JSON_SAFE_MAX_DEPTH + 3); // the stub stays within the bound: raw cut at the emit limit
    expect(() => JSON.stringify(stub)).not.toThrow();
    // via the ingest: the stub occupies seq 3 and seq 4 folds
    const viaIngest = new Reducer();
    for (const e of [...open, stub as unknown as JsonValue, next]) viaIngest.push(ingestAgEvent(e) as AgEvent);
    expect(viaIngest.needsResync).toBe(false);
    expect(viaIngest.result().messages[0]?.content.some((b) => b.type === "text")).toBe(true);
    // a direct push of the deep event: the slot is counted, nothing is folded, no park
    const direct = new Reducer();
    for (const e of open) direct.push(ingestAgEvent(e) as AgEvent);
    direct.push(deepEv as unknown as AgEvent);
    expect(direct.needsResync).toBe(false);
    direct.push(ingestAgEvent(next) as AgEvent);
    expect(direct.needsResync).toBe(false);
    expect(JSON.stringify(direct.result())).not.toContain('"input":{"a":{"a"'); // the deep input was folded no further
    expect(direct.result().messages[0]?.content.some((b) => b.type === "text")).toBe(true);
    // control: at the bound the event folds normally
    const control = reduce([...open, assembled(atBound), next].map((e) => ingestAgEvent(e) as AgEvent));
    expect(control.needsResync).toBe(false);
    expect(JSON.stringify(control.result.messages)).toContain('"tool-call"');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// §8.0 item 17 + §2.2 / §6 Pattern 4 — a client Stop (claude-agent-sdk). An
// interruption the native stream signals (a result whose `terminal_reason`
// says the loop was aborted, or a true-only result flag) closes the turn with
// `turn.abort` exactly once and never a success `turn.done` (item 17); a call
// that started and was cut off by the Stop records `tool.done
// {outcome:"error", isError:true}` with the native text verbatim in content
// (§2.2: errorText only on error, optional) — never "denied", which every
// sentence assigning it reserves for a refusal that kept the call from running
// (§6 Pattern 4, §8.0 items 15 and 25 (b), §10 items 47 and 59). No §10 item
// yet — the item text travels with the next slice — so this leg has no
// manifest row; it binds the reference facet under the reading, on the live
// Stop captures (fixtures/claude-stop) plus planted vectors.
// ─────────────────────────────────────────────────────────────────────────────

describe("§8.0 item 17 + §2.2 — a client Stop (claude-agent-sdk): the interrupted turn closes turn.abort exactly once and never a success turn.done; a call stopped while running records error with the native text verbatim, never denied; a genuine refusal stays denied", () => {
  type Ev = Record<string, unknown>;
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const stops = new URL("../fixtures/claude-stop/", import.meta.url);
  const corpus = new URL("../corpus/", import.meta.url);
  const STOPS = ["text", "thinking", "tool", "subagent"] as const;
  const loadStop = (name: string): JsonValue[] => JSON.parse(readFileSync(new URL(`${name}.native.json`, stops), "utf8")) as JsonValue[];
  const loadCorpus = (dir: string): JsonValue[] => JSON.parse(readFileSync(new URL(`${dir}/claude.native.json`, corpus), "utf8")) as JsonValue[];
  const TERMINAL = ["turn.done", "turn.error", "turn.abort"];
  /** Drives the real facet one frame at a time; every event producer-strict,
   *  a clean fold; `flushed` is what flush() added. */
  const drive = (frames: JsonValue[], tag: string): { evs: AgEvent[]; flushed: AgEvent[]; fold: ReturnType<typeof reduce> } => {
    const n = createClaudeNormalizer({ ...CARRY_ALL, invokeId: "claude" });
    const pushed = frames.flatMap((f) => n.push(f));
    const flushed = n.flush();
    const evs = [...pushed, ...flushed];
    for (const e of evs) expect(AgEvent.safeParse(e).success, `${tag}: ${JSON.stringify(e)}`).toBe(true);
    const fold = reduce(evs);
    expect(fold.needsResync, tag).toBe(false);
    return { evs, flushed, fold };
  };
  const topLevelTurnIds = (evs: AgEvent[]): string[] => (evs as unknown as Ev[]).filter((e) => e["type"] === "turn.start").map((e) => e["turnId"] as string);
  /** Every turn the stream opened: top-level (`turn.start`) and nested (`subagent.start`, INV-TURN). */
  const openedTurnIds = (evs: AgEvent[]): string[] => (evs as unknown as Ev[]).filter((e) => e["type"] === "turn.start" || e["type"] === "subagent.start").map((e) => e["turnId"] as string);
  const terminalsOf = (evs: AgEvent[], turnId: string): Ev[] => (evs as unknown as Ev[]).filter((e) => TERMINAL.includes(e["type"] as string) && e["turnId"] === turnId);
  const toolDones = (evs: AgEvent[]): Ev[] => (evs as unknown as Ev[]).filter((e) => e["type"] === "tool.done");
  /** The native with its `result` frame(s) patched. */
  const withResult = (frames: JsonValue[], patch: (result: Record<string, unknown>) => Record<string, unknown>): JsonValue[] =>
    frames.map((f) => (isObj(f) && f["type"] === "result" ? (patch({ ...f }) as JsonValue) : f));
  /** The native text of the stopped Bash call's tool_result, as captured. */
  const stoppedCallText = (frames: JsonValue[]): { toolUseId: string; text: string } => {
    for (const f of frames) {
      if (!isObj(f) || f["type"] !== "user" || !isObj(f["message"])) continue;
      const content = f["message"]["content"];
      if (!Array.isArray(content)) continue;
      for (const b of content) if (isObj(b) && b["type"] === "tool_result" && typeof b["content"] === "string") return { toolUseId: b["tool_use_id"] as string, text: b["content"] };
    }
    throw new Error("no string tool_result in the tool Stop capture");
  };

  describe("(captured) each live Stop capture — text, thinking, tool, subagent (0.3.319): every opened turn, the subagent capture's nested turn included, closes with exactly one terminal, a turn.abort carrying a reason, from push(); no turn.done or turn.error for it; flush adds no terminal; the fold records it aborted", () => {
    for (const name of STOPS) {
      it(`${name}`, () => {
        const { evs, flushed, fold } = drive(loadStop(name), name);
        const tops = openedTurnIds(evs);
        expect(tops.length, `${name}: opened turns`).toBeGreaterThan(0);
        if (name === "subagent") expect(tops.length, "the subagent capture opens a nested turn").toBeGreaterThan(topLevelTurnIds(evs).length);
        for (const turnId of tops) {
          const terminals = terminalsOf(evs, turnId);
          expect(terminals, `${name}: ${turnId}`).toHaveLength(1);
          expect(terminals[0]).toMatchObject({ type: "turn.abort" });
          expect(typeof terminals[0]!["reason"], `${name}: reason is a string`).toBe("string");
          expect(terminalsOf(flushed, turnId), `${name}: flush adds no terminal for ${turnId}`).toHaveLength(0);
          const record = fold.result.turns.find((t) => t.turnId === turnId);
          expect(record?.outcome?.type, `${name}: fold outcome`).toBe("aborted");
        }
        expect((evs as unknown as Ev[]).filter((e) => e["type"] === "turn.done" && isObj(e["outcome"]) && (e["outcome"] as Ev)["type"] === "success" && tops.includes(e["turnId"] as string))).toEqual([]);
      });
    }
  });

  describe("(captured tool) the call that ran and was stopped", () => {
    it("records exactly one tool.done: outcome error, isError true, never denied, no errorCode, errorText a string if present, the native text verbatim in content, the harness stamp carried under _meta — and it precedes the turn.abort", () => {
      const frames = loadStop("tool");
      const { evs } = drive(frames, "tool");
      const { toolUseId, text } = stoppedCallText(frames);
      expect(text).toContain("stopped while running, not refused before it ran");
      const dones = toolDones(evs);
      expect(dones).toHaveLength(1);
      const done = dones[0]!;
      expect(done["toolCallId"]).toBe(toolUseId);
      expect(done["outcome"]).toBe("error");
      expect(done["outcome"]).not.toBe("denied");
      expect(done["isError"]).toBe(true);
      expect("errorCode" in done).toBe(false);
      if ("errorText" in done) expect(typeof done["errorText"]).toBe("string");
      expect(done["content"]).toEqual([{ type: "text", text }]);
      expect(done["_meta"]).toMatchObject({ "anthropic/toolResultMeta": { id: toolUseId, non_execution_kind: "user-rejected" } });
      const types = evs.map((e) => e.type);
      expect(types.indexOf("tool.done")).toBeLessThan(types.indexOf("turn.abort"));
    });
  });

  describe("(control) a genuine refusal stays denied", () => {
    it("(corpus) defer-tool-sonnet5-resume-deny: three calls refused before running (permission-rule stamps, listed in permission_denials, terminal_reason completed) record denied with no isError, and the turn closes turn.done", () => {
      const frames = loadCorpus("defer-tool-sonnet5-resume-deny");
      const { evs } = drive(frames, "resume-deny");
      const dones = toolDones(evs);
      expect(dones.length).toBeGreaterThan(0);
      for (const d of dones) {
        expect(d["outcome"], String(d["toolCallId"])).toBe("denied");
        expect("isError" in d, String(d["toolCallId"])).toBe(false);
      }
      for (const turnId of topLevelTurnIds(evs)) expect(terminalsOf(evs, turnId).map((e) => e["type"])).toEqual(["turn.done"]);
    });
    it("(planted) the captured tool Stop with its result no longer reporting an interruption (a completed success result): the same stamp now records denied, and the turn closes turn.done — the stamp alone never makes an error", () => {
      const frames = withResult(loadStop("tool"), (r) => ({ ...r, subtype: "success", is_error: false, terminal_reason: "completed", result: "" }));
      const { evs } = drive(frames, "tool-completed");
      const dones = toolDones(evs);
      expect(dones).toHaveLength(1);
      expect(dones[0]!["outcome"]).toBe("denied");
      expect("isError" in dones[0]!).toBe(false);
      for (const turnId of topLevelTurnIds(evs)) expect(terminalsOf(evs, turnId).map((e) => e["type"])).toEqual(["turn.done"]);
    });
    it("(planted) the captured tool Stop with the call listed in the result's permission_denials: a refusal whose turn then stopped — denied, while the turn still closes turn.abort", () => {
      const { toolUseId } = stoppedCallText(loadStop("tool"));
      const frames = withResult(loadStop("tool"), (r) => ({ ...r, permission_denials: [{ tool_name: "Bash", tool_use_id: toolUseId, tool_input: {} }] }));
      const { evs } = drive(frames, "tool-listed");
      const dones = toolDones(evs);
      expect(dones).toHaveLength(1);
      expect(dones[0]!["outcome"]).toBe("denied");
      for (const turnId of topLevelTurnIds(evs)) expect(terminalsOf(evs, turnId).map((e) => e["type"])).toEqual(["turn.abort"]);
    });
  });

  describe("(captured tool, cut) INV-FLUSH (3) — the tool capture cut before its result frame: the stopped call's tool_result arrived, the run's result never does", () => {
    it("flush emits no tool.done for the call it still holds; beyond the open message's message.end and the ext carries of frames already received it adds only one turn.abort (reason stream-truncated); the fold keeps the tool-call block with no result and needs no resync", () => {
      const frames = loadStop("tool");
      const cutAt = frames.findIndex((f) => isObj(f) && f["type"] === "result");
      expect(cutAt, "the capture carries a result frame").toBeGreaterThan(0);
      const cut = frames.slice(0, cutAt);
      const { toolUseId } = stoppedCallText(cut);
      const { evs, flushed, fold } = drive(cut, "tool-cut");
      expect(toolDones(evs)).toEqual([]);
      const tops = topLevelTurnIds(evs);
      expect(tops).toHaveLength(1);
      const turnId = tops[0]!;
      expect(terminalsOf(evs, turnId)).toHaveLength(1);
      expect(flushed.filter((e) => !e.type.startsWith("ext.")).map((e) => e.type)).toEqual(["message.end", "turn.abort"]);
      expect(flushed.at(-1)).toMatchObject({ type: "turn.abort", turnId, reason: "stream-truncated" });
      expect(fold.result.turns.find((t) => t.turnId === turnId)?.outcome).toEqual({ type: "aborted", reason: "stream-truncated" });
      const blocks = fold.result.messages.flatMap((m) => m.content as readonly Ev[]);
      expect(blocks.map((b) => [b["type"], b["toolCallId"]])).toEqual([["tool-call", toolUseId]]);
    });
  });

  describe("(planted flags) a true-only result flag on a success result is the native stream signalling interruption", () => {
    const HOST = "echo-sonnet5"; // a corpus run on every release line that ends in a plain success result (terminal_reason completed, no denials)
    const plant = (flag: string, value: unknown): JsonValue[] => loadCorpus(HOST).map((f) => (isObj(f) && f["type"] === "result" ? ({ ...f, [flag]: value } as JsonValue) : f));
    for (const flag of ["stopped_by_permission_check", "interrupted_by_shutdown"] as const) {
      it(`${flag}: true on the success result closes the turn with one turn.abort and no turn.done; the unplanted run closes turn.done success`, () => {
        const base = drive(loadCorpus(HOST), HOST);
        for (const turnId of topLevelTurnIds(base.evs)) expect(terminalsOf(base.evs, turnId).map((e) => e["type"])).toEqual(["turn.done"]);
        const planted = drive(plant(flag, true), `${HOST}+${flag}`);
        const tops = topLevelTurnIds(planted.evs);
        expect(tops.length).toBeGreaterThan(0);
        for (const turnId of tops) {
          const terminals = terminalsOf(planted.evs, turnId);
          expect(terminals.map((e) => e["type"]), `${flag}: ${turnId}`).toEqual(["turn.abort"]);
          expect(planted.fold.result.turns.find((t) => t.turnId === turnId)?.outcome?.type).toBe("aborted");
        }
      });
      it(`${flag}: a value that is not literally true (false, "true", 1) leaves the success close in place`, () => {
        for (const v of [false, "true", 1]) {
          const { evs } = drive(plant(flag, v), `${HOST}+${flag}=${JSON.stringify(v)}`);
          for (const turnId of topLevelTurnIds(evs)) expect(terminalsOf(evs, turnId).map((e) => e["type"]), `${flag}=${JSON.stringify(v)}`).toEqual(["turn.done"]);
        }
      });
    }
  });
});

// §10.31 — the ADK OAuth-flow prefixes (rc.4), RUNNABLE, facet-driven. The natives leg reads the
// flow's `state` value and the ADK-issued authorization URI out of each committed ADK-Python native
// and scans the serialized events and fold with every occurrence of that URI removed, raw and in the
// form it takes inside a JSON string (the streamed arguments); the controls leg is synthetic.
describe("§10.31 — ADK OAuth-flow shared-state entries (rc.4; §8.0 item 28(b)): entries under adk_oauth_state: and adk_oauth_credential: leave state.delta by name; the state value survives only inside the ADK-issued authorization URI", () => {
  type Rec = Record<string, unknown>;
  const dir = new URL("../fixtures/adk-oauth-state/", import.meta.url);
  const STATE_PREFIX = "adk_oauth_state:";
  const CREDENTIAL_PREFIX = "adk_oauth_credential:";
  const load = (name: string): Rec[] => JSON.parse(readFileSync(new URL(`${name}.native.json`, dir), "utf8")) as Rec[];
  const drive = (natives: unknown[], hostCompleted: boolean): AgEvent[] => {
    // One Normalizer per invoke (§8.0 obligation 3). The host-completion event is read only under the opt-in.
    const n = hostCompleted ? createAdkNormalizer({ hostCompletion: true }) : createAdkNormalizer();
    const out: AgEvent[] = [];
    for (const ev of natives) expect(() => out.push(...n.push(ev as never))).not.toThrow();
    if (hostCompleted) out.push(...n.push({ type: ADK_HOST_COMPLETE_TYPE } as never));
    out.push(...n.flush());
    for (const e of out) expect(() => AgEvent.parse(e), JSON.stringify(e).slice(0, 120)).not.toThrow();
    return out;
  };
  /** `text` with every occurrence of `uri` removed, as written and as it reads inside a JSON string. */
  const withoutUri = (text: string, uri: string): string => {
    const once = JSON.stringify(uri).slice(1, -1);
    const twice = JSON.stringify(once).slice(1, -1);
    return text.split(twice).join("").split(once).join("").split(uri).join("");
  };
  for (const name of ["wf-oauth", "wf-oauth-pkce"] as const) {
    for (const hostCompleted of [false, true]) {
      it(`(adk-oauth-natives) ${name}, host completion ${hostCompleted ? "fed" : "not fed"}: no state.delta; the state value only inside the ADK-issued authorization URI; the PKCE code verifier nowhere`, () => {
        const natives = load(name);
        expect(natives).toHaveLength(1);
        const native = natives[0]!;
        const stateDelta = (native["actions"] as Rec)["stateDelta"] as Rec;
        const stateKeys = Object.keys(stateDelta).filter((k) => k.startsWith(STATE_PREFIX));
        expect(stateKeys, `${name}: the native carries the flow's state under the prefix`).toHaveLength(1);
        const V = stateDelta[stateKeys[0]!] as string;
        expect(typeof V === "string" && V.length >= 16, `${name}: a state string`).toBe(true);
        const nativeText = JSON.stringify(native);
        const uriMatch = /"authUri":"((?:[^"\\]|\\.)*)"/.exec(nativeText);
        expect(uriMatch, `${name}: the native carries an authorization URI`).not.toBeNull();
        const U = JSON.parse(`"${uriMatch![1]!}"`) as string;
        expect(U.includes(V), `${name}: the URI's query carries the state value`).toBe(true);
        const credKeys = Object.keys(stateDelta).filter((k) => k.startsWith(CREDENTIAL_PREFIX));
        expect(credKeys).toHaveLength(name === "wf-oauth-pkce" ? 1 : 0);
        const verifierMatch = /"codeVerifier":"([^"\\]+)"/.exec(nativeText);
        expect(verifierMatch !== null, `${name}: a PKCE code verifier is present only in the PKCE native`).toBe(name === "wf-oauth-pkce");

        const out = drive(natives, hostCompleted);
        expect(out.filter((e) => e.type === "state.delta"), `${name}: every entry is left out, so no state.delta`).toHaveLength(0);
        const fold = reduce(out);
        expect(fold.needsResync, name).toBe(false);
        const eventsText = JSON.stringify(out);
        const foldText = JSON.stringify(fold.result);
        expect(eventsText.includes(JSON.stringify(U).slice(1, -1)) || eventsText.includes(U), `${name}: the ADK-issued URI is carried (non-vacuity)`).toBe(true);
        expect(withoutUri(eventsText, U).includes(V), `${name}: the state value outside the authorization URI, in an event`).toBe(false);
        expect(withoutUri(foldText, U).includes(V), `${name}: the state value outside the authorization URI, in the fold`).toBe(false);
        // With host completion the turn closes paused and its ask carries the URI again; without it the single-event
        // native ends as a truncated stream. Either way the scan above covers every event and the fold.
        const terminals = (out as unknown as Rec[]).filter((e) => e["type"] === "turn.done" || e["type"] === "turn.abort" || e["type"] === "turn.error");
        expect(terminals, `${name}: one terminal`).toHaveLength(1);
        if (hostCompleted) {
          expect(terminals[0]!["type"], `${name}: the host-completed close`).toBe("turn.done");
          expect(JSON.stringify(terminals[0]).includes(JSON.stringify(U).slice(1, -1)), `${name}: the paused close carries the authorization URI`).toBe(true);
        } else {
          expect(terminals[0]!["type"], `${name}: no host completion`).toBe("turn.abort");
        }
        for (const text of [eventsText, foldText]) {
          expect(text.includes(STATE_PREFIX), `${name}: a key under the state prefix`).toBe(false);
          expect(text.includes(CREDENTIAL_PREFIX), `${name}: a key under the credential prefix`).toBe(false);
          if (verifierMatch !== null) expect(text.includes(verifierMatch[1]!), `${name}: the PKCE code verifier`).toBe(false);
        }
      });
    }
  }
  it("(adk-oauth-controls) one entry under a named prefix beside a key without the colon, a key with another prefix first and an ordinary entry holding a member keyed like the prefix: a patch of exactly the three near-miss entries, each byte-identical", () => {
    const controls = {
      adk_oauth_state: "near-miss-no-colon",
      "app:adk_oauth_state:wf:node@1": "near-miss-other-prefix-first",
      ordinary: { "adk_oauth_state:wf:node@1": "nested-string-member", n: 1 },
    };
    const native = {
      invocationId: "inv_10_31",
      author: "agent",
      content: { role: "model", parts: [{ text: "done" }] },
      turnComplete: true,
      finishReason: "STOP",
      actions: { stateDelta: { "adk_oauth_state:wf:node@1": "PLANTED_state_value", ...controls } },
    };
    const out = drive([native], false);
    const deltas = out.filter((e) => e.type === "state.delta") as unknown as Rec[];
    expect(deltas).toHaveLength(1);
    const patch = deltas[0]!["patch"] as Rec;
    expect(Object.keys(patch).sort()).toEqual(Object.keys(controls).sort());
    expect(JSON.stringify(patch)).toBe(JSON.stringify(controls));
    expect(JSON.stringify(out).includes("PLANTED_state_value")).toBe(false);
    expect(JSON.stringify(reduce(out).result).includes("PLANTED_state_value")).toBe(false);
  });
});

// §10.31 — ADK's reserved session-state names (rc.6), RUNNABLE, facet-driven over synthetic natives,
// plus a scan of the replay goldens. The reserved-name test is restated here from §8.0 item 28 (b):
// the key begins with `__adk_internal_`, directly or after one leading `app:`, `user:` or `temp:`.
describe("§10.31 — ADK's reserved session-state names (rc.6; §8.0 item 28(b)): an entry under a name ADK reserves for its own components leaves state.delta and the state map of a carried native by name; near misses ride", () => {
  type Rec = Record<string, unknown>;
  const RESERVED = "__adk_internal_";
  const reservedName = (key: string): boolean => {
    const scope = ["app:", "user:", "temp:"].find((p) => key.startsWith(p));
    return (scope === undefined ? key : key.slice(scope.length)).startsWith(RESERVED);
  };
  const LEAVES = ["S31R-leaf-json", "S31R-leaf-object", "S31R-leaf-deeper", "S31R-leaf-app", "S31R-leaf-temp"];
  /** The six reserved-name entries, interleaved with the seven near misses and one ordinary entry, in native key order. */
  const entries: [string, unknown][] = [
    ["__adk_internal_a", JSON.stringify({ token: LEAVES[0] })],
    ["app:user:__adk_internal_a", "near-miss-second-scope"],
    ["user:__adk_internal_a", { access: LEAVES[1], more: { refresh: LEAVES[2] } }],
    ["x:__adk_internal_a", "near-miss-other-prefix"],
    ["app:__adk_internal_a", LEAVES[3]],
    ["my__adk_internal_a", "near-miss-inside-the-name"],
    ["temp:__adk_internal_a", LEAVES[4]],
    ["user:my__adk_internal_a", "near-miss-scoped-inside-the-name"],
    ["__adk_internal_b", true],
    ["__adk_internala", "near-miss-no-trailing-underscore"],
    ["__adk_internal_", null],
    ["__ADK_INTERNAL_a", "near-miss-case"],
    ["holder", { __adk_internal_a: "nested-member-kept", n: 1 }],
    ["note", "ordinary-kept"],
  ];
  const reservedEntries = entries.filter(([k]) => reservedName(k));
  const keptEntries = entries.filter(([k]) => !reservedName(k));
  const drive = (native: unknown, options: { carryOriginal?: boolean } = {}): AgEvent[] => {
    const before = JSON.stringify(native);
    const n = createAdkNormalizer(options);
    const out: AgEvent[] = [];
    expect(() => out.push(...n.push(native as never))).not.toThrow();
    out.push(...n.flush());
    for (const e of out) expect(() => AgEvent.parse(e), JSON.stringify(e).slice(0, 120)).not.toThrow();
    expect(JSON.stringify(native), "the pushed native is unchanged").toBe(before);
    return out;
  };
  const leaked = (text: string): string[] => LEAVES.filter((l) => text.includes(l));

  it("the entry set is the item's: six reserved names, seven near misses and one ordinary entry", () => {
    expect(reservedEntries.map(([k]) => k)).toEqual(["__adk_internal_a", "user:__adk_internal_a", "app:__adk_internal_a", "temp:__adk_internal_a", "__adk_internal_b", "__adk_internal_"]);
    expect(keptEntries).toHaveLength(8);
    expect(leaked(JSON.stringify(Object.fromEntries(reservedEntries))).sort()).toEqual([...LEAVES].sort());
    expect(leaked(JSON.stringify(Object.fromEntries(keptEntries)))).toEqual([]);
  });

  it("(adk-reserved-keys) six reserved-name entries beside seven near misses and an ordinary entry: a patch of exactly the near-miss and ordinary entries, each byte-identical; no planted leaf in an event or the fold; the event types of the native without them; reserved names alone give no state.delta", () => {
    const recognised = (stateDelta: Rec) => ({
      invocationId: "inv_10_31_reserved",
      author: "agent",
      content: { role: "model", parts: [{ text: "done" }] },
      turnComplete: true,
      finishReason: "STOP",
      actions: { stateDelta },
    });
    const out = drive(recognised(Object.fromEntries(entries)));
    const deltas = out.filter((e) => e.type === "state.delta") as unknown as Rec[];
    expect(deltas).toHaveLength(1);
    expect(JSON.stringify(deltas[0]!["patch"])).toBe(JSON.stringify(Object.fromEntries(keptEntries)));
    const fold = reduce(out);
    expect(fold.needsResync).toBe(false);
    expect(leaked(JSON.stringify(out))).toEqual([]);
    expect(leaked(JSON.stringify(fold.result))).toEqual([]);
    expect(Object.keys(deltas[0]!["patch"] as Rec).filter(reservedName)).toEqual([]);
    expect(Object.keys((fold.result.state ?? {}) as Rec).filter(reservedName)).toEqual([]);
    expect(JSON.stringify(fold.result.state)).toBe(JSON.stringify(Object.fromEntries(keptEntries)));
    const without = drive(recognised(Object.fromEntries(keptEntries)));
    expect(out.map((e) => e.type)).toEqual(without.map((e) => e.type));

    const alone = drive(recognised(Object.fromEntries(reservedEntries)));
    expect(alone.filter((e) => e.type === "state.delta")).toHaveLength(0);
    expect(leaked(JSON.stringify(alone))).toEqual([]);
    expect(reduce(alone).needsResync).toBe(false);
  });

  for (const member of ["stateDelta", "state_delta"] as const) {
    it(`(adk-reserved-unparsed) a native the normalizer cannot map, its map under actions.${member}: on request one unparsed event whose native is the pushed native less the reserved-name entries and temp:x of that one map; the near misses, the sibling member and the top-level state member ride; reserved names alone leave {}; unasked it carries no native`, () => {
      const unmappable = (map: Rec) => ({
        invocationId: 7,
        actions: { [member]: map, skipSummarization: true },
        state: { __adk_internal_a: "top-level-state-member-kept" },
      });
      const withTemp: [string, unknown][] = [["temp:x", "temp-entry-left-out"], ...entries];
      const native = unmappable(Object.fromEntries(withTemp));
      const out = drive(native, { carryOriginal: true });
      expect(out.filter((e) => e.type === "state.delta")).toHaveLength(0);
      const carried = out.filter((e) => e.type === "ext.google.unparsed") as unknown as Rec[];
      expect(carried).toHaveLength(1);
      const expected = unmappable(Object.fromEntries(keptEntries));
      expect(JSON.stringify(carried[0]!["native"])).toBe(JSON.stringify(expected));
      expect(leaked(JSON.stringify(out))).toEqual([]);
      expect(JSON.stringify(out).includes("temp-entry-left-out")).toBe(false);
      expect(JSON.stringify(out).includes("top-level-state-member-kept")).toBe(true);

      const alone = drive(unmappable(Object.fromEntries(reservedEntries)), { carryOriginal: true });
      const aloneCarried = alone.filter((e) => e.type === "ext.google.unparsed") as unknown as Rec[];
      expect(aloneCarried).toHaveLength(1);
      expect(JSON.stringify(aloneCarried[0]!["native"])).toBe(JSON.stringify(unmappable({})));
      expect(leaked(JSON.stringify(alone))).toEqual([]);

      const unasked = drive(native).filter((e) => e.type === "ext.google.unparsed") as unknown as Rec[];
      expect(unasked).toHaveLength(1);
      expect("native" in unasked[0]!).toBe(false);
    });
  }

  it("(adk-reserved-goldens) no committed replay golden holds a state.delta patch key, or a key of the actions state map of a native carried in an unparsed event, that the reserved-name test matches", () => {
    const corpus = new URL("../corpus/", import.meta.url);
    const hits: string[] = [];
    let goldens = 0;
    let patches = 0;
    let carriedNatives = 0;
    const isRec = (v: unknown): v is Rec => v !== null && typeof v === "object" && !Array.isArray(v);
    const scan = (events: Rec[], tag: string): void =>
      events.forEach((e, i) => {
        const type = String(e["type"]);
        if (type === "state.delta" && isRec(e["patch"])) {
          patches += 1;
          for (const k of Object.keys(e["patch"])) if (reservedName(k)) hits.push(`${tag}[${i}] patch.${k}`);
        }
        if (/^ext\..+\.unparsed$/.test(type)) {
          carriedNatives += 1;
          const actions = isRec(e["native"]) ? (e["native"] as Rec)["actions"] : undefined;
          if (!isRec(actions)) return;
          for (const m of ["stateDelta", "state_delta"]) {
            const map = actions[m];
            if (isRec(map)) for (const k of Object.keys(map)) if (reservedName(k)) hits.push(`${tag}[${i}] native.actions.${m}.${k}`);
          }
        }
      });
    for (const dir of readdirSync(corpus, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const name of readdirSync(new URL(`${dir.name}/`, corpus))) {
        if (!name.endsWith(".agjson.json")) continue;
        goldens += 1;
        const events = JSON.parse(readFileSync(new URL(`${dir.name}/${name}`, corpus), "utf8")) as Rec[];
        scan(events, `${dir.name}/${name}`);
      }
    }
    expect(hits).toEqual([]);
    // The scan read the goldens and met a state.delta: an empty pass is not a pass.
    expect(goldens).toBeGreaterThan(0);
    expect(patches).toBeGreaterThan(0);
    // The recordings need hold no carried native. The scan's second surface is shown on a made-up one, in both
    // spellings of the map, and its first on a made-up patch: each reserved name is a hit.
    const reserved = `${RESERVED}made_up`;
    expect(reservedName(reserved)).toBe(true);
    const before = carriedNatives;
    scan(
      [
        { type: "ext.google.unparsed", seq: 0, native: { actions: { stateDelta: { [reserved]: 1, plain: 2 } } } },
        { type: "ext.google.unparsed", seq: 1, native: { actions: { state_delta: { [`user:${reserved}`]: 1 } } } },
        { type: "state.delta", seq: 2, patch: { [`app:${reserved}`]: 1 } },
      ],
      "made-up",
    );
    expect(carriedNatives).toBe(before + 2);
    expect(hits).toEqual([`made-up[0] native.actions.stateDelta.${reserved}`, `made-up[1] native.actions.state_delta.user:${reserved}`, `made-up[2] patch.app:${reserved}`]);
  });
});

// §10.24 — the confirmation-pending literal over the engine-built fixtures (rc.7; §8.0 item 25 (a)).
// fixtures/adk-confirm-batch holds what the pinned @google/adk yields when one event answers a
// confirmation-gated call beside another call: the placeholder arrives on an event whose actions do
// not name the gated call, and the confirmation request follows on a later event.
describe("§10.24(adk-pending-literal-engine) — ADK's confirmation-pending literal on the engine-built batch fixtures (rc.7; §8.0 item 25 (a))", () => {
  type Rec = Record<string, unknown>;
  const PENDING = "This tool call requires confirmation, please approve or reject.";
  const dir = new URL("../fixtures/adk-confirm-batch/", import.meta.url);
  const load = (name: string): Rec[] => JSON.parse(readFileSync(new URL(`${name}.native.json`, dir), "utf8")) as Rec[];
  const partsOf = (e: Rec): Rec[] => ((e["content"] as Rec | undefined)?.["parts"] as Rec[] | undefined) ?? [];
  const namedIn = (e: Rec, member: string): string[] => Object.keys(((e["actions"] as Rec | undefined)?.[member] as Rec | undefined) ?? {});
  for (const [name, askKinds] of [["gated-beside-plain.invoke1", ["approval"]], ["credential-beside-gated.invoke1", ["auth", "approval"]]] as const) {
    for (const hostCompleted of [false, true]) {
      it(`(adk-pending-literal-engine) ${name}, host completion ${hostCompleted ? "fed" : "not fed"}: the gated call has no result while its ask waits, the turn closes paused naming the asks, and the fold does not resync`, () => {
        const natives = load(name);
        // The fixture holds the shape: the literal on an event that does not name its call, the request later.
        const at = natives.findIndex((e) => partsOf(e).some((p) => ((p["functionResponse"] as Rec | undefined)?.["response"] as Rec | undefined)?.["error"] === PENDING));
        expect(at, `${name}: a response carrying the literal`).toBeGreaterThanOrEqual(0);
        const gated = (partsOf(natives[at]!).find((p) => ((p["functionResponse"] as Rec | undefined)?.["response"] as Rec | undefined)?.["error"] === PENDING)!["functionResponse"] as Rec)["id"] as string;
        expect(namedIn(natives[at]!, "requestedToolConfirmations")).not.toContain(gated);
        expect(namedIn(natives[at]!, "requestedAuthConfigs")).not.toContain(gated);
        const later = natives.findIndex((e, i) => i > at && namedIn(e, "requestedToolConfirmations").includes(gated));
        expect(later, `${name}: the confirmation request follows`).toBeGreaterThan(at);
        const requestId = (partsOf(natives[later]!).find((p) => (p["functionCall"] as Rec | undefined)?.["name"] === "adk_request_confirmation")!["functionCall"] as Rec)["id"] as string;

        const n = hostCompleted ? createAdkNormalizer({ hostCompletion: true }) : createAdkNormalizer();
        const out: AgEvent[] = [];
        for (const e of natives) expect(() => out.push(...n.push(e as never))).not.toThrow();
        if (hostCompleted) out.push(...n.push({ type: ADK_HOST_COMPLETE_TYPE } as never));
        out.push(...n.flush());
        for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
        const recs = out as unknown as Rec[];
        expect(recs.filter((e) => e["type"] === "tool.done" && e["toolCallId"] === gated)).toHaveLength(0);
        expect(recs.filter((e) => e["type"] === "tool.done" && e["outcome"] === "error")).toHaveLength(0);
        const asks = recs.filter((e) => e["type"] === "hitl.ask");
        expect(asks.map((a) => a["kind"])).toEqual([...askKinds]);
        expect(asks.filter((a) => a["kind"] === "approval").map((a) => [a["toolCallId"], (a["metadata"] as Rec)["requestCallId"]])).toEqual([[gated, requestId]]);
        const terminals = recs.filter((e) => e["type"] === "turn.done" || e["type"] === "turn.abort" || e["type"] === "turn.error");
        expect(terminals).toHaveLength(1);
        const outcome = terminals[0]!["outcome"] as { type: string; asks: Rec[] };
        expect(terminals[0]!["type"]).toBe("turn.done");
        expect(outcome.type).toBe("paused");
        expect(outcome.asks.map((a) => a["askId"])).toEqual(asks.map((a) => a["askId"]));
        expect(reduce(out).needsResync).toBe(false);
      });
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// §10.71 / §10.72 — Pi system messages omitted; a reply on an approval (rc.8)
// Item 71 binds normalizers targeting Pi: the reference Pi normalizer runs it
// and the four other packages record it N/A. Item 72 binds a host that dispatches answers to a framework;
// the reference SDK ships none.
// ─────────────────────────────────────────────────────────────────────────────

describe("§10.23(pi) — a Pi stop reason with no AgJSON target (draft.4)", () => {
  const run = (stopReason: string) => {
    const m = { role: "assistant", content: [{ type: "text", text: "ok" }], api: "anthropic-messages", provider: "anthropic", model: "m-1", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 }, stopReason, thinkingLevel: "off", timestamp: 1 };
    const natives = [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: m }, { type: "message_end", message: m }, { type: "turn_end", message: m, toolResults: [] }, { type: "agent_end", messages: [m] }];
    const n = createPiNormalizer({ invokeId: "i", threadId: "T" });
    const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
    const done = out.filter((e) => e.type === "turn.done");
    expect(done, stopReason).toHaveLength(1);
    return done[0]!;
  };
  it("§10.23(pi): a stopReason Pi's mapping does not know → finishReason unknown + finishReasonRaw byte for byte; deferred → other + finishReasonRaw; stop, length and toolUse carry no finishReasonRaw", () => {
    for (const raw of ["a_reason_of_the_future", "Weird Value", "other"]) expect(run(raw), raw).toMatchObject({ finishReason: "unknown", finishReasonRaw: raw });
    expect(run("deferred")).toMatchObject({ finishReason: "other", finishReasonRaw: "deferred" });
    for (const [native, mapped] of [["stop", "stop"], ["length", "token_limit"], ["toolUse", "tool_call"]] as const) {
      const done = run(native);
      expect(done, native).toMatchObject({ finishReason: mapped });
      expect(done, native).not.toHaveProperty("finishReasonRaw");
    }
  });
});

describe("§10.71 — Pi system messages omitted (rc.8; §8.0 item 39)", () => {
  type Obj = { [k: string]: unknown };
  const MARKER = "ext.silverprotocol.system-message-omitted";
  // One instance's planted leaves; `k` makes them distinct per instance.
  const leaves = (k: string) => ({ content: `LEAF-content-${k}`, section: `LEAF-section-${k}`, value: `LEAF-value-${k}`, added: `LEAF-added-${k}`, desc: `LEAF-desc-${k}`, schema: `LEAF-schema-${k}`, removed: `LEAF-removed-${k}` });
  const tool = (l: ReturnType<typeof leaves>, i: number): Obj => ({ name: `${l.added}-${i}`, description: l.desc, parameters: { type: "object", properties: { [l.schema]: { type: "string" } } } });
  const said = (l: ReturnType<typeof leaves>): Obj => ({ content: l.content, sections: { [l.section]: l.value } });
  const changed = (l: ReturnType<typeof leaves>): Obj => ({ toolsAdded: [tool(l, 1), tool(l, 2)], toolsRemoved: [{ name: l.removed }] });
  const system = (more: Obj): Obj => ({ role: "system", content: "", timestamp: 1, ...more });
  // The three kinds of system message: (a) text and sections only, (b) an empty content and a tool change, (c) both.
  const KINDS: Array<[string, (l: ReturnType<typeof leaves>) => Obj, number, number]> = [
    ["a", (l) => system(said(l)), 0, 0],
    ["b", (l) => system(changed(l)), 2, 1],
    ["c", (l) => system({ ...said(l), ...changed(l) }), 2, 1],
  ];
  const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const assistant = (t: string, more: Obj = {}): Obj => ({ role: "assistant", content: [{ type: "text", text: t }], api: "anthropic-messages", provider: "anthropic", model: "m-1", usage: USAGE, stopReason: "stop", thinkingLevel: "off", timestamp: 1, ...more });
  const whole = (m: Obj): Obj[] => [{ type: "message_start", message: m }, { type: "message_end", message: m }];
  const reply = (t: string): Obj[] => [...whole(assistant(t)), { type: "turn_end", message: assistant(t), toolResults: [] }];
  const OPEN: Obj[] = [{ type: "agent_start" }, { type: "turn_start" }];
  const close = (messages: Obj[]): Obj => ({ type: "agent_end", messages });
  // Where the message sits: (d) between two assistant messages of one run, (e) first after the run's first turn_start.
  // `sys` is the system message, or undefined for the same stream with it removed from all three deliveries.
  const PLACES: Array<[string, (sys: Obj | undefined) => Obj[]]> = [
    ["d", (sys) => [...OPEN, ...reply("one"), { type: "turn_start" }, ...(sys ? whole(sys) : []), ...reply("two"), close(sys ? [sys] : [])]],
    ["e", (sys) => [...OPEN, ...(sys ? whole(sys) : []), ...reply("one"), close(sys ? [sys] : [])]],
  ];
  const drive = (natives: Obj[]) => {
    const n = createPiNormalizer({ invokeId: "i", threadId: "T" });
    const perPush = natives.map((e) => n.push(toJsonValue(e)));
    const out = [...perPush.flat(), ...n.flush()];
    for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
    const folded = reduce(out);
    expect(folded.needsResync).toBe(false);
    return { out, perPush, folded };
  };
  // The emitted events with every marker removed and the later seqs renumbered.
  const serialized = (out: AgEvent[]): string => JSON.stringify(out.filter((e) => e.type !== MARKER).map((e, seq) => ({ ...e, seq })));
  const deltasOf = (out: AgEvent[]): string => {
    const by = new Map<string, string>();
    for (const e of out) if (e.type === "text.delta") by.set(e.id ?? "", (by.get(e.id ?? "") ?? "") + e.delta);
    return [...by.values()].join("\n");
  };
  const expectNoLeaf = (r: ReturnType<typeof drive>, tag: string): void => {
    for (const hay of [JSON.stringify(r.out), deltasOf(r.out), JSON.stringify(r.folded.result)]) expect(hay, tag).not.toMatch(/LEAF/);
  };
  const expectMarker = (r: ReturnType<typeof drive>, natives: Obj[], added: number, removed: number, tag: string): void => {
    const markers = r.out.filter((e) => e.type === MARKER);
    const starts = natives.filter((e) => e["type"] === "message_start" && (e["message"] as Obj)["role"] === "system");
    expect(markers.length, tag).toBe(starts.length);
    // each is returned by the push that received that message_start, and no other push returns one
    natives.forEach((e, i) => expect(r.perPush[i]!.filter((x) => x.type === MARKER).length, `${tag} push ${i}`).toBe(starts.includes(e) ? 1 : 0));
    for (const m of markers) {
      const members = Object.keys(m).filter((k) => !["seq", "type", "id", "turnId", "messageId", "parentId", "_meta"].includes(k)).sort();
      expect(members, tag).toEqual(["toolsAdded", "toolsRemoved"]);
      expect([Reflect.get(m, "toolsAdded"), Reflect.get(m, "toolsRemoved")], tag).toEqual([added, removed]);
      const turnStarts = r.out.filter((e) => e.type === "turn.start");
      const opener = [...turnStarts].reverse().find((e) => e.seq < m.seq);
      expect(opener, `${tag}: a turn.start precedes the marker`).toBeDefined();
      const turnId = Reflect.get(opener!, "turnId") as string;
      const terminal = r.out.find((e) => /^turn\.(done|error|abort)$/.test(e.type) && Reflect.get(e, "turnId") === turnId);
      expect(terminal, `${tag}: the marker's turn has a terminal`).toBeDefined();
      expect(terminal!.seq, tag).toBeGreaterThan(m.seq);
      if (Reflect.get(m, "turnId") !== undefined) expect(Reflect.get(m, "turnId"), tag).toBe(turnId);
    }
  };

  it("(a)–(e) each kind of system message at each place, two instances each: nothing of it on the wire or in the fold, one marker per message_start with the two counts, inside its turn, and nothing else on the stream changes", () => {
    for (const [kind, build, added, removed] of KINDS) {
      for (const [place, at] of PLACES) {
        const runs = ["one", "two"].map((k) => {
          const tag = `(${kind})(${place}) instance ${k}`;
          const natives = at(build(leaves(k)));
          const r = drive(natives);
          expectNoLeaf(r, tag);
          expectMarker(r, natives, added, removed, tag);
          // the same native stream with the system message removed from all three deliveries
          const stripped = drive(at(undefined));
          expect(stripped.out.filter((e) => e.type === MARKER), tag).toHaveLength(0);
          expect(serialized(r.out), tag).toBe(serialized(stripped.out));
          return JSON.stringify(r.out);
        });
        // two instances that differ only in their leaves
        expect(runs[0], `(${kind})(${place})`).toBe(runs[1]);
      }
    }
  });

  it("(f) a system message's message_start as the first native event: a turn.start precedes the marker and that turn carries an outcome after the fold", () => {
    for (const [kind, build, added, removed] of KINDS) {
      const runs = ["one", "two"].map((k) => {
        const tag = `(f)(${kind}) instance ${k}`;
        const sys = build(leaves(k));
        const natives = [...whole(sys), ...OPEN, ...reply("one"), close([sys])];
        const r = drive(natives);
        expectNoLeaf(r, tag);
        expectMarker(r, natives, added, removed, tag);
        expect(r.out[0]!.type, tag).toBe("turn.start");
        expect(r.folded.result.turns[0]!.outcome, tag).toBeDefined();
        return JSON.stringify(r.out);
      });
      expect(runs[0], `(f)(${kind})`).toBe(runs[1]);
    }
  });

  // The reference Pi normalizer has one mode: the omission is always in force,
  // so there is no second run to compare a control with. Each control asserts
  // that no marker is emitted and that the message is mapped by its own role.
  it("(g)–(h) controls holding the same leaves: an assistant message, a tool-result message and a user message emit no marker, and the omission reaches none of them", () => {
    for (const k of ["one", "two"]) {
      const l = leaves(k);
      const holds = { ...said(l), ...changed(l) };
      const assistantMsg = assistant(l.content, { sections: holds["sections"], toolsAdded: holds["toolsAdded"], toolsRemoved: holds["toolsRemoved"] });
      const g1 = drive([...OPEN, ...whole(assistantMsg), { type: "turn_end", message: assistantMsg, toolResults: [] }, close([assistantMsg])]);
      expect(g1.out.filter((e) => e.type === MARKER), `(g) assistant ${k}`).toHaveLength(0);
      expect(JSON.stringify(g1.folded.result), `(g) assistant ${k}`).toContain(l.content);
      const calling = assistant("", { content: [{ type: "toolCall", id: "c1", name: "t", arguments: {} }], stopReason: "toolUse" });
      const toolResult: Obj = { role: "toolResult", toolCallId: "c1", toolName: "t", content: [{ type: "text", text: l.content }], details: {}, isError: false, timestamp: 2, ...holds };
      const g2 = drive([...OPEN, ...whole(calling), { type: "tool_execution_end", toolCallId: "c1", toolName: "t", isError: false, durationMs: 4, result: { content: [{ type: "text", text: l.content }], details: {} } }, { type: "message_end", message: toolResult }, { type: "turn_end", message: calling, toolResults: [] }, close([])]);
      expect(g2.out.filter((e) => e.type === MARKER), `(g) tool result ${k}`).toHaveLength(0);
      expect(JSON.stringify(g2.out), `(g) tool result ${k}`).toContain(l.content);
      const user: Obj = { role: "user", timestamp: 1, ...holds };
      const h = drive([...OPEN, ...whole(user), ...reply("one"), close([user])]);
      expect(h.out.filter((e) => e.type === MARKER), `(h) user ${k}`).toHaveLength(0);
    }
  });
});

describe("§10.72 — a reply on an approval (rc.8; §7)", () => {
  it.skip("N/A: §10 item 72 binding sentence and the §10 preamble — the item binds an implementation that dispatches an AgHitlAnswer to a framework; the reference SDK ships none", () => {});
});

// §10.73 — ADK failure text off the wire (rc.9; §8.0 items 35 and 36, §13.12). Fresh synthetic natives, one case
// per shape of the item, each instance through a fresh normalizer. A leaf is planted in every error message,
// `a2a:error` entry and copy of one; two instances of a shape differ only in their leaves, which differ in length.
describe("§10.73 — ADK failure text off the wire (rc.9): the error message of an event without an error code, or of one that reports a failed call to a remote agent, reaches no emitted event, nor does an exact copy in a later error member; ADK's own approval texts keep their meaning", () => {
  type Obj = { [k: string]: JsonValue };
  const U = "ADK reported an error message without an error code. The message is left out.";
  const R = "ADK reported that a call to a remote agent failed. The message is left out.";
  const PENDING = "This tool call requires confirmation, please approve or reject.";
  const REJECT = ["This tool call is rejected.", "Tool call rejected from confirmation flow."];
  const POLICY = "This tool call is rejected by policy engine.";
  const run = (natives: Obj[], completed = true) => {
    const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true, carryErrorText: true });
    const out = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...(completed ? n.push({ type: "__host_complete__" }) : []), ...n.flush()];
    const r = new Reducer();
    for (const e of out) r.push(e);
    const invalid = out.filter((e) => !AgEvent.safeParse(e).success).length;
    expect(invalid).toBe(0);
    return { out, json: JSON.stringify(out), text: JSON.stringify(out) + JSON.stringify(r.result()) };
  };
  const ev = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "remote", ...extra });
  const raws = (out: AgEvent[]) => out.flatMap((e) => { const b: any = e.type === "content.block" ? (e as any).block : undefined; return b?.type === "provider-raw" ? [b.raw] : []; });
  const closes = (out: AgEvent[]) => out.filter((e) => /^turn\.(done|error|abort)$/.test(e.type)).map((e) => [e.type, (e as any).code, (e as any).message]);
  const errors = (out: AgEvent[]) => out.filter((e) => e.type === "error").map((e) => [(e as any).code, (e as any).message]);
  const dones = (out: AgEvent[]) => out.filter((e) => e.type === "tool.done").map((e) => e as any);
  const unparsed = (out: AgEvent[]) => out.filter((e) => e.type === "ext.google.unparsed");
  // Two leaves of different lengths. Each is a sentence: a short text of letters, digits, `_` and `-` makes no copies (§8.0 item 54).
  const L = { one: "LEAF 1a", two: "LEAF 2bbbbbbbbbbbb" } as const;
  const X = { one: "XLEAF 1c", two: "XLEAF 2dddddddddd" } as const;
  type K = keyof typeof L;
  const pair = (f: (k: K) => Obj[]) => {
    const a = run(f("one")), b = run(f("two"));
    expect(a.text).not.toMatch(/LEAF/); expect(b.text).not.toMatch(/LEAF/);
    expect(a.json).toBe(b.json);
    expect(a.text).not.toContain("a2a:error");
    return a;
  };
  const call: Obj = { invocationId: "inv-1", author: "root", content: { role: "model", parts: [{ functionCall: { id: "call-1", name: "r", args: {} } }] } };
  const fr = (response: JsonValue, extra: Obj = {}): Obj => ({ invocationId: "inv-1", author: "user", content: { role: "user", parts: [{ functionResponse: { id: "call-1", name: "r", response } }] }, ...extra });
  const outp = (output: JsonValue): Obj => ({ invocationId: "inv-1", author: "r", output });

  it("(adk) shape (a)", () => { for (const tc of [true, false]) { const a = pair((k) => [ev({ errorMessage: L[k], ...(tc ? { turnComplete: true } : {}) })]); expect(raws(a.out)).toEqual([{ errorMessage: U }]); expect(errors(a.out)).toEqual([]); } });
  it("(adk) shapes (b)(c)", () => {
    for (const entry of [(k: K): JsonValue => L[k], (k: K): JsonValue => ({ nested: X[k] })]) {
      const a = pair((k) => [ev({ errorMessage: L[k], turnComplete: true, customMetadata: { "a2a:error": entry(k), other: { keep: 1 } } })]);
      expect(raws(a.out)).toEqual([{ customMetadata: { other: { keep: 1 } }, errorMessage: U }]);
    }
  });
  it("(adk) shape (d)", () => { const a = pair((k) => [ev({ errorMessage: L[k], turnComplete: true, customMetadata: { "a2a:response": { kind: "status-update", status: { state: "failed" } } } })]); expect(raws(a.out).some((r: any) => r.errorMessage === U)).toBe(true); });
  it("(adk) shape (e)", () => { const a = pair((k) => [ev({ partial: true, content: { role: "model", parts: [{ text: "So far." }] } }), ev({ errorMessage: L[k], turnComplete: true, customMetadata: { "a2a:error": L[k], other: 1 } })]); expect(a.text).toContain("So far."); expect(raws(a.out).some((r: any) => r.errorMessage === U)).toBe(true); });
  it("(adk) shape (f)", () => {
    for (const native of [
      (k: K): Obj[] => [{ author: "r", errorMessage: L[k], customMetadata: { "a2a:error": L[k], other: 1 } }],
      (k: K): Obj[] => [{ author: "r", error_message: L[k], custom_metadata: { "a2a:error": L[k], other: 1 } }],
      (k: K): Obj[] => [{ author: "r", errorCode: "", error_code: "A2A_CLIENT_ERROR", error_message: L[k] }],
      (k: K): Obj[] => [{ author: "r", errorMessage: L[k], error_message: X[k] }, outp({ error: X[k] })],
      (k: K): Obj[] => [{ author: "r", errorMessage: "", error_message: X[k] }, outp({ error: X[k] })],
    ]) { const a = pair(native); expect(unparsed(a.out).length).toBeGreaterThan(0); }
  });
  it("(adk) shape (f), a message in the Python spelling on an event that follows a finished turn: no leaf in any emitted event", () => {
    // Without host completion a turn closes at ADK's final response; an event that then follows with no content
    // leaves by an ext event, not by a block. The rule binds any event the normalizer emits, so that path is fed too.
    const answer: Obj = { invocationId: "inv-1", author: "writer", content: { role: "model", parts: [{ text: "Done." }] }, partial: false, finishReason: "STOP" };
    const late = (k: K): Obj => ({ invocationId: "inv-1", author: "checker", error_message: L[k], customMetadata: { "a2a:error": X[k], other: 1 } });
    const drive = (k: K) => {
      const n = createAdkNormalizer({ invokeId: "adk" });
      const out = [...[answer, late(k)].flatMap((e) => n.push(toJsonValue(e))), ...n.flush()];
      for (const e of out) expect(AgEvent.safeParse(e).success, JSON.stringify(e)).toBe(true);
      const r = new Reducer();
      for (const e of out) r.push(e);
      return { out, text: JSON.stringify(out) + JSON.stringify(r.result()) };
    };
    const a = drive("one"), b = drive("two");
    expect(a.text).not.toMatch(/LEAF/);
    expect(a.text).not.toContain("a2a:error");
    expect(JSON.stringify(a.out)).toBe(JSON.stringify(b.out));
    // the event is carried, with the fixed statement where the message was
    expect(a.text).toContain(U);
    expect(a.out.some((e) => e.type.startsWith("ext.google."))).toBe(true);
  });
  it("(adk) shape (g)", () => {
    for (const code of ["", " ", "\u00a0", "\u200b", "\u00ad", "\ufeff", "\u3164"]) {
      const a = pair((k) => [ev({ errorCode: code, errorMessage: L[k], turnComplete: true })]);
      expect(errors(a.out), JSON.stringify(code)).toEqual([[undefined, U]]); expect(closes(a.out), JSON.stringify(code)).toEqual([["turn.error", undefined, U]]);
    }
    for (const code of [7, true] as JsonValue[]) { const a = pair((k) => [ev({ errorCode: code, errorMessage: L[k], turnComplete: true })]); expect(errors(a.out)).toEqual([]); expect(raws(a.out).some((r: any) => r.errorCode === code)).toBe(true); }
    expect(errors(pair((k) => [ev({ errorCode: null, errorMessage: L[k], turnComplete: true })]).out)).toEqual([]);
  });
  it("(adk) shape (h)", () => {
    for (const m of [(k: K): JsonValue => ({ a: L[k] }), (k: K): JsonValue => [L[k]], (_: K): JsonValue => 5]) for (const code of [undefined, ""]) {
      const a = pair((k) => [ev({ errorMessage: m(k), turnComplete: true, ...(code === undefined ? {} : { errorCode: code }) })]);
      expect(errors(a.out)).toEqual([]);
    }
    const n = run([ev({ errorMessage: null, turnComplete: true })]);
    expect(n.text).not.toContain(U); expect(errors(n.out)).toEqual([]);
  });
  const I: Array<[string, (k: K) => Obj]> = [
    ["A2A_CLIENT_ERROR", (k) => ({ errorCode: "A2A_CLIENT_ERROR", errorMessage: L[k], customMetadata: { "a2a:error": L[k] } })],
    ["A2A_CLIENT_ERROR", (k) => ({ errorCode: "A2A_CLIENT_ERROR", errorMessage: L[k] })],
    ["UNAVAILABLE", (k) => ({ errorCode: "UNAVAILABLE", errorMessage: L[k], customMetadata: { "a2a:error": L[k] } })],
  ];
  it("(adk) shape (i)", () => {
    for (const [code, f] of I) { const a = pair((k) => [ev(f(k))]); expect(errors(a.out)).toEqual([[code, R]]); expect(closes(a.out)).toEqual([["turn.error", code, R]]); }
    for (const f of [
      (k: K): Obj => ({ author: "r", error_code: "A2A_CLIENT_ERROR", error_message: L[k], custom_metadata: { "a2a:error": L[k] } }),
      (k: K): Obj => ({ author: "r", error_code: "A2A_CLIENT_ERROR", error_message: L[k] }),
      (k: K): Obj => ({ author: "r", error_code: "UNAVAILABLE", error_message: L[k], custom_metadata: { "a2a:error": L[k] } }),
    ]) { const a = pair((k) => [f(k)]); expect(unparsed(a.out).length).toBe(1); }
  });
  it("(adk) shape (j)", () => {
    for (const [, f] of I) {
      const a = pair((k) => [call, ev(f(k)), outp({ error: L[k] }), fr({ error: L[k] })]);
      const d = dones(a.out); expect(d.length).toBe(1); expect(d[0].errorText).toBe(R); expect(JSON.stringify(d[0].content)).toContain(R);
      pair((k) => [call, ev(f(k)), outp({ deep: { functionResponse: { id: "call-1", name: "r", response: { error: L[k] } } } }), fr({ error: L[k] })]);
      pair((k) => [call, ev(f(k)), { invocationId: "inv-1", author: "user", content: { role: "user", parts: [{ function_response: { id: "call-1", name: "r", response: { error: L[k] } } }] } }]);
    }
    // a mapped first event whose only code is in error_code: the code that decides is errorCode, so this is an uncoded failure
    pair((k) => [call, ev({ error_code: "A2A_CLIENT_ERROR", errorMessage: L[k] }), fr({ error: L[k] })]);
  });
  it("(adk) shape (k)", () => {
    const base = (k: K, extra: Obj): Obj => ({ invocationId: "inv-1", author: "remote", branch: "b", nodeInfo: { path: "p" }, errorCode: "A2A_CLIENT_ERROR", errorMessage: L[k], customMetadata: { "a2a:error": L[k] }, ...extra });
    const count = (ns: Obj[]) => errors(run(ns).out).length;
    for (const [k2] of [["same"], ["diff"]] as const) {
      const second = (k: K): K => (k2 === "same" ? k : k === "one" ? "two" : "one");
      // first repeat position: the second carries partial:false after a first that does not
      const p1 = (k: K) => [base(k, {}), base(second(k), { partial: false })];
      expect(count(p1("one")), `p1 ${k2}`).toBe(1); expect(run(p1("one")).text).not.toMatch(/LEAF/);
      // second: the second carries turnComplete and an a2a:request entry, both the same task id and usage
      const meta = (k: K, more: Obj): Obj => ({ customMetadata: { "a2a:error": L[k], "a2a:task_id": "t1", ...more }, usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 } });
      const p2 = (k: K) => [base(k, meta(k, {})), base(second(k), { ...meta(second(k), { "a2a:request": { x: 1 } }), turnComplete: true })];
      expect(count(p2("one")), `p2 ${k2}`).toBe(1); expect(run(p2("one")).text).not.toMatch(/LEAF/);
    }
    expect(count([base("one", { errorCode: "" }), base("two", { errorCode: "", partial: false })]), "p1 blank code").toBe(1);
    // Interactions closes that differ only in a withheld text are one close; differing otherwise, two
    const closing = (extra: Obj): Obj => ({ invocationId: "inv-1", author: "a", interactionId: "int-1", partial: false, turnComplete: true, ...extra });
    const ends = (...ns: Obj[]) => { const n = createAdkNormalizer({ invokeId: "adk" }); return [...ns.flatMap((e) => n.push(toJsonValue(e))), ...n.flush()].filter((e) => /^turn\./.test(e.type) && e.type !== "turn.start").length; };
    expect(ends(closing({ errorMessage: L.one }), closing({ errorMessage: L.two }))).toBe(1);
    expect(ends(closing({ errorMessage: L.one }), closing({ errorMessage: L.one }))).toBe(1);
    expect(ends(closing({ errorMessage: L.one }), closing({ errorMessage: L.one, modelVersion: "m2" }))).toBe(2);
  });
  const firsts = (text: string): Obj[] => [{ errorMessage: text }, { errorCode: "A2A_CLIENT_ERROR", errorMessage: text }];
  it("(adk) shape (l)", () => {
    for (const first of firsts(PENDING)) {
      // The failure event before it changes nothing for the call: the literal stays ADK's own, and the response is held (§8.0 item 25 (a)).
      const natives = [call, ev({ author: "r", ...first }), fr({ error: PENDING })];
      expect(dones(run(natives, false).out)).toEqual([]);
      const plain = (events: AgEvent[]) => dones(events).map(({ outcome, isError, errorText, errorCode, content }) => ({ outcome, isError, errorText, errorCode, content }));
      const held = plain(run(natives).out);
      expect(held).toHaveLength(1);
      expect(held).toEqual(plain(run([call, fr({ error: PENDING })]).out));
      expect(JSON.stringify(held[0]!.content)).toContain(JSON.stringify({ error: PENDING }));
    }
  });
  it("(adk) shape (m)", () => {
    for (const lit of REJECT) for (const first of firsts(lit)) {
      const d = dones(run([call, ev({ author: "r", ...first }), fr({ error: lit })]).out);
      expect(d.length, lit).toBe(1); expect(d[0].outcome).toBe("denied");
      for (const key of ["errorText", "isError", "errorCode"]) expect(key in d[0], `${lit} ${key}`).toBe(false);
      expect(d[0].content.find((b: any) => b.type === "data")?.data ?? d[0].content.find((b: any) => b.type === "data")?.value, lit).toEqual({ error: lit });
    }
  });
  it("(adk) shape (n)", () => {
    for (const coded of [false, true]) {
      const a = pair((k) => { const s = `${POLICY} ${L[k]}`; return [call, ev({ author: "r", ...(coded ? { errorCode: "A2A_CLIENT_ERROR" } : {}), errorMessage: s }), fr({ error: s }), outp({ error: s })]; });
      const d = dones(a.out); expect(d.length).toBe(1); expect(d[0].outcome).toBe("denied");
      for (const key of ["errorText", "isError", "errorCode"]) expect(key in d[0], key).toBe(false);
      expect(JSON.stringify(d[0].content)).toContain(`"error":"${POLICY}"`);
    }
  });
  it("(adk) shapes (o)(p)", () => {
    for (const code of ["0", "RESOURCE_EXHAUSTED"]) expect(errors(run([ev({ errorCode: code, errorMessage: "kept text" })]).out)).toEqual([[code, "kept text"]]);
    expect(run([ev({ content: { role: "model", parts: [{ text: "hello whole" }] }, turnComplete: true })]).text).toContain("hello whole");
  });
  it("(adk) shape (q)", () => {
    const T = "same text";
    const carried = (first: Obj | undefined, copy: JsonValue, member = "error") => {
      const a = run([call, ...(first ? [ev({ author: "r", ...first })] : []), outp({ [member]: copy }), fr({ [member]: copy })]);
      const d = dones(a.out); expect(d.length).toBe(1);
      expect(JSON.stringify(d[0].content)).toContain(JSON.stringify({ [member]: copy }).slice(1, -1));
    };
    for (const [, f] of I) {
      const base = (f("one") as any); const first: Obj = { ...base, errorMessage: T, ...(base.customMetadata ? { customMetadata: { "a2a:error": T } } : {}) };
      carried({ ...first, customMetadata: { ...((first as any).customMetadata ?? {}), "a2a:task_id": "t1" } }, T);
      carried({ ...first, content: { role: "model", parts: [{ text: "x" }] } }, T);
      carried({ ...first, errorMessage: "" }, "");
      carried(first, "another text"); carried(first, `${T} and more`); carried(first, T, "detail");
    }
    carried(undefined, T);
    const s = `${POLICY} tail text`; const d = dones(run([call, fr({ error: s }), outp({ error: s })]).out);
    expect(JSON.stringify(d[0].content)).toContain(s);
  });
});
