import { describe, it, expect } from "vitest";
import { reduce, Reducer } from "./reduce.js";
import { AgEvent, AgTurnRecord } from "./agjson.js";
import { ingestAgEvents } from "./ingest.js";
import { withoutOwnProtoMember } from "./copy-json.js";
import { toPersistable } from "./persist.js";
import type { JsonValue } from "./agjson.js";
import { AgReduceResult } from "./agjson.js";

// Shared event helpers for R2 tests
const TURN_START = { type: "turn.start" as const, seq: 0, threadId: "th1", turnId: "t1" };
const MSG_START = {
  type: "message.start" as const,
  seq: 1,
  id: "m1",
  role: "assistant" as const,
  turnId: "t1",
  threadId: "th1",
};

describe("reduce — scaffold", () => {
  it("reduce([]) returns the empty container (4 arrays, no state key)", () => {
    const out = reduce([]);
    expect(out.result).toEqual({ messages: [], artifacts: [], memory: [], turns: [] });
    expect(out.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(out.result)).not.toThrow();
  });
  it("Reducer fed nothing matches reduce([]) and needsResync is false", () => {
    const acc = new Reducer();
    expect(acc.result()).toEqual(reduce([]).result);
    expect(acc.needsResync).toBe(false);
  });
  it("batch reduce() surfaces the park signal instead of a silently truncated result", () => {
    const out = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "text.start", seq: 5, id: "x1", turnId: "t1" }, // forward gap ⇒ park
    ]);
    expect(out.needsResync).toBe(true);
    expect(out.result.turns).toHaveLength(1); // the pre-park fold is still returned
  });
  // ALIASING REGRESSION (must-fix #7): a held snapshot must not see later pushes.
  // (full assertion lands once R2 implements text; here, assert result() arrays are
  //  fresh objects — result() twice yields deep-equal-but-not-identical arrays.)
  it("result() returns fresh (non-aliased) arrays each call", () => {
    const acc = new Reducer();
    expect(acc.result().messages).not.toBe(acc.result().messages);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R1 — lifecycle + (turnId, candidateIndex) partitioning
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R1 lifecycle", () => {
  // (a) turn.start → turns[0] with trigger
  it("(a) turn.start creates a turn record with trigger", () => {
    const r = reduce([
      {
        type: "turn.start",
        seq: 0,
        threadId: "th1",
        turnId: "t1",
        trigger: { kind: "user" },
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]).toMatchObject({
      turnId: "t1",
      threadId: "th1",
      trigger: { kind: "user" },
    });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b) message.start + message.end → one sealed AgMessage
  it("(b) message.start + message.end → one AgMessage in result", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "message.start",
        seq: 1,
        id: "m1",
        role: "assistant",
        turnId: "t1",
        threadId: "th1",
      },
      { type: "message.end", seq: 2, id: "m1" },
    ]).result;
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]).toMatchObject({ id: "m1", role: "assistant", content: [] });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b2) message.end.usage lands on AgMessage.usage verbatim (no de-cumulation)
  it("(b2) message.end.usage lands verbatim on AgMessage.usage", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "message.start",
        seq: 1,
        id: "m1",
        role: "assistant",
        turnId: "t1",
        threadId: "th1",
      },
      {
        type: "message.end",
        seq: 2,
        id: "m1",
        usage: { inputTokens: 10, outputTokens: 42 },
      },
    ]).result;
    expect(r.messages[0]?.usage).toMatchObject({ inputTokens: 10, outputTokens: 42 });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c) two message.start same turnId, candidateIndex 0 vs 1 → two messages
  //     with distinct partition pointers; openMessage routes each correctly.
  // block-creating-event routing via openMessage() is fully exercised in R2
  it("(c) two candidateIndex → two messages, each pointer is distinct", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({
      type: "message.start",
      seq: 1,
      id: "mA",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
      candidateIndex: 0,
    });
    acc.push({
      type: "message.start",
      seq: 2,
      id: "mB",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
      candidateIndex: 1,
    });

    const r = acc.result();
    expect(r.messages).toHaveLength(2);

    // Partition helper routes by candidateIndex.
    const openA = acc.openMessage("t1", 0);
    const openB = acc.openMessage("t1", 1);
    expect(openA?.id).toBe("mA");
    expect(openB?.id).toBe("mB");
    expect(openA?.id).not.toBe(openB?.id);

    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d) subagent.start → second turn with parentTurnId
  it("(d) subagent.start creates a nested turn with parentTurnId", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "subagent.start",
        seq: 1,
        turnId: "t2",
        parentTurnId: "t1",
        agentName: "helper",
      },
    ]).result;
    expect(r.turns).toHaveLength(2);
    const nested = r.turns.find((t) => t.turnId === "t2");
    expect(nested).toBeDefined();
    expect(nested?.parentTurnId).toBe("t1");
    expect(nested?.threadId).toBe("th1"); // inherited from parent
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d2) subagent.start falls back to a real turn's root threadId when the
  // parent lookup misses: claude's synthetic `turn_${toolCallId}`
  // parentTurnId label is never opened as a real turn, and a naive fallback
  // corrupted the subagent's own threadId (found by a reference host).
  it("(d2) subagent.start falls back to any real turn's threadId when the parent was never opened", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "subagent.start",
        seq: 1,
        turnId: "t2",
        parentTurnId: "never-opened-label",
      },
    ]).result;
    const nested = r.turns.find((t) => t.turnId === "t2");
    expect(nested).toBeDefined();
    expect(nested?.parentTurnId).toBe("never-opened-label"); // wire value unchanged
    expect(nested?.threadId).toBe("th1"); // NOT "never-opened-label"
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (e) duplicate turn.start → ONE turn (idempotent merge)
  it("(e) duplicate turn.start is idempotent — exactly one turn record", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1", trigger: { kind: "user" } },
      { type: "turn.start", seq: 5, threadId: "th1", turnId: "t1" },
    ]).result;
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]?.turnId).toBe("t1");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (f) openMessage(undefined) in a single-turn stream resolves to the sole open turn
  it("(f) openMessage(undefined) resolves to the sole open turn in a single-turn stream", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });

    // A block-creating event with no explicit turnId would call openMessage(undefined).
    const resolved = acc.openMessage(undefined, 0);
    expect(resolved?.id).toBe("m1");

    expect(() => AgReduceResult.parse(acc.result())).not.toThrow();
  });

  // (g) step.start / step.done produce NO output-tree change
  it("(g) step.start + step.done produce no AgReduceResult change", () => {
    const baseline = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    ]).result;

    const withSteps = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "step.start", seq: 1, id: "s1", turnId: "t1" },
      { type: "step.done", seq: 2, id: "s1", usage: { outputTokens: 99 } },
    ]).result;

    expect(withSteps).toEqual(baseline);
    expect(() => AgReduceResult.parse(withSteps)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2 — text + reasoning blocks (APPEND deltas, REPLACE opaque, seeded required
//      fields, byte-order)
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R2 text + reasoning blocks", () => {
  // (a) text.start + 2×text.delta + text.end → one text block with concatenated text
  it("(a) text.start + deltas + text.end → content[0] is a text block with full text", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      { type: "text.start", seq: 2, id: "b1", turnId: "t1" },
      { type: "text.delta", seq: 3, id: "b1", delta: "Hello" },
      { type: "text.delta", seq: 4, id: "b1", delta: ", world" },
      { type: "text.end", seq: 5, id: "b1" },
    ]).result;
    expect(r.messages).toHaveLength(1);
    const msg = r.messages[0];
    expect(msg?.content).toHaveLength(1);
    const block = msg?.content[0];
    expect(block?.type).toBe("text");
    if (block?.type === "text") {
      expect(block.text).toBe("Hello, world");
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a2) result() AFTER text.start BEFORE any delta → seeded text:"" must parse
  it("(a2) result() after text.start before any delta parses (seeded text: \"\")", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);
    acc.push({ type: "text.start", seq: 2, id: "b1", turnId: "t1" });
    // Take a snapshot BEFORE any delta arrives
    const snap = acc.result();
    expect(snap.messages[0]?.content[0]).toMatchObject({ type: "text", text: "" });
    expect(() => AgReduceResult.parse(snap)).not.toThrow();
  });

  // (b) reasoning.start + delta + opaque + end → reasoning block with text + opaque round-trip
  it("(b) reasoning.start + delta + opaque + end → reasoning block; opaque.value round-trips", () => {
    const opaqueValue = "SIGNATURE_BYTE_IDENTICAL_ROUND_TRIP_abc123";
    const r = reduce([
      TURN_START,
      MSG_START,
      { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1" },
      { type: "reasoning.delta", seq: 3, id: "r1", delta: "I think " },
      { type: "reasoning.delta", seq: 4, id: "r1", delta: "therefore I am" },
      {
        type: "reasoning.opaque",
        seq: 5,
        id: "r1",
        kind: "signature",
        value: opaqueValue,
      },
      { type: "reasoning.end", seq: 6, id: "r1" },
    ]).result;
    expect(r.messages[0]?.content).toHaveLength(1);
    const block = r.messages[0]?.content[0];
    expect(block?.type).toBe("reasoning");
    if (block?.type === "reasoning") {
      expect(block.text).toBe("I think therefore I am");
      expect(block.opaque).toBeDefined();
      expect(block.opaque?.kind).toBe("signature");
      // byte-identical round-trip
      expect(block.opaque?.value).toBe(opaqueValue);
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c) byte-order: text.start(seq2) then reasoning.start(seq3) then text.delta(seq4)
  //     → content[0]=text, content[1]=reasoning; delta mutates content[0] in place
  it("(c) byte-order: text at seq2, reasoning at seq3, delta at seq4 → content[0]=text, content[1]=reasoning, delta mutates content[0]", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);
    // seq2: text block opens → appended at index 0
    acc.push({ type: "text.start", seq: 2, id: "bt", turnId: "t1" });
    // seq3: reasoning block opens → appended at index 1
    acc.push({ type: "reasoning.start", seq: 3, id: "br", turnId: "t1" });
    // seq4: text delta → mutates content[0] (bt) IN PLACE, not changing index
    acc.push({ type: "text.delta", seq: 4, id: "bt", delta: "text content" });

    const r = acc.result();
    const content = r.messages[0]?.content;
    expect(content).toHaveLength(2);
    expect(content?.[0]?.type).toBe("text");
    expect(content?.[1]?.type).toBe("reasoning");
    // The delta applied to content[0] in-place
    const textBlock = content?.[0];
    if (textBlock?.type === "text") {
      expect(textBlock.text).toBe("text content");
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d) ALIASING: held snapshot must NOT see a later delta push
  it("(d) aliasing: held snapshot does not see delta pushed after result()", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);
    acc.push({ type: "text.start", seq: 2, id: "b1", turnId: "t1" });
    acc.push({ type: "text.delta", seq: 3, id: "b1", delta: "first" });
    // Take snapshot after first delta
    const snap = acc.result();
    // Push second delta AFTER snapshot
    acc.push({ type: "text.delta", seq: 4, id: "b1", delta: " second" });

    // The snapshot must show ONLY "first" — not see " second"
    const snapBlock = snap.messages[0]?.content[0];
    expect(snapBlock?.type).toBe("text");
    if (snapBlock?.type === "text") {
      expect(snapBlock.text).toBe("first");
    }
    // The live result sees both
    const liveBlock = acc.result().messages[0]?.content[0];
    if (liveBlock?.type === "text") {
      expect(liveBlock.text).toBe("first second");
    }
    expect(() => AgReduceResult.parse(snap)).not.toThrow();
    expect(() => AgReduceResult.parse(acc.result())).not.toThrow();
  });

  // (e) STREAMED-text citations carrier: text.end.citations attaches to the
  // sealed block — no duplicate supplement fold.
  it("a cited streamed text block folds ONCE, with citations attached at text.end", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({ type: "text.start", seq: 2, id: "x1", turnId: "t1" });
    r.push({ type: "text.delta", seq: 3, id: "x1", delta: "cited claim" });
    r.push({
      type: "text.end",
      seq: 4,
      id: "x1",
      citations: [{ kind: "url", url: "https://x.test", citedText: "cited claim" }],
    });
    const blocks = r.result().messages[0]?.content ?? [];
    expect(blocks.filter((b) => b.type === "text")).toHaveLength(1);
    const t = blocks[0];
    expect(t?.type === "text" && t.citations?.[0]).toMatchObject({ url: "https://x.test" });
    expect(() => AgReduceResult.parse(r.result())).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R3 — tool-call + tool-result blocks
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R3 tool-call + tool-result blocks", () => {
  // (a) tool.start + tool.args.delta + tool.args.assembled → the tool-call block's
  //     final input reflects the assembled value (this fixture's delta-concatenation
  //     and assembled input agree byte-for-byte, so — unlike its name previously
  //     implied — it does NOT independently prove assembled-over-delta precedence
  //     on a conflict; see (a2) below for the seeded-placeholder-before-assembled case)
  it("(a) tool.start + args.delta + args.assembled → tool-call block reflects the assembled input", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      {
        type: "tool.start",
        seq: 2,
        toolCallId: "tc1",
        name: "search",
        turnId: "t1",
        threadId: "th1",
      },
      {
        type: "tool.args.delta",
        seq: 3,
        toolCallId: "tc1",
        delta: '{"q":',
        turnId: "t1",
        threadId: "th1",
      },
      {
        type: "tool.args.delta",
        seq: 4,
        toolCallId: "tc1",
        delta: '"x"}',
        turnId: "t1",
        threadId: "th1",
      },
      {
        type: "tool.args.assembled",
        seq: 5,
        toolCallId: "tc1",
        input: { q: "x" },
        turnId: "t1",
        threadId: "th1",
      },
    ]).result;
    expect(r.messages[0]?.content).toHaveLength(1);
    const block = r.messages[0]?.content[0];
    expect(block?.type).toBe("tool-call");
    if (block?.type === "tool-call") {
      expect(block.toolCallId).toBe("tc1");
      expect(block.name).toBe("search");
      // final input is the assembled value (delta scratch is discarded, not authoritative)
      expect(block.input).toEqual({ q: "x" });
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a2) result() AFTER tool.start BEFORE args.assembled parses (seeded input:{})
  it("(a2) result() after tool.start before assembled → seeded input:{} parses", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);
    acc.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "tc1",
      name: "search",
      turnId: "t1",
      threadId: "th1",
    });
    // Take snapshot BEFORE assembled arrives
    const snap = acc.result();
    const block = snap.messages[0]?.content[0];
    expect(block?.type).toBe("tool-call");
    if (block?.type === "tool-call") {
      // seeded with empty object — must be valid
      expect(block.input).toEqual({});
    }
    expect(() => AgReduceResult.parse(snap)).not.toThrow();
  });

  // (b) tool.done → tool-result block with outcome and content
  it("(b) tool.done → tool-result block with outcome and content", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      {
        type: "tool.start",
        seq: 2,
        toolCallId: "tc1",
        name: "calc",
        turnId: "t1",
        threadId: "th1",
      },
      {
        type: "tool.done",
        seq: 3,
        toolCallId: "tc1",
        content: [{ type: "text", text: "42" }],
        outcome: "ok",
        turnId: "t1",
        threadId: "th1",
      },
    ]).result;
    // Both tool-call and tool-result land in the message
    expect(r.messages[0]?.content).toHaveLength(2);
    const toolResult = r.messages[0]?.content[1];
    expect(toolResult?.type).toBe("tool-result");
    if (toolResult?.type === "tool-result") {
      expect(toolResult.toolCallId).toBe("tc1");
      expect(toolResult.outcome).toBe("ok");
      expect(toolResult.content).toHaveLength(1);
      expect(toolResult.content[0]).toMatchObject({ type: "text", text: "42" });
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c) tool.done with ADVANCED channels (structuredContent, errorCode) round-trips
  it("(c) tool.done structuredContent + errorCode round-trip", () => {
    const structured = { rows: [1, 2, 3] };
    const r = reduce([
      TURN_START,
      MSG_START,
      {
        type: "tool.start",
        seq: 2,
        toolCallId: "tc2",
        name: "query",
        turnId: "t1",
        threadId: "th1",
      },
      {
        type: "tool.done",
        seq: 3,
        toolCallId: "tc2",
        content: [],
        outcome: "ok",
        structuredContent: structured,
        errorCode: "NONE",
        turnId: "t1",
        threadId: "th1",
      },
    ]).result;
    const toolResult = r.messages[0]?.content[1];
    expect(toolResult?.type).toBe("tool-result");
    if (toolResult?.type === "tool-result") {
      expect(toolResult.structuredContent).toEqual(structured);
      expect(toolResult.errorCode).toBe("NONE");
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d) two tool.done for one toolCallId: first more:true → preliminary;
  //     second (no more) → final content replaces preliminary content;
  //     result is ONE tool-result block with final content
  it("(d) two tool.done (more:true then final) → one merged tool-result with final content", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);
    acc.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "tc3",
      name: "longop",
      turnId: "t1",
      threadId: "th1",
    });
    // First tool.done: more:true — preliminary result
    acc.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "tc3",
      content: [{ type: "text", text: "working..." }],
      outcome: "ok",
      more: true,
      turnId: "t1",
      threadId: "th1",
    });
    // Intermediate check: one tool-call + one tool-result
    const interim = acc.result();
    expect(interim.messages[0]?.content).toHaveLength(2);
    expect(() => AgReduceResult.parse(interim)).not.toThrow();

    // Second tool.done: final (no more) — replaces preliminary content
    acc.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "tc3",
      content: [{ type: "text", text: "done!" }],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
    });

    const r = acc.result();
    // Still exactly one tool-call + one tool-result (no duplicate block)
    expect(r.messages[0]?.content).toHaveLength(2);
    const toolResult = r.messages[0]?.content[1];
    expect(toolResult?.type).toBe("tool-result");
    if (toolResult?.type === "tool-result") {
      expect(toolResult.toolCallId).toBe("tc3");
      // Final content replaces preliminary
      expect(toolResult.content).toHaveLength(1);
      expect(toolResult.content[0]).toMatchObject({ type: "text", text: "done!" });
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R4 — content.block / data / message.metadata + providerMetadata merge +
//      annotations unchanged
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R4 content.block + message.metadata", () => {
  // (a) content.block appends; second content.block with SAME id REPLACEs in place
  it("(a) content.block appends; same-id second content.block REPLACEs in place", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);

    // First content.block: data block with id "d1"
    acc.push({
      type: "content.block",
      seq: 2,
      turnId: "t1",
      block: { type: "data", name: "chart", id: "d1", data: { v: 1 } },
    });
    // Second content.block: another block (no id), appended after
    acc.push({
      type: "content.block",
      seq: 3,
      turnId: "t1",
      block: { type: "data", name: "other", id: "d2", data: { v: 99 } },
    });

    const snap1 = acc.result();
    expect(snap1.messages[0]?.content).toHaveLength(2);
    // d1 is at index 0
    expect(snap1.messages[0]?.content[0]).toMatchObject({ type: "data", name: "chart", data: { v: 1 } });

    // REPLACE: same id "d1" with updated data
    acc.push({
      type: "content.block",
      seq: 4,
      turnId: "t1",
      block: { type: "data", name: "chart", id: "d1", data: { v: 42 } },
    });

    const r = acc.result();
    // Still 2 blocks: the REPLACE was in-place (not appended)
    expect(r.messages[0]?.content).toHaveLength(2);
    // Index 0 now has the updated data; index 1 is unchanged
    expect(r.messages[0]?.content[0]).toMatchObject({ type: "data", name: "chart", id: "d1", data: { v: 42 } });
    expect(r.messages[0]?.content[1]).toMatchObject({ type: "data", name: "other", id: "d2" });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b) content.block with transient:true on the block (data) is SKIPPED
  it("(b) content.block{block:{type:'data',...,transient:true}} is SKIPPED", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      {
        type: "content.block",
        seq: 2,
        turnId: "t1",
        block: { type: "data", name: "live-only", id: "d-t", data: { x: 1 }, transient: true },
      },
    ]).result;
    // Transient block must NOT appear in content
    expect(r.messages[0]?.content).toHaveLength(0);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b2) content.block with event-level transient:true is also SKIPPED
  it("(b2) content.block event with transient:true is SKIPPED", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      {
        type: "content.block",
        seq: 2,
        turnId: "t1",
        transient: true,
        block: { type: "data", name: "live-only", id: "d-t2", data: { x: 2 } },
      },
    ]).result;
    expect(r.messages[0]?.content).toHaveLength(0);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c) message.metadata merges into the open message's metadata
  it("(c) message.metadata merges into the open message metadata", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);

    // First metadata event: sets two keys
    acc.push({
      type: "message.metadata",
      seq: 2,
      metadata: { source: "test", score: 0.9 },
    });

    const snap1 = acc.result();
    expect(snap1.messages[0]?.metadata).toMatchObject({ source: "test", score: 0.9 });

    // Second metadata event: adds a key, REPLACEs score
    acc.push({
      type: "message.metadata",
      seq: 3,
      metadata: { score: 1.0, extra: "yes" },
    });

    const r = acc.result();
    expect(r.messages[0]?.metadata).toMatchObject({ source: "test", score: 1.0, extra: "yes" });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c2) message.metadata with explicit messageId targets that specific message
  it("(c2) message.metadata with messageId targets the named message", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      { type: "message.metadata", seq: 2, messageId: "m1", metadata: { tagged: true } },
    ]).result;
    expect(r.messages[0]?.metadata).toMatchObject({ tagged: true });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d) providerMetadata REPLACE-by-key merge across two content.block events on same block;
  //     annotations carried verbatim and never mutated
  it("(d) providerMetadata REPLACE-by-key; annotations unchanged after REPLACE", () => {
    const annotations = { audience: ["user" as const], priority: 1 };
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);

    // First: data block with id, providerMetadata key-A, and annotations
    acc.push({
      type: "content.block",
      seq: 2,
      turnId: "t1",
      block: {
        type: "data",
        name: "chart",
        id: "d5",
        data: { v: 1 },
        annotations,
      },
    });

    const snap1 = acc.result();
    const b1 = snap1.messages[0]?.content[0];
    expect(b1?.type).toBe("data");
    if (b1?.type === "data") {
      // annotations round-trip
      expect(b1.annotations).toEqual(annotations);
    }

    // REPLACE with updated data and different annotations (should use the new block as-is)
    const annotations2 = { audience: ["user" as const, "assistant" as const], priority: 2 };
    acc.push({
      type: "content.block",
      seq: 3,
      turnId: "t1",
      block: {
        type: "data",
        name: "chart",
        id: "d5",
        data: { v: 2 },
        annotations: annotations2,
      },
    });

    const r = acc.result();
    expect(r.messages[0]?.content).toHaveLength(1);
    const b2 = r.messages[0]?.content[0];
    expect(b2?.type).toBe("data");
    if (b2?.type === "data") {
      expect(b2.data).toEqual({ v: 2 });
      // annotations from the REPLACED block, verbatim
      expect(b2.annotations).toEqual(annotations2);
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R5 — turn-records: turn.done / turn.error / turn.abort / source / handoff /
//      prompt.blocked / guardrail.result / display.required / agent.capabilities
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R5 turn-records", () => {
  // (a) turn.done: finishReason + usage (VERBATIM, cumulative flag preserved) +
  //     safety + outcome:paused → asks recorded
  it("(a) turn.done sets finishReason/usage(verbatim)/safety/outcome; paused → asks[]", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "turn.done",
        seq: 1,
        turnId: "t1",
        finishReason: "paused",
        usage: { inputTokens: 100, outputTokens: 50, cumulative: true },
        safety: [{ category: "harm", score: 0.1 }],
        outcome: {
          type: "paused",
          asks: [
            { askId: "ask1", kind: "approval", message: "Approve?" },
          ],
        },
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.finishReason).toBe("paused");
    // usage must be VERBATIM — cumulative flag preserved, NOT de-cumulated
    expect(turn?.usage).toEqual({ inputTokens: 100, outputTokens: 50, cumulative: true });
    expect(turn?.safety).toHaveLength(1);
    expect(turn?.safety?.[0]?.category).toBe("harm");
    expect(turn?.outcome?.type).toBe("paused");
    if (turn?.outcome?.type === "paused") {
      expect(turn.outcome.asks).toHaveLength(1);
      expect(turn.outcome.asks[0]?.askId).toBe("ask1");
    }
    // asks[] also recorded at top level for paused
    expect(turn?.asks).toHaveLength(1);
    expect(turn?.asks?.[0]?.askId).toBe("ask1");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a2) turn.done with finishReason:"pause_turn" (checkpoint) — NO asks synthesized
  it("(a2) turn.done finishReason:pause_turn = checkpoint — asks[] NOT synthesized", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "turn.done",
        seq: 1,
        turnId: "t1",
        finishReason: "pause_turn",
        outcome: { type: "success" },
      },
    ]).result;
    const turn = r.turns[0];
    expect(turn?.finishReason).toBe("pause_turn");
    // No asks synthesized for pause_turn
    expect(turn?.asks).toBeUndefined();
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a3) draft.4: turn.done.finishReasonRaw folds verbatim beside finishReason
  it("(a3) turn.done.finishReasonRaw folds verbatim onto AgTurnRecord; absent ⇒ no key", () => {
    const withRaw = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "turn.done", seq: 1, turnId: "t1", finishReason: "other", finishReasonRaw: "zz_future", outcome: { type: "success" } },
    ]).result;
    expect(withRaw.turns[0]?.finishReason).toBe("other");
    expect(withRaw.turns[0]?.finishReasonRaw).toBe("zz_future");
    expect(() => AgReduceResult.parse(withRaw)).not.toThrow();
    const without = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "turn.done", seq: 1, turnId: "t1", finishReason: "stop", outcome: { type: "success" } },
    ]).result;
    expect("finishReasonRaw" in without.turns[0]!).toBe(false);
  });

  // (b) turn.error → AgTurnRecord.outcome = {type:"error", message, code?}
  it("(b) turn.error folds outcome={type:'error',...} onto AgTurnRecord", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "turn.error",
        seq: 1,
        turnId: "t1",
        message: "Something went wrong",
        code: "ERR_UPSTREAM",
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.outcome).toBeDefined();
    expect(turn?.outcome?.type).toBe("error");
    if (turn?.outcome?.type === "error") {
      expect(turn.outcome.message).toBe("Something went wrong");
      expect(turn.outcome.code).toBe("ERR_UPSTREAM");
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b2) INV-OWNER (draft.4 §5.0): a terminal for a turn the fold never saw
  // opened folds onto NO turn record and does not park. Through draft.3 the
  // reducer minted a defensive stub record for it.
  it("(b2) turn.error before turn.start → no turn record, no resync (INV-OWNER)", () => {
    const out = reduce([
      {
        type: "turn.error",
        seq: 0,
        turnId: "t-orphan",
        message: "Pre-start error",
      },
    ]);
    expect(out.result.turns).toEqual([]);
    expect(out.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(out.result)).not.toThrow();
  });

  // (c) turn.abort → AgTurnRecord.outcome = {type:"aborted"} (taskState is verbatim-A2A
  // only and is NEVER reducer-invented; it was taskState="aborted" before the fix).
  it("(c) turn.abort folds outcome={type:'aborted'}, leaves taskState untouched", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "turn.abort", seq: 1, turnId: "t1" },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.outcome).toEqual({ type: "aborted" });
    expect(turn?.taskState).toBeUndefined();
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c2) turn.abort with reason → outcome carries it; taskState stays verbatim-A2A-only
  // (a dedicated marker, symmetric with turn.error).
  it("turn.abort folds a dedicated aborted outcome and leaves taskState verbatim-A2A", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({ type: "turn.abort", seq: 1, turnId: "t1", reason: "stream-truncated" });
    const turn = r.result().turns[0];
    expect(turn?.outcome).toEqual({ type: "aborted", reason: "stream-truncated" });
    expect(turn?.taskState).toBeUndefined();
  });

  // (d) source×2 → sourceIds[] in order (groundingChunks order preserved)
  it("(d) two source events → sourceIds[] in arrival order", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "source",
        seq: 1,
        turnId: "t1",
        sourceId: "src-A",
        source: { url: "https://example.com/a", title: "A" },
      },
      {
        type: "source",
        seq: 2,
        turnId: "t1",
        sourceId: "src-B",
        source: { url: "https://example.com/b", title: "B" },
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.sourceIds).toEqual(["src-A", "src-B"]);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d2) source → the FULL record lands on sources[] (payload/chunkIndex/providerMetadata
  // survive the fold, not just the bare sourceId) so citations can resolve post-fold.
  // sourceIds[] stays as the derived binding index.
  it("source events land full records; citations can resolve post-fold", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "source",
      seq: 1,
      sourceId: "s1",
      source: { url: "https://x.test", title: "X" },
      chunkIndex: 0,
      turnId: "t1",
    });
    const turn = r.result().turns[0];
    expect(turn?.sources?.[0]).toMatchObject({
      sourceId: "s1",
      source: { url: "https://x.test" },
      chunkIndex: 0,
    });
    expect(turn?.sourceIds).toEqual(["s1"]); // derived, kept
  });

  // (e) handoff → handoffs[] with kind/fromAgentId/toAgentId/toAgentName
  it("(e) handoff event pushed onto turn handoffs[]", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "handoff",
        seq: 1,
        turnId: "t1",
        kind: "transfer",
        fromAgentId: "agentA",
        toAgentId: "agentB",
        toAgentName: "Agent B",
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.handoffs).toHaveLength(1);
    expect(turn?.handoffs?.[0]).toMatchObject({
      kind: "transfer",
      fromAgentId: "agentA",
      toAgentId: "agentB",
      toAgentName: "Agent B",
    });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (f) prompt.blocked → turn safety[] recorded
  it("(f) prompt.blocked records safety[] on the turn", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "prompt.blocked",
        seq: 1,
        turnId: "t1",
        reason: "safety",
        safety: [{ category: "violence", score: 0.95, blocked: true }],
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.safety).toHaveLength(1);
    expect(turn?.safety?.[0]).toMatchObject({
      category: "violence",
      score: 0.95,
      blocked: true,
    });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (f2) prompt.blocked → the dedicated promptBlocked record lands the REQUIRED reason
  // (and blockedness itself), even with no safety[] at all — a bare-reason block used
  // to fold to ZERO trace.
  it("prompt.blocked folds its reason and blockedness even with empty safety", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({ type: "prompt.blocked", seq: 1, turnId: "t1", reason: "safety" });
    expect(r.result().turns[0]?.promptBlocked).toMatchObject({ reason: "safety" });
  });

  // (g) guardrail.result → guardrails[] entry appended
  it("(g) guardrail.result appends to AgTurnRecord.guardrails[]", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "guardrail.result",
        seq: 1,
        turnId: "t1",
        target: "output",
        passed: false,
        action: "block",
        reason: "hate speech detected",
        guardrailName: "content-policy",
        safety: [{ category: "hate", score: 0.99, blocked: true }],
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.guardrails).toHaveLength(1);
    expect(turn?.guardrails?.[0]).toMatchObject({
      target: "output",
      passed: false,
      action: "block",
      reason: "hate speech detected",
      guardrailName: "content-policy",
    });
    expect(turn?.guardrails?.[0]?.safety).toHaveLength(1);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (h) display.required → displayRequired[] entry (MUST NOT drop — ToS)
  it("(h) display.required appends to AgTurnRecord.displayRequired[]", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "display.required",
        seq: 1,
        turnId: "t1",
        provider: "google",
        html: "<p>Grounded by Google</p>",
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.displayRequired).toHaveLength(1);
    expect(turn?.displayRequired?.[0]).toMatchObject({
      provider: "google",
      html: "<p>Grounded by Google</p>",
    });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (i) agent.capabilities → folded onto AgTurnRecord.capabilities (spec §5 first-turn negotiation)
  it("(i) agent.capabilities folds onto AgTurnRecord.capabilities (no longer a no-op)", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "agent.capabilities",
        seq: 1,
        turnId: "t1",
        capabilities: {
          streaming: { partialMessages: true },
          profile: "ADVANCED",
        },
      },
    ]).result;
    expect(r.turns).toHaveLength(1);
    const turn = r.turns[0];
    expect(turn?.capabilities).toBeDefined();
    expect(turn?.capabilities?.profile).toBe("ADVANCED");
    expect(turn?.capabilities?.streaming?.partialMessages).toBe(true);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R7 — artifact + memory side-channels
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R7 artifact + memory side-channels", () => {
  // (a) artifact.start + delta(append:false) + delta(append:true) + artifact.end
  //     → one artifact with assembled parts
  it("(a) artifact.start + delta(false) + delta(true) + end → one artifact, assembled parts", () => {
    const r = reduce([
      {
        type: "artifact.start",
        seq: 0,
        artifactId: "art1",
        turnId: "t1",
        threadId: "th1",
        name: "report",
      },
      {
        type: "artifact.delta",
        seq: 1,
        artifactId: "art1",
        part: { type: "text", text: "Hello" },
        append: false,
      },
      {
        type: "artifact.delta",
        seq: 2,
        artifactId: "art1",
        part: { type: "text", text: ", world" },
        append: true,
      },
      {
        type: "artifact.end",
        seq: 3,
        artifactId: "art1",
        lastChunk: true,
      },
    ]).result;
    expect(r.artifacts).toHaveLength(1);
    const art = r.artifacts[0];
    expect(art?.artifactId).toBe("art1");
    expect(art?.name).toBe("report");
    expect(art?.turnId).toBe("t1");
    expect(art?.threadId).toBe("th1");
    // append:false starts a new part; append:true on matching text type concatenates
    expect(art?.parts).toHaveLength(1);
    const part = art?.parts[0];
    expect(part?.type).toBe("text");
    if (part?.type === "text") {
      expect(part.text).toBe("Hello, world");
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a2) artifact.delta append:false with non-text part type starts a new part each time
  it("(a2) two artifact.delta append:false → two separate parts", () => {
    const r = reduce([
      {
        type: "artifact.start",
        seq: 0,
        artifactId: "art2",
        turnId: "t1",
        threadId: "th1",
      },
      {
        type: "artifact.delta",
        seq: 1,
        artifactId: "art2",
        part: { type: "text", text: "part A" },
        append: false,
      },
      {
        type: "artifact.delta",
        seq: 2,
        artifactId: "art2",
        part: { type: "text", text: "part B" },
        append: false,
      },
      {
        type: "artifact.end",
        seq: 3,
        artifactId: "art2",
        lastChunk: true,
      },
    ]).result;
    expect(r.artifacts).toHaveLength(1);
    const art = r.artifacts[0];
    expect(art?.parts).toHaveLength(2);
    const p0 = art?.parts[0];
    const p1 = art?.parts[1];
    if (p0?.type === "text") expect(p0.text).toBe("part A");
    if (p1?.type === "text") expect(p1.text).toBe("part B");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b) memory.write value SET: scope+key and absent-key cases
  it("(b) memory.write{scope:user,key:name,value:'Ada'} → one record in memory[]", () => {
    const r = reduce([
      {
        type: "memory.write",
        seq: 0,
        scope: "user",
        key: "name",
        value: "Ada",
      },
    ]).result;
    expect(r.memory).toHaveLength(1);
    const rec = r.memory[0];
    expect(rec?.scope).toBe("user");
    expect(rec?.key).toBe("name");
    expect(rec?.value).toBe("Ada");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  it("(b2) absent-key memory.write{scope:agent,value:{}} → (agent,'') record", () => {
    const r = reduce([
      {
        type: "memory.write",
        seq: 0,
        scope: "agent",
        value: {},
      },
    ]).result;
    expect(r.memory).toHaveLength(1);
    const rec = r.memory[0];
    expect(rec?.scope).toBe("agent");
    // absent key maps to key=undefined in the record (or omitted)
    expect(rec?.value).toEqual({});
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c) memory.write patch after a value-set → mutates via R6 applyPatch
  it("(c) memory.write patch after value-set {x:0} mutates to {x:1} via R6", () => {
    const acc = new Reducer();
    // First: SET {x: 0}
    acc.push({
      type: "memory.write",
      seq: 0,
      scope: "user",
      key: "name",
      value: { x: 0 },
    });
    // Second: PATCH replace /x → 1
    acc.push({
      type: "memory.write",
      seq: 1,
      scope: "user",
      key: "name",
      patch: [{ op: "replace", path: "/x", value: 1 }],
    });
    const r = acc.result();
    expect(r.memory).toHaveLength(1);
    const rec = r.memory[0];
    expect(rec?.value).toEqual({ x: 1 });
    expect(acc.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d) memory.write patch against a NEVER-seeded (scope,key) → needsResync === true (NOT a {}-seed)
  it("(d) memory.write patch against never-seeded (scope,key) sets needsResync, does NOT seed from {}", () => {
    const acc = new Reducer();
    acc.push({
      type: "memory.write",
      seq: 0,
      scope: "user",
      key: "missing",
      patch: [{ op: "replace", path: "/x", value: 1 }],
    });
    // needsResync must be set
    expect(acc.needsResync).toBe(true);
    // The record must NOT have been seeded with {} — memory[] should be empty
    const r = acc.result();
    expect(r.memory).toHaveLength(0);
  });

  // (e) memory.write patch where applyPatch returns ok:false → needsResync set
  it("(e) memory.write patch that fails applyPatch → needsResync set, record unchanged", () => {
    const acc = new Reducer();
    // Seed a record with a string value
    acc.push({
      type: "memory.write",
      seq: 0,
      scope: "agent",
      key: "cfg",
      value: "not-an-object",
    });
    // Try to patch a path that doesn't exist on a string
    acc.push({
      type: "memory.write",
      seq: 1,
      scope: "agent",
      key: "cfg",
      patch: [{ op: "replace", path: "/missing", value: 99 }],
    });
    expect(acc.needsResync).toBe(true);
    // Original value preserved
    const r = acc.result();
    const rec = r.memory[0];
    expect(rec?.value).toBe("not-an-object");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R8 — shared-state: state.snapshot REPLACE + state.delta (RFC-6902 / key-replace object, draft.4)
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R8 shared-state snapshot + delta", () => {
  // (a) state.snapshot → #state is REPLACED wholesale
  it("(a) state.snapshot{snapshot:{a:1}} → result.state is {a:1}", () => {
    const r = reduce([
      { type: "state.snapshot", seq: 0, snapshot: { a: 1 } },
    ]).result;
    expect(r.state).toEqual({ a: 1 });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a2) state.snapshot clears #resync when it was set
  it("(a2) state.snapshot clears needsResync", () => {
    const acc = new Reducer();
    // Trigger resync via a patch against a never-seeded state
    acc.push({
      type: "state.delta",
      seq: 0,
      patch: [{ op: "add", path: "/x", value: 1 }],
    });
    expect(acc.needsResync).toBe(true);
    // Now deliver a snapshot — should clear resync
    acc.push({ type: "state.snapshot", seq: 1, snapshot: { recovered: true } });
    expect(acc.needsResync).toBe(false);
    const r = acc.result();
    expect(r.state).toEqual({ recovered: true });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b) state.delta RFC-6902 (array patch) after a snapshot → mutates via applyPatch
  it("(b) state.delta RFC-6902 [{op:'add',path:'/b',value:2}] after snapshot {a:1} → state {a:1,b:2}", () => {
    const acc = new Reducer();
    acc.push({ type: "state.snapshot", seq: 0, snapshot: { a: 1 } });
    acc.push({
      type: "state.delta",
      seq: 1,
      patch: [{ op: "add", path: "/b", value: 2 }],
    });
    const r = acc.result();
    expect(r.state).toEqual({ a: 1, b: 2 });
    expect(acc.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b2) state.delta RFC-6902 against undefined #state → needsResync set
  it("(b2) state.delta RFC-6902 with no prior snapshot → needsResync set, state absent", () => {
    const acc = new Reducer();
    acc.push({
      type: "state.delta",
      seq: 0,
      patch: [{ op: "add", path: "/x", value: 1 }],
    });
    expect(acc.needsResync).toBe(true);
    const r = acc.result();
    // #state was never set, so state key must be absent
    expect("state" in r).toBe(false);
  });

  // (b3) state.delta RFC-6902 where applyPatch returns ok:false → needsResync set, state unchanged
  it("(b3) state.delta RFC-6902 that fails applyPatch → needsResync set, state unchanged", () => {
    const acc = new Reducer();
    acc.push({ type: "state.snapshot", seq: 0, snapshot: { x: 0 } });
    // replace /nonexistent fails on a non-existent path
    acc.push({
      type: "state.delta",
      seq: 1,
      patch: [{ op: "replace", path: "/nonexistent", value: 99 }],
    });
    expect(acc.needsResync).toBe(true);
    const r = acc.result();
    // State must be the last-known-good value
    expect(r.state).toEqual({ x: 0 });
  });

  // (c) state.delta {nodeX:{k:"v"}} → key-replace (draft.4 §5): the key is set WHOLE
  it("(c) state.delta {nodeX:{k:'v'}} replaces state.nodeX whole (draft.4 key-replace; draft.3 merged one level)", () => {
    const acc = new Reducer();
    // Seed initial state
    acc.push({ type: "state.snapshot", seq: 0, snapshot: { nodeX: { existing: "yes" } } });
    // Rewrite nodeX: the stale member does NOT survive
    acc.push({
      type: "state.delta",
      seq: 1,
      patch: { nodeX: { k: "v" } },
    });
    const r = acc.result();
    expect(r.state).toEqual({ nodeX: { k: "v" } });
    expect(acc.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  describe("draft.4 key-replace object fold (§10.29 vectors)", () => {
    const fold = (evs: AgEvent[]) => reduce(evs);
    it("key replace: {cfg:{a:1,b:2}} then {cfg:{a:5}} folds to {cfg:{a:5}} (state-fold-gemini38; ADK holds the same)", () => {
      const out = fold([
        { type: "state.delta", seq: 0, patch: { cfg: { a: 1, b: 2 } } },
        { type: "state.delta", seq: 1, patch: { cfg: { a: 5 } } },
      ]);
      expect(out.result.state).toEqual({ cfg: { a: 5 } });
      expect(out.needsResync).toBe(false);
    });
    it("keys the patch does not name are untouched", () => {
      const out = fold([
        { type: "state.delta", seq: 0, patch: { a: 1, b: { x: 1 } } },
        { type: "state.delta", seq: 1, patch: { a: 9 } },
      ]);
      expect(out.result.state).toEqual({ a: 9, b: { x: 1 } });
    });
    it("null is stored as a value (the key is present)", () => {
      const out = fold([{ type: "state.delta", seq: 0, patch: { k: null } }]);
      const state = out.result.state as Record<string, unknown>;
      expect(Object.hasOwn(state, "k")).toBe(true);
      expect(state["k"]).toBeNull();
      expect(out.needsResync).toBe(false);
    });
    it("a scalar patch is a no-op, never a resync", () => {
      const out = fold([
        { type: "state.snapshot", seq: 0, snapshot: { x: 1 } },
        { type: "state.delta", seq: 1, patch: 7 },
      ]);
      expect(out.result.state).toEqual({ x: 1 });
      expect(out.needsResync).toBe(false);
    });
    it("a JSON Patch against an absent working copy still resyncs, and state stays absent (unchanged)", () => {
      const out = fold([{ type: "state.delta", seq: 0, patch: [{ op: "add", path: "/k", value: 1 }] }]);
      expect(out.needsResync).toBe(true);
      expect("state" in out.result).toBe(false);
    });
    it("two writes to one key keep only the second, never an object assembled from both", () => {
      const out = fold([
        { type: "state.delta", seq: 0, patch: { obj: { kind: "a" } } },
        { type: "state.delta", seq: 1, patch: { obj: { value: "v" } } },
      ]);
      expect(out.result.state).toEqual({ obj: { value: "v" } });
      expect(Object.hasOwn((out.result.state as { obj: object }).obj, "kind")).toBe(false);
    });
    it("copy-isolated and batch == incremental; an own __proto__ key is omitted, never a prototype", () => {
      const evs: AgEvent[] = [
        { type: "state.delta", seq: 0, patch: JSON.parse('{"k":{"a":1},"__proto__":{"polluted":true}}') },
        { type: "state.delta", seq: 1, patch: [{ op: "replace", path: "/k/a", value: 2 }] },
      ];
      const before = JSON.stringify(evs);
      const out = fold(evs);
      const acc = new Reducer();
      for (const e of evs) acc.push(e);
      expect(acc.result()).toEqual(out.result);
      expect(JSON.stringify(evs)).toBe(before); // the fold mutated no event
      const state = out.result.state as Record<string, unknown>;
      expect(Object.getPrototypeOf(state)).toBe(Object.prototype);
      expect((state as { k: unknown }).k).toEqual({ a: 2 });
      expect(Object.hasOwn(state, "__proto__")).toBe(false);
      (state as { k: { a: number } }).k.a = 99; // a consumer mutating the result
      expect((evs[0] as unknown as { patch: { k: { a: number } } }).patch.k.a).toBe(1);
      expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    });
    it("an own __proto__ key of a patch is omitted from the fold, never the state's prototype", () => {
      const out = fold([{ type: "state.delta", seq: 0, patch: JSON.parse('{"__proto__":{"polluted":true},"k":1}') }]);
      const state = out.result.state as Record<string, unknown>;
      expect(Object.getPrototypeOf(state)).toBe(Object.prototype);
      expect(Object.hasOwn(state, "__proto__")).toBe(false);
      expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
      expect(state["k"]).toBe(1);
      expect(out.needsResync).toBe(false);
    });
    it("the fold holds a copy: mutating a pushed patch afterwards changes no state", () => {
      const ev = { type: "state.delta", seq: 0, patch: { cfg: { a: 1, list: [1] } } } as AgEvent;
      const acc = new Reducer();
      acc.push(ev);
      const patch = (ev as unknown as { patch: { cfg: { a: number; list: number[] } } }).patch;
      patch.cfg.a = 99; // a host reusing its event object
      patch.cfg.list.push(2);
      expect(acc.result().state).toEqual({ cfg: { a: 1, list: [1] } });
    });
  });

  // (c2) state.delta key-replace object with no prior state → creates state from scratch
  it("(c2) state.delta key-replace object with no prior state → creates {nodeX:{k:'v'}}", () => {
    const r = reduce([
      { type: "state.delta", seq: 0, patch: { nodeX: { k: "v" } } },
    ]).result;
    expect(r.state).toEqual({ nodeX: { k: "v" } });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d) scalar state.delta.patch (e.g. patch: 5) → no-op (state unchanged, no resync)
  it("(d) scalar state.delta.patch (patch: 5) → no-op, state unchanged, needsResync false", () => {
    const acc = new Reducer();
    acc.push({ type: "state.snapshot", seq: 0, snapshot: { keep: true } });
    acc.push({ type: "state.delta", seq: 1, patch: 5 });
    expect(acc.needsResync).toBe(false);
    const r = acc.result();
    expect(r.state).toEqual({ keep: true });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d2) null state.delta.patch → also a no-op (documented; null falls into scalar branch)
  it("(d2) null state.delta.patch → no-op, state unchanged, needsResync false", () => {
    const acc = new Reducer();
    acc.push({ type: "state.snapshot", seq: 0, snapshot: { keep: true } });
    acc.push({ type: "state.delta", seq: 1, patch: null });
    expect(acc.needsResync).toBe(false);
    const r = acc.result();
    expect(r.state).toEqual({ keep: true });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (e) state OMITTED from result when no state event seen (R0 exact-equality contract)
  it("(e) state key OMITTED from result when no state event was pushed", () => {
    const r = reduce([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      {
        type: "message.start",
        seq: 1,
        id: "m1",
        role: "assistant",
        turnId: "t1",
        threadId: "th1",
      },
    ]).result;
    // R0 contract: state key must be absent (not undefined, not null — absent)
    expect("state" in r).toBe(false);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// INV-OWNER — a terminal folds only onto a turn the fold saw opened (draft.4)
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — INV-OWNER: a terminal for a never-opened turn folds onto no record", () => {
  /** Folds incrementally and asserts the batch fold agrees, on every vector. */
  const fold = (evs: AgEvent[]) => {
    const acc = new Reducer();
    for (const ev of evs) acc.push(ev);
    const batch = reduce(evs);
    expect(acc.result()).toEqual(batch.result);
    expect(acc.needsResync).toBe(batch.needsResync);
    return acc;
  };
  const turnIds = (acc: Reducer) => acc.result().turns.map((t) => t.turnId);

  it("a lone turn.done, turn.error or turn.abort mints no record and does not park", () => {
    const lone: AgEvent[] = [
      { type: "turn.done", seq: 0, turnId: "tX", outcome: { type: "success" } },
      { type: "turn.error", seq: 0, turnId: "tX", message: "boom" },
      { type: "turn.abort", seq: 0, turnId: "tX", reason: "stream-truncated" },
    ];
    for (const ev of lone) {
      const acc = fold([ev]);
      expect(turnIds(acc), ev.type).toEqual([]);
      expect(acc.needsResync, ev.type).toBe(false);
    }
  });

  it("the ignored terminal closes nothing: the same turnId, opened later, streams and closes normally", () => {
    const acc = fold([
      { type: "turn.done", seq: 0, turnId: "tX", outcome: { type: "success" } },
      { type: "turn.start", seq: 1, turnId: "tX", threadId: "th1" },
      { type: "message.start", seq: 2, id: "m1", role: "assistant", turnId: "tX", threadId: "th1" },
      { type: "text.start", seq: 3, id: "x1", turnId: "tX" },
      { type: "text.delta", seq: 4, id: "x1", delta: "hi", turnId: "tX" },
      { type: "turn.done", seq: 5, turnId: "tX", outcome: { type: "success" } },
    ]);
    expect(acc.needsResync).toBe(false);
    expect(acc.result().turns).toMatchObject([{ turnId: "tX", threadId: "th1", outcome: { type: "success" } }]);
    expect(acc.result().messages[0]?.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("opened by turn.start or by subagent.start: the terminal folds onto its record", () => {
    const acc = fold([
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
      { type: "subagent.start", seq: 1, turnId: "t2", parentTurnId: "t1" },
      { type: "turn.error", seq: 2, turnId: "t2", message: "nested failed" },
      { type: "subagent.done", seq: 3, turnId: "t2" },
      { type: "turn.done", seq: 4, turnId: "t1", outcome: { type: "success" } },
    ] as AgEvent[]);
    expect(acc.needsResync).toBe(false);
    const byId = new Map(acc.result().turns.map((t) => [t.turnId, t]));
    expect(byId.get("t2")?.outcome).toMatchObject({ type: "error", message: "nested failed" });
    expect(byId.get("t1")?.outcome).toEqual({ type: "success" });
  });

  it("seen by a messages.snapshot, in turns[] or only as a message's turnId: the terminal folds, on the thread the snapshot names", () => {
    const viaTurns = fold([
      { type: "messages.snapshot", seq: 0, messages: [], turns: [{ turnId: "tS", threadId: "th1" }] },
      { type: "turn.done", seq: 1, turnId: "tS", outcome: { type: "success" } },
    ]);
    expect(viaTurns.result().turns).toEqual([{ turnId: "tS", threadId: "th1", outcome: { type: "success" } }]);
    // §10 item 43 (b): the record takes the message's thread, never the turnId.
    const viaMessage = fold([
      { type: "messages.snapshot", seq: 0, messages: [{ id: "m1", role: "assistant", content: [], turnId: "tM", threadId: "thX" }], turns: [] },
      { type: "turn.abort", seq: 1, turnId: "tM", reason: "stream-truncated" },
    ]);
    const rec = viaMessage.result().turns.find((t) => t.turnId === "tM");
    expect(rec?.threadId).toBe("thX");
    expect(viaMessage.result().turns).toEqual([{ turnId: "tM", threadId: "thX", outcome: { type: "aborted", reason: "stream-truncated" } }]);
    expect(viaMessage.needsResync).toBe(false);
  });

  it("a snapshot is authoritative: a turn seen before it and absent from it folds its terminal onto no record", () => {
    const acc = fold([
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
      { type: "messages.snapshot", seq: 1, messages: [], turns: [] },
      { type: "turn.done", seq: 2, turnId: "t1", outcome: { type: "success" } },
    ]);
    expect(acc.result().turns).toEqual([]);
    expect(acc.needsResync).toBe(false);
  });

  it("a snapshot with no turns keeps the records it keeps, and their terminals fold onto them", () => {
    const acc = fold([
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
      { type: "messages.snapshot", seq: 1, messages: [] },
      { type: "turn.done", seq: 2, turnId: "t1", outcome: { type: "success" } },
    ]);
    expect(acc.result().turns).toEqual([{ turnId: "t1", threadId: "th1", outcome: { type: "success" } }]);
  });

  it("a message-seeded turn with no threadId folds onto no record — no other turn's thread is borrowed", () => {
    const msg = { id: "m1", role: "assistant" as const, content: [], turnId: "tM" };
    const withReal = fold([
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
      { type: "messages.snapshot", seq: 1, messages: [msg] },
      { type: "turn.error", seq: 2, turnId: "tM", message: "boom" },
    ]);
    expect(turnIds(withReal)).toEqual(["t1"]);
    const none = fold([
      { type: "messages.snapshot", seq: 0, messages: [msg], turns: [] },
      { type: "turn.error", seq: 1, turnId: "tM", message: "boom" },
    ]);
    expect(none.result().turns).toEqual([]);
    expect(none.needsResync).toBe(false);
  });

  it("a subagent's parent label is never adopted as a threadId: a threadless message-seeded turn gets no record", () => {
    const acc = fold([
      { type: "subagent.start", seq: 0, turnId: "t2", parentTurnId: "turn_x" },
      { type: "messages.snapshot", seq: 1, messages: [{ id: "m1", role: "assistant", content: [], turnId: "tM" }] },
      { type: "turn.done", seq: 2, turnId: "tM", outcome: { type: "success" } },
    ] as AgEvent[]);
    expect(acc.result().turns.find((t) => t.turnId === "tM")).toBeUndefined();
    expect(acc.needsResync).toBe(false);
  });

  it("draft.5: a record event for an unopened turn is held, not a stub: a turns-omitted snapshot then its terminal leave no record", () => {
    const acc = fold([
      { type: "source", seq: 0, turnId: "tq", sourceId: "s1", source: { url: "https://example.com" } },
      { type: "messages.snapshot", seq: 1, messages: [] },
      { type: "turn.done", seq: 2, turnId: "tq", outcome: { type: "success" } },
    ] as AgEvent[]);
    // draft.4 minted a stub record {turnId:"tq", threadId:"tq"} here; draft.5
    // holds the landing until tq's thread is known, and result() omits it.
    expect(acc.result().turns.find((t) => t.turnId === "tq")).toBeUndefined();
    expect(acc.needsResync).toBe(false);
  });

  it("draft.5: after a turns:[] snapshot, a message.start makes the dropped turn seen, so its terminal folds onto a record on the message's thread", () => {
    const acc = fold([
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
      { type: "messages.snapshot", seq: 1, messages: [], turns: [] },
      { type: "message.start", seq: 2, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "turn.done", seq: 3, turnId: "t1", outcome: { type: "success" } },
    ]);
    // draft.4 folded this terminal onto no record (the message.start did not
    // count as seen); draft.5's INV-OWNER seen-opened sentence adds it.
    expect(acc.result().turns).toEqual([{ turnId: "t1", threadId: "th1", outcome: { type: "success" } }]);
  });

  it("after a turns:[] snapshot, a paused terminal for the dropped turn folds onto no record", () => {
    const acc = fold([
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
      { type: "messages.snapshot", seq: 1, messages: [], turns: [] },
      {
        type: "turn.done",
        seq: 2,
        turnId: "t1",
        finishReason: "paused",
        outcome: { type: "paused", asks: [{ askId: "a1", kind: "approval" }] },
      },
    ] as AgEvent[]);
    expect(acc.result().turns).toEqual([]);
    expect(acc.needsResync).toBe(false);
  });

  it("path 1: a reducer that saw the turn open before a turns:[] snapshot ends where a joiner that saw only the snapshot ends", () => {
    const snap: AgEvent = { type: "messages.snapshot", seq: 1, messages: [], turns: [] };
    const done: AgEvent = { type: "turn.done", seq: 2, turnId: "t1", outcome: { type: "success" } };
    const continuing = fold([{ type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" }, snap, done]);
    const joiner = fold([snap, done]);
    expect(continuing.result()).toEqual(joiner.result());
    expect(continuing.needsResync).toBe(joiner.needsResync);
  });

  it("no INV-OWNER path writes a turn record whose threadId is its turnId", () => {
    const streams: AgEvent[][] = [
      [{ type: "turn.done", seq: 0, turnId: "tX", outcome: { type: "success" } }],
      [
        { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
        { type: "messages.snapshot", seq: 1, messages: [], turns: [] },
        { type: "turn.abort", seq: 2, turnId: "t1" },
      ],
      [
        { type: "messages.snapshot", seq: 0, messages: [{ id: "m1", role: "assistant", content: [], turnId: "tM", threadId: "thM" }], turns: [] },
        { type: "turn.done", seq: 1, turnId: "tM", outcome: { type: "success" } },
      ],
      [
        { type: "messages.snapshot", seq: 0, messages: [{ id: "m1", role: "assistant", content: [], turnId: "tM" }], turns: [] },
        { type: "turn.error", seq: 1, turnId: "tM", message: "boom" },
      ],
      [
        { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
        { type: "subagent.start", seq: 1, turnId: "t2", parentTurnId: "t1" },
        { type: "messages.snapshot", seq: 2, messages: [{ id: "m2", role: "assistant", content: [], turnId: "t2" }] },
        { type: "turn.done", seq: 3, turnId: "t2", outcome: { type: "success" } },
      ],
      // draft.5: each of the six record events naming an unopened turn,
      // alone and before its terminal, writes no placeholder-thread record.
      ...([
        { type: "source", turnId: "tR", sourceId: "s1", source: { url: "https://example.com" } },
        { type: "handoff", turnId: "tR", kind: "transfer", toAgentName: "A" },
        { type: "prompt.blocked", turnId: "tR", reason: "safety" },
        { type: "guardrail.result", turnId: "tR", target: "input", passed: false },
        { type: "display.required", turnId: "tR", provider: "google", html: "<div>s</div>" },
        { type: "agent.capabilities", turnId: "tR", capabilities: { pushNotifications: false } },
      ].flatMap((e) => [
        [{ ...e, seq: 0 }],
        [{ ...e, seq: 0 }, { type: "turn.done", seq: 1, turnId: "tR", outcome: { type: "success" } }],
      ]) as AgEvent[][]),
    ] as AgEvent[][];
    for (const [i, evs] of streams.entries()) {
      for (const t of fold(evs).result().turns) expect(t.threadId, `stream ${i} turn ${t.turnId}`).not.toBe(t.turnId);
    }
  });

  it("a terminal with no turnId keeps the INV-OWNER backfill: it folds onto the only turn", () => {
    const acc = fold([
      { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
      { type: "turn.error", seq: 1, message: "boom" },
    ]);
    expect(acc.result().turns).toMatchObject([{ turnId: "t1", outcome: { type: "error", message: "boom" } }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Store-time isolation — push() folds its own copy of the event
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — store-time isolation (a host mutating a pushed event never moves the fold)", () => {
  /** Push each event, mutate it in place right after, and return the result. */
  const foldThenMutate = (evs: AgEvent[], mutate: (ev: AgEvent) => void) => {
    const acc = new Reducer();
    for (const ev of evs) {
      acc.push(ev);
      mutate(ev);
    }
    return acc;
  };
  const obj = (ev: AgEvent) => ev as unknown as Record<string, any>;

  it("state.snapshot: the snapshot value", () => {
    const acc = foldThenMutate([{ type: "state.snapshot", seq: 0, snapshot: { cfg: { a: 1 } } }], (ev) => {
      obj(ev).snapshot.cfg.a = 99;
    });
    expect(acc.result().state).toEqual({ cfg: { a: 1 } });
  });

  it("state.delta JSON Patch add: the op's value", () => {
    const acc = foldThenMutate(
      [
        { type: "state.snapshot", seq: 0, snapshot: {} },
        { type: "state.delta", seq: 1, patch: [{ op: "add", path: "/cfg", value: { a: 1 } }] },
      ],
      (ev) => {
        if (ev.type === "state.delta") obj(ev).patch[0].value.a = 99;
      },
    );
    expect(acc.result().state).toEqual({ cfg: { a: 1 } });
    expect(acc.needsResync).toBe(false);
  });

  it("state.delta JSON Patch replace: the op's value", () => {
    const acc = foldThenMutate(
      [
        { type: "state.snapshot", seq: 0, snapshot: { cfg: { a: 0 } } },
        { type: "state.delta", seq: 1, patch: [{ op: "replace", path: "/cfg", value: { a: 1, list: [1] } }] },
      ],
      (ev) => {
        if (ev.type !== "state.delta") return;
        obj(ev).patch[0].value.a = 99;
        obj(ev).patch[0].value.list.push(2);
      },
    );
    expect(acc.result().state).toEqual({ cfg: { a: 1, list: [1] } });
    expect(acc.needsResync).toBe(false);
  });

  it("memory.write: a set value and a patch value", () => {
    const acc = foldThenMutate(
      [
        { type: "memory.write", seq: 0, scope: "user", key: "p", value: { v: { w: 1 } } },
        { type: "memory.write", seq: 1, scope: "user", key: "p", patch: [{ op: "add", path: "/n", value: { q: 1 } }] },
      ],
      (ev) => {
        if (obj(ev).value !== undefined) obj(ev).value.v.w = 99;
        if (obj(ev).patch !== undefined) obj(ev).patch[0].value.q = 99;
      },
    );
    expect(acc.result().memory).toEqual([{ scope: "user", key: "p", value: { v: { w: 1 }, n: { q: 1 } } }]);
  });

  it("a block and its providerMetadata (content.block into an open message)", () => {
    const acc = foldThenMutate(
      [
        { type: "turn.start", seq: 0, turnId: "t1", threadId: "th1" },
        { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
        AgEvent.parse({
          type: "content.block",
          seq: 2,
          id: "b1",
          turnId: "t1",
          block: { type: "text", text: "hi", providerMetadata: { vendor: { k: 1 } } },
        }),
      ],
      (ev) => {
        if (ev.type !== "content.block") return;
        obj(ev).block.text = "moved";
        obj(ev).block.providerMetadata.vendor.k = 99;
      },
    );
    expect(acc.result().messages[0]?.content).toEqual([{ type: "text", text: "hi", providerMetadata: { vendor: { k: 1 } } }]);
  });

  it("an event structuredClone cannot copy still folds as pushed, and push() does not throw", () => {
    const withFn = { type: "state.snapshot", seq: 0, snapshot: { a: 1 }, hook: () => 1 } as unknown as AgEvent;
    const acc = new Reducer();
    expect(() => acc.push(withFn)).not.toThrow();
    expect(acc.result().state).toEqual({ a: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R9 — message.remove + messages.snapshot + seq-gap resync + live-only sweep
// ─────────────────────────────────────────────────────────────────────────────

describe("reduce — R9 new-ops + resync + snapshot + live-only", () => {
  // ── (a) message.remove ──────────────────────────────────────────────────────

  // (a1) message.remove{id} removes the message and its content blocks
  it("(a1) message.remove{id} removes the message + its #blockPos entries", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    acc.push({ type: "text.start", seq: 2, id: "b1", turnId: "t1" });
    acc.push({ type: "text.delta", seq: 3, id: "b1", delta: "hello" });
    acc.push({ type: "message.remove", seq: 4, id: "m1", turnId: "t1" });

    const r = acc.result();
    // Message removed
    expect(r.messages).toHaveLength(0);
    // Block is gone (no messages left)
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a2) message.remove has NO CASCADE to tool-result messages that adopted their own id
  it("(a2) message.remove does NOT cascade to tool-result messages with their own id", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // Message m1: contains a tool-call
    acc.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    acc.push({ type: "tool.start", seq: 2, toolCallId: "tc1", name: "search", turnId: "t1", threadId: "th1" });
    // Message m2: tool-result (adopted id via tool.done.messageId)
    acc.push({ type: "message.start", seq: 3, id: "m2", role: "tool", turnId: "t1", threadId: "th1" });
    acc.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "tc1",
      content: [{ type: "text", text: "result" }],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
    });

    // Remove only m1 (the assistant message)
    acc.push({ type: "message.remove", seq: 5, id: "m1", turnId: "t1" });

    const r = acc.result();
    // m2 (tool-result message) must still be present
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("m2");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (a3) #blockPos guard: a same block-id in another partition survives message.remove
  it("(a3) #blockPos guard — block in another partition survives remove of the first message", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // Partition 0: message mA with text block b1
    acc.push({ type: "message.start", seq: 1, id: "mA", role: "assistant", turnId: "t1", threadId: "th1", candidateIndex: 0 });
    acc.push({ type: "text.start", seq: 2, id: "b1", turnId: "t1", candidateIndex: 0 });
    acc.push({ type: "text.delta", seq: 3, id: "b1", delta: "candidate A" });
    // Partition 1: message mB with a block registered under the same key "b2"
    acc.push({ type: "message.start", seq: 4, id: "mB", role: "assistant", turnId: "t1", threadId: "th1", candidateIndex: 1 });
    acc.push({ type: "text.start", seq: 5, id: "b2", turnId: "t1", candidateIndex: 1 });
    acc.push({ type: "text.delta", seq: 6, id: "b2", delta: "candidate B" });

    // Remove mA: b1's #blockPos entry must be deleted (messageId=mA matches)
    // b2's #blockPos entry must NOT be deleted (messageId=mB != mA)
    acc.push({ type: "message.remove", seq: 7, id: "mA", turnId: "t1" });

    const r = acc.result();
    // mA is removed; mB survives
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("mB");
    // mB still has its b2 block
    const block = r.messages[0]?.content[0];
    expect(block?.type).toBe("text");
    if (block?.type === "text") {
      expect(block.text).toBe("candidate B");
    }
    // A text.delta for b2 still routes correctly (b2's blockPos intact)
    acc.push({ type: "text.delta", seq: 8, id: "b2", delta: " extra" });
    const r2 = acc.result();
    const block2 = r2.messages[0]?.content[0];
    if (block2?.type === "text") {
      expect(block2.text).toBe("candidate B extra");
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // ── (b) pointer-revert after message.remove ─────────────────────────────────

  // (b1) after removing the open message, a bare block-creating event sets #resync
  it("(b1) removing the open message + block-creating event (no message.start) → needsResync", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    // Remove the open message
    acc.push({ type: "message.remove", seq: 2, id: "m1", turnId: "t1" });
    // Now push a block-creating event with NO intervening message.start
    acc.push({ type: "text.start", seq: 3, id: "b-orphan", turnId: "t1" });
    // This must have set #resync
    expect(acc.needsResync).toBe(true);
    expect(() => AgReduceResult.parse(acc.result())).not.toThrow();
  });

  // (b2) pointer-revert: with multiple messages, removing the last reverts to the previous one
  it("(b2) pointer-revert to last still-present unsealed message in partition", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    acc.push({ type: "message.start", seq: 2, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" });
    // Remove m2 (the current open message for partition (t1, 0))
    acc.push({ type: "message.remove", seq: 3, id: "m2", turnId: "t1" });

    // Pointer should now revert to m1 (last present, unsealed)
    const openAfterRemove = acc.openMessage("t1", 0);
    expect(openAfterRemove?.id).toBe("m1");

    // A text.start should now attach to m1
    acc.push({ type: "text.start", seq: 4, id: "b1", turnId: "t1" });
    acc.push({ type: "text.delta", seq: 5, id: "b1", delta: "reverted" });

    const r = acc.result();
    // Only m1 remains
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("m1");
    // Block landed on m1
    const block = r.messages[0]?.content[0];
    expect(block?.type).toBe("text");
    if (block?.type === "text") {
      expect(block.text).toBe("reverted");
    }
    // needsResync must NOT be set (we found a valid prior message)
    expect(acc.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (b3) pointer-revert skips sealed messages (message.end seals a message)
  it("(b3) pointer-revert skips #sealed messages — falls back to none if all are sealed → needsResync on next block event", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    // Seal m1
    acc.push({ type: "message.end", seq: 2, id: "m1" });
    acc.push({ type: "message.start", seq: 3, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" });
    // Remove m2 (the open one), only m1 is left but it's sealed
    acc.push({ type: "message.remove", seq: 4, id: "m2", turnId: "t1" });

    // No valid unsealed prior message → pointer is none
    const openAfterRemove = acc.openMessage("t1", 0);
    expect(openAfterRemove).toBeUndefined();

    // Block-creating event → needsResync
    acc.push({ type: "text.start", seq: 5, id: "b-orphan", turnId: "t1" });
    expect(acc.needsResync).toBe(true);
    expect(() => AgReduceResult.parse(acc.result())).not.toThrow();
  });

  // ── (c) message.remove{id:"*", turnId} (REMOVE_ALL) ────────────────────────

  // (c1) REMOVE_ALL removes all messages for the given turn
  it("(c1) message.remove{id:'*',turnId} removes all messages of that turn", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "mA", role: "assistant", turnId: "t1", threadId: "th1" });
    acc.push({ type: "message.start", seq: 2, id: "mB", role: "assistant", turnId: "t1", threadId: "th1" });
    // Turn t2 with its own message (should NOT be removed)
    acc.push({ type: "turn.start", seq: 3, threadId: "th1", turnId: "t2" });
    acc.push({ type: "message.start", seq: 4, id: "mC", role: "assistant", turnId: "t2", threadId: "th1" });

    acc.push({ type: "message.remove", seq: 5, id: "*", turnId: "t1" });

    const r = acc.result();
    // t1's messages removed; t2's message survives
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("mC");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (c2) REMOVE_ALL with zero-matching turn → no-op (deterministic)
  it("(c2) message.remove{id:'*',turnId:nonexistent} = zero-match no-op", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    acc.push({ type: "message.remove", seq: 2, id: "*", turnId: "t-nonexistent" });

    const r = acc.result();
    // All messages intact
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("m1");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // ── (d) messages.snapshot ───────────────────────────────────────────────────

  // (d1) messages-only snapshot PRESERVES prior artifacts + turns
  it("(d1) messages.snapshot without turns/artifacts PRESERVES prior artifacts + turns", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({
      type: "artifact.start", seq: 1, artifactId: "art1", turnId: "t1", threadId: "th1", name: "report",
    });
    acc.push({ type: "artifact.end", seq: 2, artifactId: "art1", lastChunk: true });

    // Push a messages.snapshot with ONLY messages (no turns, no artifacts)
    acc.push({
      type: "messages.snapshot",
      seq: 3,
      messages: [
        { id: "snap-m1", role: "assistant", content: [], turnId: "t1", threadId: "th1" },
      ],
    });

    const r = acc.result();
    // Messages are replaced
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("snap-m1");
    // Turns are PRESERVED (not replaced)
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]?.turnId).toBe("t1");
    // Artifacts are PRESERVED (not replaced)
    expect(r.artifacts).toHaveLength(1);
    expect(r.artifacts[0]?.artifactId).toBe("art1");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d2) full snapshot REPLACEs messages + turns + artifacts; clears transient scratch
  it("(d2) full messages.snapshot REPLACEs all three containers + clears transient", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "old-m", role: "assistant", turnId: "t1", threadId: "th1" });
    acc.push({
      type: "tool.start", seq: 2, toolCallId: "tc-pre", name: "calc", turnId: "t1", threadId: "th1",
    });
    // pre-snapshot tool.args.delta (must NOT bleed through after snapshot)
    acc.push({ type: "tool.args.delta", seq: 3, toolCallId: "tc-pre", delta: '{"bleed', turnId: "t1", threadId: "th1" });

    acc.push({
      type: "messages.snapshot",
      seq: 4,
      messages: [
        { id: "snap-m", role: "assistant", content: [], turnId: "snap-t", threadId: "th1" },
      ],
      turns: [
        { turnId: "snap-t", threadId: "th1" },
      ],
      artifacts: [],
    });

    const r = acc.result();
    // Messages replaced
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("snap-m");
    // Turns replaced
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]?.turnId).toBe("snap-t");
    // Artifacts replaced (empty)
    expect(r.artifacts).toHaveLength(0);
    // No pre-snapshot tool-call scratch should bleed (old-m + tc-pre are gone)
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d3) messages.snapshot with memory REPLACES only scope:thread records (deterministic order)
  it("(d3) messages.snapshot memory replaces only scope:thread records; non-thread survives", () => {
    const acc = new Reducer();
    // Seed a user-scope and agent-scope memory record (non-thread)
    acc.push({ type: "memory.write", seq: 0, scope: "user", key: "name", value: "Ada" });
    acc.push({ type: "memory.write", seq: 1, scope: "agent", key: "cfg", value: { mode: "fast" } });
    // Seed a thread-scope record that should be REPLACED
    acc.push({ type: "memory.write", seq: 2, scope: "thread", key: "ctx", value: "old-ctx" });

    acc.push({
      type: "messages.snapshot",
      seq: 3,
      messages: [],
      memory: [
        { scope: "thread", key: "ctx", value: "new-ctx" },
        { scope: "thread", key: "extra", value: "extra-thread" },
      ],
    });

    const r = acc.result();
    // Non-thread records survive (user + agent)
    const userRec = r.memory.find((m) => m.scope === "user" && m.key === "name");
    const agentRec = r.memory.find((m) => m.scope === "agent" && m.key === "cfg");
    expect(userRec?.value).toBe("Ada");
    expect(agentRec?.value).toEqual({ mode: "fast" });
    // Thread records are replaced by snapshot's thread records
    const threadCtx = r.memory.find((m) => m.scope === "thread" && m.key === "ctx");
    const threadExtra = r.memory.find((m) => m.scope === "thread" && m.key === "extra");
    expect(threadCtx?.value).toBe("new-ctx");
    expect(threadExtra?.value).toBe("extra-thread");
    // Old thread record is gone (replaced)
    expect(r.memory.filter((m) => m.scope === "thread")).toHaveLength(2);
    // Deterministic order: non-thread first, then thread records
    const nonThreadCount = r.memory.filter((m) => m.scope !== "thread").length;
    const threadCount = r.memory.filter((m) => m.scope === "thread").length;
    expect(nonThreadCount).toBe(2);
    expect(threadCount).toBe(2);
    // Non-thread appear before thread in result
    const firstThreadIndex = r.memory.findIndex((m) => m.scope === "thread");
    const lastNonThreadIndex = r.memory.reduce((idx, m, i) => (m.scope !== "thread" ? i : idx), -1);
    expect(lastNonThreadIndex).toBeLessThan(firstThreadIndex);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d3b) snapshot memory[] that includes a non-thread record must NOT clobber a surviving durable record
  it("(d3b) snapshot with mixed-scope memory[] does not clobber surviving user-scope durable record", () => {
    const acc = new Reducer();
    // Seed a durable user-scope record that must survive.
    acc.push({ type: "memory.write", seq: 0, scope: "user", key: "name", value: "Ada" });
    // Deliver a messages.snapshot whose memory[] includes BOTH a thread record AND a user record.
    // The snapshot's user record must NOT clobber the surviving "Ada" value.
    acc.push({
      type: "messages.snapshot",
      seq: 1,
      messages: [],
      memory: [
        { scope: "user", key: "name", value: "Snapshot-Intruder" },
        { scope: "thread", key: "ctx", value: "thread-value" },
      ],
    });
    const r = acc.result();
    // The durable user/name record must still hold "Ada" (snapshot did NOT clobber it).
    const userRec = r.memory.find((m) => m.scope === "user" && m.key === "name");
    expect(userRec?.value).toBe("Ada");
    // The snapshot's thread record IS present.
    const threadRec = r.memory.find((m) => m.scope === "thread" && m.key === "ctx");
    expect(threadRec?.value).toBe("thread-value");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (d4) messages.snapshot clears #resync (un-parks the reducer)
  it("(d4) messages.snapshot clears needsResync (un-parks)", () => {
    const acc = new Reducer();
    // Trigger resync via memory.write patch against never-seeded key
    acc.push({ type: "memory.write", seq: 0, scope: "user", key: "missing", patch: [{ op: "add", path: "/x", value: 1 }] });
    expect(acc.needsResync).toBe(true);

    // Deliver a messages.snapshot — should clear resync
    acc.push({ type: "messages.snapshot", seq: 1, messages: [] });
    expect(acc.needsResync).toBe(false);
    expect(() => AgReduceResult.parse(acc.result())).not.toThrow();
  });

  // (d5) turns-omitting messages.snapshot preserves adoption eligibility for preserved turns
  it("a turns-omitting messages.snapshot preserves adoption eligibility for preserved turns", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "c1",
      name: "calc",
      turnId: "t1",
      threadId: "th1",
    });
    // Push a messages.snapshot that OMITS turns (preserves the turn)
    r.push({
      type: "messages.snapshot",
      seq: 3,
      messages: [],
    });
    // After snapshot: turn t1 should still be eligible for tool.done adoption
    r.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "c1",
      content: [],
      outcome: "ok",
      turnId: "t1",
      messageId: "tm1",
      threadId: "th1",
    });
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.find((m) => m.id === "tm1")).toBeDefined();
  });

  // ── (e) seq-gap → resync; BOTH snapshot kinds clear it ─────────────────────

  // (e1) seq-gap (ev.seq > #lastSeq+1) → needsResync set; subsequent events ignored
  it("(e1) seq-gap sets needsResync; events after gap are ignored until snapshot", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    // Gap: seq 3 (skipped seq 2)
    acc.push({ type: "text.start", seq: 3, id: "b1", turnId: "t1" });
    expect(acc.needsResync).toBe(true);

    // text.delta should be IGNORED (reducer is parked)
    acc.push({ type: "text.delta", seq: 4, id: "b1", delta: "ignored delta" });

    const r = acc.result();
    // m1 exists (created before the gap), but b1 was ignored (created after gap detection)
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.content).toHaveLength(0); // text.start was ignored or not applied
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (e2) seq-gap; messages.snapshot recovery clears #resync
  it("(e2) seq-gap → messages.snapshot recovery clears needsResync", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // Gap: seq 2 (skipped seq 1)
    acc.push({ type: "message.start", seq: 2, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    expect(acc.needsResync).toBe(true);

    // messages.snapshot recovery
    acc.push({
      type: "messages.snapshot",
      seq: 5,
      messages: [{ id: "recovered-m", role: "assistant", content: [], turnId: "t1", threadId: "th1" }],
    });
    expect(acc.needsResync).toBe(false);

    const r = acc.result();
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]?.id).toBe("recovered-m");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (e3) after a gap a state.snapshot replaces the state, and the wait for the messages goes on
  it("(e3) seq-gap → a state.snapshot is folded and does not end the wait; a messages.snapshot does", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // Gap: seq 2 (skipped seq 1)
    acc.push({ type: "turn.error", seq: 2, turnId: "t1", message: "gap-induced" });
    expect(acc.needsResync).toBe(true);

    // state.snapshot recovery
    acc.push({ type: "state.snapshot", seq: 5, snapshot: { recovered: true } });
    expect(acc.resync).toEqual({ messages: true, state: false });
    acc.push({ type: "messages.snapshot", seq: 6, messages: [] });
    expect(acc.needsResync).toBe(false);
    const r = acc.result();
    expect(r.state).toEqual({ recovered: true });
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (e4) while parked, non-snapshot events are ignored; messages.snapshot resumes normal processing
  it("(e4) parked reducer ignores non-snapshot events; resumes after messages.snapshot", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // Gap triggers park
    acc.push({ type: "message.start", seq: 2, id: "m-ignored", role: "assistant", turnId: "t1", threadId: "th1" });
    expect(acc.needsResync).toBe(true);

    // These should be ignored while parked
    acc.push({ type: "turn.start", seq: 3, threadId: "th1", turnId: "t2" });
    acc.push({ type: "message.start", seq: 4, id: "m-also-ignored", role: "assistant", turnId: "t2", threadId: "th1" });

    // Recovery via messages.snapshot
    acc.push({ type: "messages.snapshot", seq: 5, messages: [] });
    expect(acc.needsResync).toBe(false);

    // After recovery, normal events resume
    acc.push({ type: "turn.start", seq: 6, threadId: "th1", turnId: "t3" });
    const r = acc.result();
    // Only t1 and t3 — t2 was ignored while parked
    const turnIds = r.turns.map((t) => t.turnId);
    expect(turnIds).toContain("t1");
    expect(turnIds).toContain("t3");
    expect(turnIds).not.toContain("t2");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // ── (e5)/(e6) seq accounting is universal — ext/live-only events advance
  // #lastSeq too, so they neither mask a genuine forward gap (e6) nor
  // false-park the fold when they sit between two closed events that ARE
  // seq-adjacent-through-the-ext-slot (e5). The core-wide fix: the
  // engine's emitExt consumes a seq slot from the SAME monotonic counter as
  // every other event, but push() used to early-return on isClosedEvent(ev)
  // BEFORE the #lastSeq update — an ext.* event between two closed events made
  // the next closed event look like a forward gap → false park → the rest of
  // the fold silently voided (found in review; fixed at reduce.ts push()).

  // (e5) raw-events repro: closed(seq0) → ext.acme.x(seq1) → closed(seq2) —
  // the ext event legitimately occupies seq1, so seq2 is NOT a gap. Both
  // closed events must fold; needsResync must stay false.
  it("(e5) an ext event occupying a seq slot between two closed events does NOT false-park", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "ext.acme.x", seq: 1, value: "live-only" });
    acc.push({ type: "message.start", seq: 2, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });

    expect(acc.needsResync).toBe(false);

    const r = acc.result();
    // Both closed events folded: the turn AND the message exist.
    expect(r.turns.map((t) => t.turnId)).toContain("t1");
    expect(r.messages.map((m) => m.id)).toContain("m1");
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  // (e6) genuine-forward-gap control: closed(seq0) → ext(seq5) — the ext
  // event's OWN seq reveals a real gap (seq 1-4 never arrived), so gap
  // detection must still work THROUGH ext events: this MUST park.
  it("(e6) a genuine forward gap revealed BY an ext event still parks (gap detection works through ext events)", () => {
    const acc = new Reducer();
    acc.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    acc.push({ type: "ext.acme.y", seq: 5, value: "reveals-the-gap" });

    expect(acc.needsResync).toBe(true);
  });

  // ── (f) live-only sweep ─────────────────────────────────────────────────────

  // (f) live-only events produce NO change to the fold result
  it("(f) live-only events (error/hitl.ask/ext.x.y) produce NO change", () => {
    const baseEvents = [
      { type: "turn.start" as const, seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start" as const, seq: 1, id: "m1", role: "assistant" as const, turnId: "t1", threadId: "th1" },
    ];

    const baseline = reduce(baseEvents).result;

    // Each live-only event must produce an identical result
    const withError = reduce([
      ...baseEvents,
      { type: "error" as const, seq: 2, message: "something failed", code: "ERR_FAIL" },
    ]).result;
    expect(withError).toEqual(baseline);

    const withHitlAsk = reduce([
      ...baseEvents,
      {
        type: "hitl.ask" as const,
        seq: 2,
        askId: "ask1",
        kind: "approval" as const,
        message: "Approve?",
        turnId: "t1",
        threadId: "th1",
      },
    ]).result;
    expect(withHitlAsk).toEqual(baseline);

    // ext.<vendor>.<key> — live-only: each ext event occupies its seq slot and folds nothing, for any vendor.
    const extEvents = [
      { type: "ext.acme.note", seq: 2, value: { note: "live-only" } },
      { type: "ext.google.relay-echo-omitted", seq: 2, parts: 3 },
    ] as unknown as AgEvent[];
    for (const ext of extEvents) {
      const withExt = reduce([...baseEvents, ext]);
      expect(withExt.needsResync, ext.type).toBe(false);
      expect(withExt.result, ext.type).toEqual(baseline);
    }
    const withBothExt = reduce([...baseEvents, extEvents[0]!, { ...extEvents[1]!, seq: 3 } as AgEvent]);
    expect(withBothExt.needsResync).toBe(false);
    expect(withBothExt.result).toEqual(baseline);

    expect(() => AgReduceResult.parse(baseline)).not.toThrow();
    expect(() => AgReduceResult.parse(withError)).not.toThrow();
    expect(() => AgReduceResult.parse(withHitlAsk)).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R10 — CAPSTONE: byte-identity + live-SSE↔history invariant
//
// A RICH event stream that exercises MANY rule-groups in a single interleaved
// stream:
//   • top-level turn (turn.start / message.start / text / reasoning(+opaque) /
//     tool-call+result / message.end / turn.done)
//   • INTERLEAVED subagent nested turn (subagent.start…subagent.done,
//     interleaved by seq with the parent)
//   • MULTI-CANDIDATE message (candidateIndex 0 vs 1)
//   • artifact side-channel (start / delta×2 / end)
//   • memory.write
//   • state.delta (LangGraph node-merge)
//   • source
// ─────────────────────────────────────────────────────────────────────────────

// ── CAPSTONE EVENT FIXTURE ──────────────────────────────────────────────────
// All seqs are ascending with no gaps (gap would trigger resync).
// Typed as AgEvent[] so the array (and its elements) are mutable — required by
// reduce() / Reducer.push().  Individual `as const` suffixes narrow the literal
// discriminant fields so TypeScript can pick the right union arm.
const CAPSTONE_EVENTS: AgEvent[] = [
  // seq 0: top-level turn opens
  { type: "turn.start" as const, seq: 0, threadId: "th1", turnId: "t1", trigger: { kind: "user" as const } },

  // seq 1: message for candidate 0
  {
    type: "message.start" as const,
    seq: 1,
    id: "m1",
    role: "assistant" as const,
    turnId: "t1",
    threadId: "th1",
    candidateIndex: 0,
  },

  // seq 2: text block opens in m1 → content[0]
  { type: "text.start" as const, seq: 2, id: "bt1", turnId: "t1", candidateIndex: 0 },

  // seq 3: subagent INTERLEAVED with parent turn
  { type: "subagent.start" as const, seq: 3, turnId: "t2", parentTurnId: "t1" },

  // seq 4: text delta → text block text = "Hello"
  { type: "text.delta" as const, seq: 4, id: "bt1", delta: "Hello" },

  // seq 5: reasoning block opens in m1 → content[1]
  { type: "reasoning.start" as const, seq: 5, id: "br1", turnId: "t1", candidateIndex: 0 },

  // seq 6: reasoning delta → text = "I think"
  { type: "reasoning.delta" as const, seq: 6, id: "br1", delta: "I think" },

  // seq 7: an advisory error folds nothing
  { type: "error" as const, seq: 7, message: "advisory" },

  // seq 8: reasoning.opaque sets the opaque value
  { type: "reasoning.opaque" as const, seq: 8, id: "br1", kind: "signature" as const, value: "SIG" },

  // seq 9: reasoning end
  { type: "reasoning.end" as const, seq: 9, id: "br1" },

  // seq 10: text block end
  { type: "text.end" as const, seq: 10, id: "bt1" },

  // seq 11: tool-call block opens in m1 → content[2]
  {
    type: "tool.start" as const,
    seq: 11,
    toolCallId: "tc1",
    name: "search",
    turnId: "t1",
    threadId: "th1",
    candidateIndex: 0,
  },

  // seq 12: partial args
  { type: "tool.args.delta" as const, seq: 12, toolCallId: "tc1", delta: '{"q":' },

  // seq 13: more partial args
  { type: "tool.args.delta" as const, seq: 13, toolCallId: "tc1", delta: '"hello"}' },

  // seq 14: assembled args → authoritative input
  {
    type: "tool.args.assembled" as const,
    seq: 14,
    toolCallId: "tc1",
    input: { q: "hello" },
    turnId: "t1",
    threadId: "th1",
  },

  // seq 15: tool result → tool-result block in m1 → content[3]
  {
    type: "tool.done" as const,
    seq: 15,
    toolCallId: "tc1",
    content: [{ type: "text" as const, text: "results" }],
    outcome: "ok" as const,
    turnId: "t1",
    threadId: "th1",
    candidateIndex: 0,
  },

  // seq 16: seal m1
  { type: "message.end" as const, seq: 16, id: "m1" },

  // seq 17: message for candidate 1 (multi-candidate)
  {
    type: "message.start" as const,
    seq: 17,
    id: "m2",
    role: "assistant" as const,
    turnId: "t1",
    threadId: "th1",
    candidateIndex: 1,
  },

  // seq 18: text block in m2 → content[0]
  { type: "text.start" as const, seq: 18, id: "bt2", turnId: "t1", candidateIndex: 1 },

  // seq 19: text delta → text = "Candidate 1"
  { type: "text.delta" as const, seq: 19, id: "bt2", delta: "Candidate 1" },

  // seq 20: text block end
  { type: "text.end" as const, seq: 20, id: "bt2" },

  // seq 21: subagent done (closes the interleaved nested turn)
  { type: "subagent.done" as const, seq: 21, turnId: "t2", parentTurnId: "t1" },

  // seq 22: artifact side-channel
  {
    type: "artifact.start" as const,
    seq: 22,
    artifactId: "art1",
    turnId: "t1",
    threadId: "th1",
    name: "report",
  },

  // seq 23: artifact part (new part, append:false)
  {
    type: "artifact.delta" as const,
    seq: 23,
    artifactId: "art1",
    part: { type: "text" as const, text: "Report: " },
    append: false,
  },

  // seq 24: artifact text continuation (append:true → concatenate onto last text part)
  {
    type: "artifact.delta" as const,
    seq: 24,
    artifactId: "art1",
    part: { type: "text" as const, text: "done" },
    append: true,
  },

  // seq 25: artifact end
  { type: "artifact.end" as const, seq: 25, artifactId: "art1", lastChunk: true as const },

  // seq 26: memory write
  { type: "memory.write" as const, seq: 26, scope: "user" as const, key: "pref", value: "dark" },

  // seq 27: state.delta LangGraph node-keyed merge
  { type: "state.delta" as const, seq: 27, patch: { agent: { status: "running" } } },

  // seq 28: source citation
  {
    type: "source" as const,
    seq: 28,
    turnId: "t1",
    sourceId: "src1",
    source: { url: "https://example.com", title: "Example" },
  },

  // seq 29: turn done
  {
    type: "turn.done" as const,
    seq: 29,
    turnId: "t1",
    finishReason: "stop" as const,
    outcome: { type: "success" as const },
  },
] as const;

// ── HAND-SPELLED EXPECTED RESULT ─────────────────────────────────────────────
// Reasoned through each fold rule — this IS the spec proof.
//
// messages[] (insertion order of message.start):
//   [0] m1 (candidateIndex:0) — sealed, 4-block content
//   [1] m2 (candidateIndex:1) — 1-block content
//
// m1.content[] (ascending seq of creating event):
//   [0] text block (seq 2)    → text="Hello"
//   [1] reasoning block (seq 5) → text="I think", opaque={kind:"signature",value:"SIG"}
//   [2] tool-call block (seq 11) → toolCallId="tc1", input={q:"hello"}
//   [3] tool-result block (seq 15) → toolCallId="tc1", content=[{type:"text",text:"results"}], outcome="ok"
//
// turns[] (insertion order of turn.start / subagent.start):
//   [0] t1 — parent turn
//   [1] t2 — nested turn (threadId inherited from t1 = "th1")
//
// artifacts[] → [art1]
// memory[]    → [{scope:"user",key:"pref",value:"dark"}]
// state       → {agent:{status:"running"}}

const EXPECTED_RESULT = {
  messages: [
    {
      id: "m1",
      role: "assistant" as const,
      turnId: "t1",
      threadId: "th1",
      candidateIndex: 0,
      content: [
        // [0] text block — text appended across deltas (seq 2/4/10)
        { type: "text" as const, text: "Hello" },
        // [1] reasoning block — delta text + opaque sealed from scratch (seq 5/6/7/8/9)
        {
          type: "reasoning" as const,
          text: "I think",
          opaque: { kind: "signature" as const, value: "SIG" },
        },
        // [2] tool-call block — input assembled (seq 11/12/13/14)
        {
          type: "tool-call" as const,
          toolCallId: "tc1",
          name: "search",
          input: { q: "hello" },
        },
        // [3] tool-result block — landed by tool.done (seq 15)
        {
          type: "tool-result" as const,
          toolCallId: "tc1",
          content: [{ type: "text" as const, text: "results" }],
          outcome: "ok" as const,
        },
      ],
    },
    {
      id: "m2",
      role: "assistant" as const,
      turnId: "t1",
      threadId: "th1",
      candidateIndex: 1,
      content: [
        // [0] text block (seq 18/19/20)
        { type: "text" as const, text: "Candidate 1" },
      ],
    },
  ],
  turns: [
    // t1 — parent turn (turn.start at seq 0, turn.done at seq 29)
    {
      turnId: "t1",
      threadId: "th1",
      trigger: { kind: "user" as const },
      finishReason: "stop" as const,
      outcome: { type: "success" as const },
      sourceIds: ["src1"],
      // The full record lands on sources[], not just the bare sourceId.
      sources: [{ sourceId: "src1", source: { url: "https://example.com", title: "Example" } }],
    },
    // t2 — nested turn (subagent.start at seq 3; threadId inherited from t1)
    {
      turnId: "t2",
      parentTurnId: "t1",
      threadId: "th1",
    },
  ],
  artifacts: [
    {
      artifactId: "art1",
      turnId: "t1",
      threadId: "th1",
      name: "report",
      // delta(append:false) starts a new text part; delta(append:true) concatenates onto it
      parts: [{ type: "text" as const, text: "Report: done" }],
    },
  ],
  memory: [
    { scope: "user" as const, key: "pref", value: "dark" },
  ],
  // state.delta key-replace sets {agent:{status:"running"}} from no prior state (draft.4 §5)
  state: { agent: { status: "running" } },
} satisfies import("./agjson.js").AgReduceResult;

// ── CAPSTONE TESTS ────────────────────────────────────────────────────────────

describe("reduce — R10 capstone: byte-identity + live-SSE↔history invariant", () => {
  it("byte-identity: reduce(CAPSTONE_EVENTS) deep-equals the hand-spelled EXPECTED_RESULT (toEqual, order-sensitive)", () => {
    const out = reduce(CAPSTONE_EVENTS);
    expect(out.result).toEqual(EXPECTED_RESULT);
    expect(out.needsResync).toBe(false);
    // Also validate EXPECTED is a valid AgReduceResult (catches mis-spelled types)
    expect(() => AgReduceResult.parse(EXPECTED_RESULT)).not.toThrow();
  });

  it("live-SSE ↔ history: incremental Reducer.push() equals batch reduce()", () => {
    const out = reduce(CAPSTONE_EVENTS);
    const batch = out.result;
    expect(out.needsResync).toBe(false);
    const acc = new Reducer();
    for (const e of CAPSTONE_EVENTS) {
      acc.push(e);
    }
    expect(acc.result()).toEqual(batch);
    expect(acc.needsResync).toBe(false);
  });

  it("interleaved-block-kind order: content[] is in ascending-seq-of-creating-event order (text < reasoning < tool-call)", () => {
    const r = reduce(CAPSTONE_EVENTS).result;
    const m1 = r.messages.find((m) => m.id === "m1");
    expect(m1).toBeDefined();
    const content = m1?.content ?? [];
    // Must have 4 blocks: text(seq2), reasoning(seq5), tool-call(seq11), tool-result(seq15)
    expect(content).toHaveLength(4);
    expect(content[0]?.type).toBe("text");      // seq 2 < seq 5 < seq 11 < seq 15
    expect(content[1]?.type).toBe("reasoning");
    expect(content[2]?.type).toBe("tool-call");
    expect(content[3]?.type).toBe("tool-result");
  });

  // ── alias-in regression tests (capstone review C1/C2) — store-by-ref bugs that
  //    break batch==incremental when an aliased object is later mutated in place ──
  it("alias-in C1: artifact.delta append:true into empty parts is copy-isolated (batch == incremental)", () => {
    const events: AgEvent[] = [
      { type: "turn.start", seq: 0, threadId: "th", turnId: "t" },
      { type: "artifact.start", seq: 1, artifactId: "a1", turnId: "t", threadId: "th" },
      { type: "artifact.delta", seq: 2, artifactId: "a1", part: { type: "text", text: "A" }, append: true },
      { type: "artifact.delta", seq: 3, artifactId: "a1", part: { type: "text", text: "B" }, append: true },
    ];
    const out = reduce(events);
    const batch = out.result;
    expect(out.needsResync).toBe(false);
    const acc = new Reducer();
    for (const e of events) acc.push(e);
    expect(acc.result()).toEqual(batch);
    expect(acc.needsResync).toBe(false);
    expect(batch.artifacts[0]?.parts[0]).toMatchObject({ type: "text", text: "AB" });
    // the original event array must NOT have been mutated by the fold
    const ev2 = events[2];
    expect(ev2?.type).toBe("artifact.delta");
    if (ev2?.type === "artifact.delta") expect(ev2.part).toMatchObject({ text: "A" });
  });

  it("alias-in C2: messages.snapshot record is copy-isolated from a later mutation (batch == incremental)", () => {
    const events: AgEvent[] = [
      {
        type: "messages.snapshot",
        seq: 0,
        messages: [{ id: "m1", role: "assistant", content: [], turnId: "t1", threadId: "th" }],
        turns: [{ turnId: "t1", threadId: "th" }],
      },
      { type: "source", seq: 1, turnId: "t1", sourceId: "s1", source: { url: "https://e.com" } },
    ];
    const out = reduce(events);
    const batch = out.result;
    expect(out.needsResync).toBe(false);
    const acc = new Reducer();
    for (const e of events) acc.push(e);
    expect(acc.result()).toEqual(batch);
    expect(acc.needsResync).toBe(false);
    expect(batch.turns[0]?.sourceIds).toEqual(["s1"]); // not ["s1","s1"]
    // the snapshot event's turn object must NOT have been mutated (no sourceIds leaked in)
    expect(JSON.stringify(events[0])).not.toContain("sourceIds");
  });

  // message.remove must clear the per-block #toolArgs scratch, else a stale value leaks into a LATER message that
  // reuses the id. (byte-identity can't catch this — it corrupts batch AND incremental identically.)
  it("a reasoning id that is used again after message.remove takes nothing of the first block", () => {
    const { result, needsResync } = reduce([
      { type: "turn.start", seq: 0, threadId: "th", turnId: "t" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t", threadId: "th" },
      { type: "reasoning.start", seq: 2, id: "r1" },
      { type: "reasoning.opaque", seq: 3, id: "r1", kind: "signature", value: "STALE" },
      { type: "message.remove", seq: 4, id: "m1" },
      { type: "message.start", seq: 5, id: "m2", role: "assistant", turnId: "t", threadId: "th" },
      { type: "reasoning.start", seq: 6, id: "r1" },
    ] as AgEvent[]);
    expect(needsResync).toBe(false);
    expect(result.messages.map((m) => [m.id, m.content])).toEqual([["m2", [{ type: "reasoning", text: "" }]]]);
  });
});

// ── turn.error.usage fold (A1) ────────────────────────────────────────────────
describe("turn.error.usage fold", () => {
  it("records usage on the turn record for an errored turn", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "t1", turnId: "turn_1" });
    r.push({
      type: "turn.error",
      seq: 1,
      turnId: "turn_1",
      message: "max turns",
      code: "max_turns",
      usage: { inputTokens: 10, outputTokens: 2, cumulative: false },
    });
    const turn = r.result().turns.find((t) => t.turnId === "turn_1");
    expect(turn?.outcome).toEqual({ type: "error", message: "max turns", code: "max_turns" });
    expect(turn?.usage).toEqual({ inputTokens: 10, outputTokens: 2, cumulative: false });
  });
});

// ── tool.done.structuredContent fold onto tool-result block (A1 §9) ──────────
// Characterization test: structuredContent on tool.done survives the fold and
// appears on the reduced tool-result block (reduce.ts lines 411+432 already
// handle this; test pins the behaviour so a future refactor can't silently drop it).

describe("tool.done.structuredContent fold", () => {
  it("folds tool.done.structuredContent onto the tool-result block", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "t1", turnId: "turn_1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "turn_1",
      threadId: "t1",
    });
    r.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "toolu_1",
      name: "render",
      turnId: "turn_1",
      threadId: "t1",
    });
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "toolu_1",
      outcome: "ok",
      content: [{ type: "text", text: "rendered" }],
      structuredContent: { cache: { hit: true } },
      turnId: "turn_1",
      threadId: "t1",
    });
    const block = r
      .result()
      .messages.flatMap((m) => m.content)
      .find((b) => b.type === "tool-result" && b.toolCallId === "toolu_1");
    expect(block).toMatchObject({
      type: "tool-result",
      toolCallId: "toolu_1",
      structuredContent: { cache: { hit: true } },
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// INV-MSG seal + binding-window enforcement
//
// A sealed message (message.end) or a closed turn (turn.done/error/abort) is
// NEVER a valid attach target — a block-creating event that targets one must
// degrade loudly (needsResync) instead of silently attaching past the seal.
// ─────────────────────────────────────────────────────────────────────────────

describe("INV-MSG seal + binding window enforcement", () => {
  const open: AgEvent[] = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
  ];

  it("a block-creating event after message.end parks (resync), never a silent attach", () => {
    const r = new Reducer();
    for (const e of open) r.push(e);
    r.push({ type: "message.end", seq: 2, id: "m1" });
    r.push({ type: "text.start", seq: 3, id: "x1", turnId: "t1" });
    expect(r.needsResync).toBe(true);
    const m1 = r.result().messages.find((m) => m.id === "m1");
    expect(m1?.content).toHaveLength(0); // nothing attached to the sealed message
  });

  it("a block-creating event after turn.done parks (binding window closed)", () => {
    const r = new Reducer();
    for (const e of open) r.push(e);
    r.push({
      type: "turn.done",
      seq: 2,
      turnId: "t1",
      outcome: { type: "success" },
      finishReason: "stop",
    });
    r.push({ type: "text.start", seq: 3, id: "x1", turnId: "t1" });
    expect(r.needsResync).toBe(true);
  });

  it("turn.done.messageMetadata still lands (read happens before the window closes)", () => {
    const r = new Reducer();
    for (const e of open) r.push(e);
    r.push({
      type: "turn.done",
      seq: 2,
      turnId: "t1",
      outcome: { type: "success" },
      finishReason: "stop",
      messageMetadata: { k: 1 },
    });
    expect(r.result().messages[0]?.messageMetadata).toEqual({ k: 1 });
  });

  // An added leg (a review of the #closedTurns work found the gap;
  // same INV-MSG class as the two tests above): the tool.done MERGE branch had NO
  // closed-turn/sealed guard — a post-terminal straggler tool.done for a still-open
  // more:true preliminary silently mutated a closed turn's published content.
  it("a straggler tool.done for a still-open more:true preliminary parks after turn.error — never mutates the closed turn's published content", () => {
    const r = new Reducer();
    for (const e of open) r.push(e);
    r.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "c1",
      name: "poll",
      turnId: "t1",
    });
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      content: [{ type: "text", text: "working..." }],
      outcome: "ok",
      more: true,
      turnId: "t1",
    });
    r.push({
      type: "turn.error",
      seq: 4,
      turnId: "t1",
      message: "boom",
    });
    // Straggler final tool.done arrives AFTER the turn already closed.
    r.push({
      type: "tool.done",
      seq: 5,
      toolCallId: "c1",
      content: [{ type: "text", text: "final (must never land)" }],
      outcome: "ok",
      turnId: "t1",
    });
    expect(r.needsResync).toBe(true);
    const tr = r.result().messages[0]?.content.find((b) => b.type === "tool-result");
    expect(tr?.type === "tool-result" && tr.content).toEqual([{ type: "text", text: "working..." }]);
    expect(tr?.type === "tool-result" && tr.preliminary).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// INV-MSG for DELTA events targeting a SEALED message (SPEC.md:745)
//
// "A block-creating or delta event targeting a sealed message ... is a
// reduce()-error → snapshot-resync, never a silent attach." The delta events
// resolve their block by id (#blockPos), so the openMessage() pointer clear
// never saw them. This is the SEALED half only (ruled
// 2026-09-23); the closed-turn half waits for per-turn turnIds in the claude
// facet. text.end / reasoning.end / reasoning.opaque /
// tool.args.assembled are not named by :745 and are untouched.
// ─────────────────────────────────────────────────────────────────────────────

describe("INV-MSG: a straggler delta into a sealed message parks (SPEC.md:745)", () => {
  // One open message m1 holding a text, a reasoning and a tool-call block.
  const withBlocks = (): Reducer => {
    const r = new Reducer();
    const evs: AgEvent[] = [
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "text.start", seq: 2, id: "x1", turnId: "t1" },
      { type: "text.delta", seq: 3, id: "x1", delta: "on time" },
      { type: "reasoning.start", seq: 4, id: "r1", turnId: "t1" },
      { type: "reasoning.delta", seq: 5, id: "r1", delta: "thought" },
      { type: "tool.start", seq: 6, toolCallId: "c1", name: "echo", turnId: "t1" },
      { type: "tool.args.delta", seq: 7, toolCallId: "c1", delta: "{" },
    ];
    for (const e of evs) r.push(e);
    return r;
  };
  const seal: AgEvent = { type: "message.end", seq: 8, id: "m1" };

  const stragglers: Array<[string, AgEvent]> = [
    ["text.delta", { type: "text.delta", seq: 9, id: "x1", delta: " LATE" }],
    ["reasoning.delta", { type: "reasoning.delta", seq: 9, id: "r1", delta: " LATE" }],
    ["tool.args.delta", { type: "tool.args.delta", seq: 9, toolCallId: "c1", delta: "LATE" }],
  ];

  for (const [name, straggler] of stragglers) {
    it(`a straggler ${name} after message.end parks and mutates nothing`, () => {
      const r = withBlocks();
      r.push(seal);
      expect(r.needsResync).toBe(false);
      r.push(straggler);
      expect(r.needsResync).toBe(true);
      const content = r.result().messages.find((m) => m.id === "m1")!.content;
      expect(content.find((b) => b.type === "text")).toMatchObject({ text: "on time" });
      expect(content.find((b) => b.type === "reasoning")).toMatchObject({ text: "thought" });
    });
  }

  it("control: the same deltas BEFORE the seal fold clean", () => {
    const r = withBlocks();
    // the same events, re-sequenced contiguously ahead of the seal
    stragglers.forEach(([, e], i) => r.push({ ...e, seq: 8 + i } as AgEvent));
    r.push({ ...seal, seq: 8 + stragglers.length } as AgEvent);
    expect(r.needsResync).toBe(false);
    const m1 = r.result().messages.find((m) => m.id === "m1")!;
    expect(m1.content.find((b) => b.type === "text")).toMatchObject({ text: "on time LATE" });
    expect(m1.content.find((b) => b.type === "reasoning")).toMatchObject({ text: "thought LATE" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// INV-MSG for BLOCK-FINALIZING events (draft.4): exactly text.end, reasoning.end, reasoning.opaque and
// tool.args.assembled, targeting a sealed message or any message of a closed
// turn, park like a delta, never a silent merge. The message-level merges
// (message.metadata, turn.done.messageMetadata) stay outside the rule.
// ─────────────────────────────────────────────────────────────────────────────

describe("INV-MSG: a block-finalizing event into a sealed message or a closed turn parks", () => {
  // One open message m1 holding a text, a reasoning and a tool-call block, all unfinalized.
  const HEAD: AgEvent[] = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "text.start", seq: 2, id: "x1", turnId: "t1" },
    { type: "text.delta", seq: 3, id: "x1", delta: "on time" },
    { type: "reasoning.start", seq: 4, id: "r1", turnId: "t1" },
    { type: "reasoning.delta", seq: 5, id: "r1", delta: "thought" },
    { type: "tool.start", seq: 6, toolCallId: "c1", name: "echo", turnId: "t1" },
  ];
  const meta = { openai: { late: true } };
  const finalizers: Array<[string, AgEvent]> = [
    ["text.end", { type: "text.end", seq: 0, id: "x1", providerMetadata: meta }],
    ["reasoning.end", { type: "reasoning.end", seq: 0, id: "r1", providerMetadata: meta }],
    ["reasoning.opaque", { type: "reasoning.opaque", seq: 0, id: "r1", kind: "signature", value: "SIG" }],
    ["tool.args.assembled", { type: "tool.args.assembled", seq: 0, toolCallId: "c1", input: { message: "LATE" } }],
  ];
  const at = (e: AgEvent, seq: number) => ({ ...e, seq }) as AgEvent;
  const fold = (evs: AgEvent[]) => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  };
  /** The three blocks as they were before any finalizer. */
  const expectUnfinalized = (r: Reducer) => {
    const content = r.result().messages.find((m) => m.id === "m1")!.content;
    const text = content.find((b) => b.type === "text") as { text: string; providerMetadata?: unknown };
    const reasoning = content.find((b) => b.type === "reasoning") as { providerMetadata?: unknown; opaque?: unknown };
    const call = content.find((b) => b.type === "tool-call") as { input: unknown };
    expect(text).toMatchObject({ text: "on time" });
    expect(text.providerMetadata).toBeUndefined();
    expect(reasoning.providerMetadata).toBeUndefined();
    expect(reasoning.opaque).toBeUndefined();
    expect(call.input).toEqual({});
  };

  for (const [name, finalizer] of finalizers) {
    it(`${name} after message.end (sealed) parks and mutates nothing`, () => {
      const r = fold([...HEAD, { type: "message.end", seq: 7, id: "m1" }]);
      expect(r.needsResync).toBe(false);
      r.push(at(finalizer, 8));
      expect(r.needsResync).toBe(true);
      expectUnfinalized(r);
    });

    it(`${name} into an UNSEALED message of a closed turn parks and mutates nothing`, () => {
      const r = fold([...HEAD, { type: "turn.done", seq: 7, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" }]);
      expect(r.needsResync).toBe(false);
      r.push(at(finalizer, 8));
      expect(r.needsResync).toBe(true);
      expectUnfinalized(r);
    });
  }

  it("control: the same four finalizers BEFORE the seal fold clean and land", () => {
    const r = fold([...HEAD, ...finalizers.map(([, e], i) => at(e, 7 + i)), { type: "message.end", seq: 11, id: "m1" }]);
    expect(r.needsResync).toBe(false);
    const content = r.result().messages.find((m) => m.id === "m1")!.content;
    expect(content.find((b) => b.type === "text")).toMatchObject({ providerMetadata: meta });
    expect(content.find((b) => b.type === "reasoning")).toMatchObject({ providerMetadata: meta, opaque: { kind: "signature", value: "SIG" } });
    expect(content.find((b) => b.type === "tool-call")).toMatchObject({ input: { message: "LATE" } });
  });

  it("outside the rule: message.metadata and turn.done.messageMetadata still merge onto a sealed message, no park", () => {
    const r = fold([
      ...HEAD,
      { type: "message.end", seq: 7, id: "m1" },
      { type: "message.metadata", seq: 8, messageId: "m1", metadata: { app: { note: "after seal" } } },
      { type: "turn.done", seq: 9, turnId: "t1", outcome: { type: "success" }, finishReason: "stop", messageId: "m1", messageMetadata: { usage: 1 } },
    ]);
    expect(r.needsResync).toBe(false);
    const m1 = r.result().messages.find((m) => m.id === "m1")!;
    expect(m1.metadata).toMatchObject({ app: { note: "after seal" } });
    expect(m1.messageMetadata).toEqual({ usage: 1 });
  });

  it("a finalizer for a block the reducer never saw stays a no-op (no park), as before", () => {
    const r = fold([...HEAD, { type: "message.end", seq: 7, id: "m1" }, { type: "text.end", seq: 8, id: "unknown" }]);
    expect(r.needsResync).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// tool-result typed `preliminary` + turn.done.messageId targeting
// ─────────────────────────────────────────────────────────────────────────────

describe("tool.done snapshot fold over a kept-open result (draft.4 §5; the fold/flush rule)", () => {
  const S = { cache: { hit: true } };
  const U = { card: "weather" };
  const M = { ui: { resourceUri: "ui://cards/weather" } };
  const T = { "host/k": "v" };
  const open = (): Reducer => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    r.push({ type: "tool.start", seq: 2, toolCallId: "c1", name: "poll", turnId: "t1" });
    return r;
  };
  const results = (r: Reducer) => r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");

  const LEG1: AgEvent[] = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "tool.start", seq: 2, toolCallId: "c1", name: "poll", turnId: "t1" },
    {
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      more: true,
      content: [{ type: "text", text: "A" }],
      outcome: "error",
      isError: true,
      errorText: "e",
      structuredContent: S,
      uiData: U,
      _meta: M,
      toolMetadata: T,
      providerMetadata: { p: 1 },
      turnId: "t1",
    },
    {
      type: "tool.done",
      seq: 4,
      toolCallId: "c1",
      content: [{ type: "text", text: "B" }],
      outcome: "ok",
      providerMetadata: { q: 2 },
      turnId: "t1",
    },
  ];

  it("§10 item 25 leg: an ok final over a kept-open error folds to exactly the ok snapshot", () => {
    const r = open();
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      more: true,
      content: [{ type: "text", text: "A" }],
      outcome: "error",
      isError: true,
      errorText: "e",
      structuredContent: S,
      uiData: U,
      _meta: M,
      toolMetadata: T,
      providerMetadata: { p: 1 },
      turnId: "t1",
    });
    r.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "c1",
      content: [{ type: "text", text: "B" }],
      outcome: "ok",
      providerMetadata: { q: 2 },
      turnId: "t1",
    });
    expect(r.needsResync).toBe(false);
    const blocks = results(r);
    expect(blocks).toHaveLength(1);
    const rest = blocks[0] as Record<string, unknown>;
    expect(rest).toEqual({
      type: "tool-result",
      toolCallId: "c1",
      content: [{ type: "text", text: "B" }],
      outcome: "ok",
      _meta: M,
      toolMetadata: T,
      providerMetadata: { p: 1, q: 2 },
    });
    // uiData is payload (draft.4): the final omits it, so it clears.
    for (const k of ["isError", "errorText", "structuredContent", "uiData", "preliminary"]) expect(k in rest, k).toBe(false);
  });

  it("§10 item 25 leg: the incremental fold deep-equals the batch fold", () => {
    const acc = new Reducer();
    for (const ev of LEG1) acc.push(ev);
    expect(acc.result()).toEqual(reduce(LEG1).result);
    expect(reduce(LEG1).needsResync).toBe(false);
  });

  it("§10 item 25 null leg: a final carrying uiData: null stores null, a value, never a retraction", () => {
    const r = open();
    r.push({ type: "tool.done", seq: 3, toolCallId: "c1", more: true, content: [], outcome: "ok", uiData: U, turnId: "t1" });
    r.push({ type: "tool.done", seq: 4, toolCallId: "c1", content: [], outcome: "ok", uiData: null, turnId: "t1" });
    const block = results(r)[0] as Record<string, unknown>;
    expect("uiData" in block).toBe(true);
    expect(block["uiData"]).toBeNull();
    expect(r.needsResync).toBe(false);
  });

  it("omitted uiData and structuredContent clear, while _meta.ui.resourceUri (a descriptor) survives", () => {
    const r = open();
    r.push({ type: "tool.done", seq: 3, toolCallId: "c1", more: true, content: [], outcome: "ok", uiData: U, structuredContent: S, _meta: M, turnId: "t1" });
    r.push({ type: "tool.done", seq: 4, toolCallId: "c1", content: [{ type: "text", text: "done" }], outcome: "ok", turnId: "t1" });
    const block = results(r)[0] as Record<string, unknown>;
    for (const k of ["uiData", "structuredContent"]) expect(k in block, k).toBe(false);
    expect(block["_meta"]).toEqual({ ui: { resourceUri: "ui://cards/weather" } });
  });

  it("an error final over a kept-open structuredContent folds with no structuredContent", () => {
    const r = open();
    r.push({ type: "tool.done", seq: 3, toolCallId: "c1", more: true, content: [], outcome: "ok", structuredContent: S, turnId: "t1" });
    r.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "c1",
      content: [{ type: "text", text: "E" }],
      outcome: "error",
      isError: true,
      errorText: "boom",
      turnId: "t1",
    });
    const block = results(r)[0] as Record<string, unknown>;
    expect(block).toMatchObject({ outcome: "error", isError: true, errorText: "boom", content: [{ type: "text", text: "E" }] });
    expect("structuredContent" in block).toBe(false);
    expect(r.needsResync).toBe(false);
  });

  it("a kept-open snapshot over a kept-open snapshot replaces the payload too (sideData, errorCode, pendingInput cleared)", () => {
    const r = open();
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      more: true,
      content: [{ type: "text", text: "1" }],
      outcome: "input_required",
      sideData: { log: 1 },
      errorCode: "E1",
      pendingInput: { requestState: "rs", inputKeys: ["k"] },
      turnId: "t1",
    });
    r.push({ type: "tool.done", seq: 4, toolCallId: "c1", more: true, content: [{ type: "text", text: "2" }], outcome: "ok", turnId: "t1" });
    const block = results(r)[0] as Record<string, unknown>;
    expect(block).toMatchObject({ content: [{ type: "text", text: "2" }], outcome: "ok", preliminary: true });
    for (const k of ["sideData", "errorCode", "pendingInput"]) expect(k in block, k).toBe(false);
  });

  it("a final that omits outcome clears the kept-open outcome (payload, not descriptor)", () => {
    const r = open();
    r.push({ type: "tool.done", seq: 3, toolCallId: "c1", more: true, content: [], outcome: "error", turnId: "t1" });
    r.push({ type: "tool.done", seq: 4, toolCallId: "c1", content: [{ type: "text", text: "done" }], turnId: "t1" });
    const block = results(r)[0] as Record<string, unknown>;
    expect("outcome" in block).toBe(false);
    expect(block["content"]).toEqual([{ type: "text", text: "done" }]);
  });
});

describe("tool-result typed preliminary + turn.done.messageId targeting", () => {
  // SPEC.md:799: tool.done lands toolMetadata and dynamic. The CREATE path
  // always did; the MERGE path (a final tool.done over a more:true
  // preliminary) dropped both. They are descriptors: replaced only when the
  // later event carries them (draft.4 §5 snapshot fold).
  it("a final tool.done over a preliminary lands toolMetadata + dynamic; a final that omits them keeps the preliminary's", () => {
    const open = (): Reducer => {
      const r = new Reducer();
      r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
      r.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
      r.push({ type: "tool.start", seq: 2, toolCallId: "c1", name: "poll", turnId: "t1" });
      return r;
    };
    const result = (r: Reducer) => r.result().messages[0]!.content.find((b) => b.type === "tool-result") as {
      toolMetadata?: unknown;
      dynamic?: boolean;
    };

    const landed = open();
    landed.push({ type: "tool.done", seq: 3, toolCallId: "c1", content: [], outcome: "ok", more: true, turnId: "t1" });
    landed.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "c1",
      content: [{ type: "text", text: "done" }],
      outcome: "ok",
      toolMetadata: { "host/k": "final" },
      dynamic: true,
      turnId: "t1",
    });
    expect(landed.needsResync).toBe(false);
    expect(result(landed).toolMetadata).toEqual({ "host/k": "final" });
    expect(result(landed).dynamic).toBe(true);

    const kept = open();
    kept.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      content: [],
      outcome: "ok",
      more: true,
      toolMetadata: { "host/k": "prelim" },
      dynamic: false,
      turnId: "t1",
    });
    kept.push({ type: "tool.done", seq: 4, toolCallId: "c1", content: [], outcome: "ok", turnId: "t1" });
    expect(result(kept).toolMetadata).toEqual({ "host/k": "prelim" });
    expect(result(kept).dynamic).toBe(false);
  });

  it("more:true lands a typed preliminary flag on the tool-result block", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({ type: "tool.start", seq: 2, toolCallId: "c1", name: "poll", turnId: "t1" });
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      content: [],
      outcome: "ok",
      more: true,
      turnId: "t1",
    });
    const blocks = r.result().messages[0]?.content ?? [];
    const tr = blocks.find((b) => b.type === "tool-result");
    expect(tr?.type === "tool-result" && tr.preliminary).toBe(true);
    // the final result clears it (draft.4 §5 snapshot fold)
    r.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "c1",
      content: [{ type: "text", text: "done" }],
      outcome: "ok",
      turnId: "t1",
    });
    const tr2 = r.result().messages[0]?.content.find((b) => b.type === "tool-result");
    expect(tr2?.type === "tool-result" && tr2.preliminary).toBeUndefined();
  });

  it("turn.done.messageId targets the messageMetadata REPLACE-merge", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "message.start",
      seq: 2,
      id: "m2",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "turn.done",
      seq: 3,
      turnId: "t1",
      outcome: { type: "success" },
      finishReason: "stop",
      messageId: "m1",
      messageMetadata: { k: 1 },
    });
    expect(r.result().messages.find((m) => m.id === "m1")?.messageMetadata).toEqual({ k: 1 });
    expect(r.result().messages.find((m) => m.id === "m2")?.messageMetadata).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// tool.done.messageId adoption (SPEC §5 fold row)
// ─────────────────────────────────────────────────────────────────────────────

describe("tool.done.messageId adoption (SPEC §5 fold row)", () => {
  it("lands the tool-result in a message that adopts messageId as its own id", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "c1",
      name: "search",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      content: [],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
      messageId: "tm1",
    });
    const tm = r.result().messages.find((m) => m.id === "tm1");
    expect(tm?.role).toBe("tool");
    expect(tm?.content.some((b) => b.type === "tool-result" && b.toolCallId === "c1")).toBe(true);
    expect(r.needsResync).toBe(false);
  });

  it("without messageId, the open-message attach behavior is unchanged", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "tool.done",
      seq: 2,
      toolCallId: "c1",
      content: [],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
    });
    expect(
      r
        .result()
        .messages.find((m) => m.id === "m1")
        ?.content.some((b) => b.type === "tool-result")
    ).toBe(true);
  });

  it("messageId adoption to an existing unsealed message succeeds", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // Pre-create message tm1 with role tool
    r.push({
      type: "message.start",
      seq: 1,
      id: "tm1",
      role: "tool",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "c1",
      name: "search",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      content: [{ type: "text", text: "result" }],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
      messageId: "tm1",
    });
    const tm = r.result().messages.find((m) => m.id === "tm1");
    expect(tm?.role).toBe("tool");
    expect(tm?.content.some((b) => b.type === "tool-result" && b.toolCallId === "c1")).toBe(true);
    expect(r.needsResync).toBe(false);
  });

  it("messageId adoption to a sealed message parks (resync), does not attach", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // Create an assistant message to hold the tool-call
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "tool.start",
      seq: 2,
      toolCallId: "c1",
      name: "search",
      turnId: "t1",
      threadId: "th1",
    });
    // Create and seal the tool-result message
    r.push({
      type: "message.start",
      seq: 3,
      id: "tm1",
      role: "tool",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({ type: "message.end", seq: 4, id: "tm1" });
    // Try to adopt the sealed message
    r.push({
      type: "tool.done",
      seq: 5,
      toolCallId: "c1",
      content: [{ type: "text", text: "result" }],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
      messageId: "tm1",
    });
    // Should set needsResync and NOT attach
    expect(r.needsResync).toBe(true);
    const tm = r.result().messages.find((m) => m.id === "tm1");
    expect(tm?.content).toHaveLength(0); // No tool-result attached
  });

  it("messageId adoption into a never-existing message of a closed turn parks — no phantom message", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "turn.done",
      seq: 1,
      turnId: "t1",
      outcome: { type: "success" },
      finishReason: "stop",
    });
    // tm1 never existed — the CREATE sub-path would otherwise happily fabricate
    // it into the now-closed turn t1.
    r.push({
      type: "tool.done",
      seq: 2,
      toolCallId: "c1",
      content: [{ type: "text", text: "result" }],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
      messageId: "tm1",
    });
    expect(r.needsResync).toBe(true);
    const tm = r.result().messages.find((m) => m.id === "tm1");
    expect(tm).toBeUndefined(); // no phantom message created
  });

  it("a lone orphan tool.done with NO turns at all parks — no phantom turn fabricated", () => {
    // Mirrors a reference host's capstone repro 2 shape: a tool_result the assembler
    // truly cannot place anywhere (no turn.start, no subagent.start — nothing
    // was ever legitimately opened). Before leg 3, the CREATE path's
    // ensureTurn() would happily fabricate an "unknown-turn" stub here instead
    // of parking — defeating the host's skipSnapshot degrade-loudly path.
    const r = new Reducer();
    r.push({
      type: "tool.done",
      seq: 0,
      toolCallId: "orphan_1",
      content: [{ type: "text", text: "result" }],
      outcome: "ok",
      messageId: "orphan:result",
    });
    expect(r.needsResync).toBe(true);
    expect(r.result().turns).toHaveLength(0);
    expect(r.result().messages).toHaveLength(0);
  });

  it("messageId adoption to an existing message of a closed turn (never sealed) parks — no silent attach", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    // tm1 is created but never sealed with message.end.
    r.push({
      type: "message.start",
      seq: 1,
      id: "tm1",
      role: "tool",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({
      type: "turn.done",
      seq: 2,
      turnId: "t1",
      outcome: { type: "success" },
      finishReason: "stop",
    });
    // tm1 is still unsealed, but its turn is closed — adoption must still park.
    r.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "c1",
      content: [{ type: "text", text: "result" }],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
      messageId: "tm1",
    });
    expect(r.needsResync).toBe(true);
    const tm = r.result().messages.find((m) => m.id === "tm1");
    expect(tm?.content).toHaveLength(0); // No tool-result silently attached
  });
});

describe("reducer scratch eviction at turn terminals", () => {
  it("what an errored turn left open cannot corrupt a later turn's same-id block", () => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m1",
      role: "assistant",
      turnId: "t1",
      threadId: "th1",
    });
    r.push({ type: "reasoning.start", seq: 2, id: "r0", turnId: "t1" });
    r.push({ type: "reasoning.opaque", seq: 3, id: "r0", kind: "signature", value: "STALE" });
    r.push({ type: "turn.error", seq: 4, turnId: "t1", message: "boom" });
    // next invoke reuses the per-invoke id r0 (backward seq jump tolerated)
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t2" });
    r.push({
      type: "message.start",
      seq: 1,
      id: "m2",
      role: "assistant",
      turnId: "t2",
      threadId: "th1",
    });
    r.push({ type: "reasoning.start", seq: 2, id: "r0", turnId: "t2" });
    r.push({
      type: "reasoning.opaque",
      seq: 3,
      id: "r0",
      kind: "signature",
      value: "FRESH",
      turnId: "t2",
    });
    const m2 = r.result().messages.find((m) => m.id === "m2");
    const block = m2?.content.find((b) => b.type === "reasoning");
    expect(block?.type === "reasoning" && block.opaque?.value).toBe("FRESH"); // not "STALE"+…
    expect(r.needsResync).toBe(false);
  });
});

// ─── workspace#9 — `_meta` carriage on tool-result blocks ─────────────────────
// The §0.4 host side-channel (`_meta`) is exactly the generative-UI bootstrap
// (MCP-Apps `_meta.ui`, A2UI render descriptors); text.start/reasoning.start
// carried theirs from the start, and the tool.done arms silently dropped it —
// every folded consumer lost card-capable results. Both arms now mirror the
// text/reasoning precedent.
describe("tool.done _meta carriage (workspace#9)", () => {
  const META = { ui: { resourceUri: "ui://cards/1" } };

  it("CREATE: a tool.done with _meta lands it on the tool-result block", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      { type: "tool.start", seq: 2, toolCallId: "tm1", name: "render", turnId: "t1", threadId: "th1" },
      {
        type: "tool.done",
        seq: 3,
        toolCallId: "tm1",
        content: [],
        outcome: "ok",
        _meta: META,
        turnId: "t1",
        threadId: "th1",
      },
    ]).result;
    const block = r.messages[0]?.content[1];
    expect(block?.type).toBe("tool-result");
    if (block?.type === "tool-result") expect(block._meta).toEqual(META);
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  it("MERGE: a preliminary's _meta SURVIVES a final REPLACE that omits its own", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);
    acc.push({ type: "tool.start", seq: 2, toolCallId: "tm2", name: "render", turnId: "t1", threadId: "th1" });
    acc.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "tm2",
      content: [{ type: "text", text: "rendering..." }],
      outcome: "ok",
      more: true,
      _meta: META,
      turnId: "t1",
      threadId: "th1",
    });
    acc.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "tm2",
      content: [{ type: "text", text: "rendered" }],
      outcome: "ok",
      turnId: "t1",
      threadId: "th1",
    });
    const r = acc.result();
    const block = r.messages[0]?.content[1];
    expect(block?.type).toBe("tool-result");
    if (block?.type === "tool-result") {
      expect(block._meta).toEqual(META);
      expect(block.preliminary).toBeUndefined();
      expect(block.content[0]).toMatchObject({ text: "rendered" });
    }
    expect(() => AgReduceResult.parse(r)).not.toThrow();
  });

  it("MERGE: a final tool.done carrying its OWN _meta overwrites the preliminary's", () => {
    const acc = new Reducer();
    acc.push(TURN_START);
    acc.push(MSG_START);
    acc.push({ type: "tool.start", seq: 2, toolCallId: "tm3", name: "render", turnId: "t1", threadId: "th1" });
    acc.push({
      type: "tool.done",
      seq: 3,
      toolCallId: "tm3",
      content: [],
      outcome: "ok",
      more: true,
      _meta: { ui: { resourceUri: "ui://cards/preliminary" } },
      turnId: "t1",
      threadId: "th1",
    });
    acc.push({
      type: "tool.done",
      seq: 4,
      toolCallId: "tm3",
      content: [],
      outcome: "ok",
      _meta: META,
      turnId: "t1",
      threadId: "th1",
    });
    const block = acc.result().messages[0]?.content[1];
    if (block?.type === "tool-result") expect(block._meta).toEqual(META);
  });

  it("a _meta-less tool.done still produces a _meta-less block (no empty bag fabricated)", () => {
    const r = reduce([
      TURN_START,
      MSG_START,
      { type: "tool.start", seq: 2, toolCallId: "tm4", name: "calc", turnId: "t1", threadId: "th1" },
      { type: "tool.done", seq: 3, toolCallId: "tm4", content: [], outcome: "ok", turnId: "t1", threadId: "th1" },
    ]).result;
    const block = r.messages[0]?.content[1];
    if (block?.type === "tool-result") expect("_meta" in block).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// draft.4 `phase`: an open-string label on
// text.start/text.end/reasoning.start/reasoning.end that folds onto the block.
// Set-if-present; a value on *.end REPLACES the prior one, an absent one keeps
// it; no fill once the owning message is sealed.
// ─────────────────────────────────────────────────────────────────────────────

describe("draft.4 phase on text and reasoning blocks", () => {
  const head: AgEvent[] = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
  ];
  const textStream = (start: object, end: object): AgEvent[] =>
    [
      ...head,
      { type: "text.start", seq: 2, id: "x1", turnId: "t1", ...start },
      { type: "text.delta", seq: 3, id: "x1", delta: "hi" },
      { type: "text.end", seq: 4, id: "x1", ...end },
      { type: "message.end", seq: 5, id: "m1" },
    ] as AgEvent[];
  const reasoningStream = (start: object, end: object): AgEvent[] =>
    [
      ...head,
      { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1", ...start },
      { type: "reasoning.delta", seq: 3, id: "r1", delta: "think" },
      { type: "reasoning.end", seq: 4, id: "r1", ...end },
      { type: "message.end", seq: 5, id: "m1" },
    ] as AgEvent[];
  const block = (evs: AgEvent[]) => reduce(evs).result.messages[0]!.content[0] as { phase?: string };

  it("the schema accepts phase on the four events and on text/reasoning blocks, as an OPEN string", () => {
    for (const ev of [...textStream({ phase: "interim" }, { phase: "x-future" }), ...reasoningStream({ phase: "interim" }, { phase: "x-future" })]) {
      expect(() => AgEvent.parse(ev)).not.toThrow();
    }
    expect(() => AgReduceResult.parse(reduce(textStream({ phase: "x-future" }, {})).result)).not.toThrow();
  });

  it("(a) text.start{phase:'interim'} → delta → text.end{} folds to 'interim'", () => {
    expect(block(textStream({ phase: "interim" }, {})).phase).toBe("interim");
  });

  it("(b) reasoning.end{phase:'interim'} sets it", () => {
    expect(block(reasoningStream({}, { phase: "interim" })).phase).toBe("interim");
  });

  it("(c) a start value survives a phase-less end (text and reasoning)", () => {
    expect(block(textStream({ phase: "interim" }, {})).phase).toBe("interim");
    expect(block(reasoningStream({ phase: "interim" }, {})).phase).toBe("interim");
  });

  it("a value on *.end REPLACES the start's", () => {
    expect(block(textStream({ phase: "interim" }, { phase: "x-other" })).phase).toBe("x-other");
    expect(block(reasoningStream({ phase: "interim" }, { phase: "x-other" })).phase).toBe("x-other");
  });

  it("(d) an unknown value ('x-future') folds verbatim", () => {
    expect(block(textStream({ phase: "x-future" }, {})).phase).toBe("x-future");
  });

  it("(e) the same streams with every phase removed fold exactly as draft.3 did: no phase key", () => {
    for (const evs of [textStream({}, {}), reasoningStream({}, {})]) {
      const b = block(evs);
      expect("phase" in b).toBe(false);
    }
  });

  it("(f) INV-FOLD: an incremental fold equals the batch fold", () => {
    const evs = [...textStream({ phase: "interim" }, { phase: "x-other" })];
    const r = new Reducer();
    const snapshots = evs.map((e) => {
      r.push(e);
      return r.result();
    });
    expect(snapshots[snapshots.length - 1]).toEqual(reduce(evs).result);
  });

  it("no post-seal fill: a phase on a text.end after message.end is not applied, and the fold parks (draft.4 INV-MSG)", () => {
    const evs = [
      ...head,
      { type: "text.start", seq: 2, id: "x1", turnId: "t1", phase: "interim" },
      { type: "text.delta", seq: 3, id: "x1", delta: "hi" },
      { type: "message.end", seq: 4, id: "m1" },
      { type: "text.end", seq: 5, id: "x1", phase: "x-late" },
    ] as AgEvent[];
    expect(block(evs).phase).toBe("interim");
    expect(reduce(evs).needsResync).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// draft.4: a repeated or backward seq stalls like a gap. INV-SEQ narrows backward
// tolerance to the 0-restart; INV-BLOCK is enforced per invoke; INV-MSG's
// closed-turn half joins the sealed half.
// ─────────────────────────────────────────────────────────────────────────────

describe("delivery integrity in the reference reducer", () => {
  const fold = (evs: AgEvent[]): Reducer => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  };
  const head = (turnId = "t1", msg = "m1", from = 0): AgEvent[] => [
    { type: "turn.start", seq: from, threadId: "th1", turnId },
    { type: "message.start", seq: from + 1, id: msg, role: "assistant", turnId, threadId: "th1" },
  ];
  const done = (turnId: string, seq: number): AgEvent =>
    ({ type: "turn.done", seq, turnId, outcome: { type: "success" }, finishReason: "stop" }) as AgEvent;

  describe("INV-SEQ: a repeated or backward seq above 0 parks like a forward gap; only seq 0 restarts", () => {
    it("a repeated seq above 0 parks", () => {
      const r = fold([...head(), { type: "text.start", seq: 2, id: "x1", turnId: "t1" }, { type: "text.delta", seq: 2, id: "x1", delta: "dup" }]);
      expect(r.needsResync).toBe(true);
    });
    it("a backward seq above 0 parks", () => {
      const r = fold([
        ...head(),
        { type: "text.start", seq: 2, id: "x1", turnId: "t1" },
        { type: "text.delta", seq: 3, id: "x1", delta: "a" },
        { type: "text.delta", seq: 2, id: "x1", delta: "b" },
      ]);
      expect(r.needsResync).toBe(true);
    });
    it("control: a seq-0 restart (a new invoke) folds normally", () => {
      const r = fold([...head(), { type: "message.end", seq: 2, id: "m1" }, done("t1", 3), ...head("t2", "m2")]);
      expect(r.needsResync).toBe(false);
      expect(r.result().turns.map((t) => t.turnId)).toEqual(["t1", "t2"]);
    });
    it("snapshot-seq-ahead: a parked fold recovers on a snapshot whose seq is ahead, and continues from it", () => {
      const r = fold([...head(), { type: "text.start", seq: 5, id: "x1", turnId: "t1" }]); // forward gap → park
      expect(r.needsResync).toBe(true);
      r.push({ type: "messages.snapshot", seq: 9, messages: [] } as unknown as AgEvent);
      expect(r.needsResync).toBe(false);
      r.push({ type: "turn.start", seq: 10, threadId: "th1", turnId: "t9" });
      expect(r.needsResync).toBe(false);
    });
    it("replay-from-0: a whole completed invoke replayed from seq 0 parks (never folds twice)", () => {
      const invoke: AgEvent[] = [
        ...head(),
        { type: "text.start", seq: 2, id: "x1", turnId: "t1" },
        { type: "text.delta", seq: 3, id: "x1", delta: "once" },
        { type: "message.end", seq: 4, id: "m1" },
        done("t1", 5),
      ];
      const r = fold([...invoke, ...invoke]);
      expect(r.needsResync).toBe(true);
      const texts = r.result().messages.flatMap((m) => m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text));
      expect(texts).toEqual(["once"]);
    });
  });

  describe("INV-BLOCK (invoke-scoped): a block id is created once per invoke", () => {
    it("a duplicate text.start id parks", () => {
      const r = fold([...head(), { type: "text.start", seq: 2, id: "x1", turnId: "t1" }, { type: "text.start", seq: 3, id: "x1", turnId: "t1" }]);
      expect(r.needsResync).toBe(true);
    });
    it("a duplicate reasoning.start id parks", () => {
      const r = fold([...head(), { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1" }, { type: "reasoning.start", seq: 3, id: "r1", turnId: "t1" }]);
      expect(r.needsResync).toBe(true);
    });
    it("a duplicate tool.start toolCallId parks", () => {
      const r = fold([
        ...head(),
        { type: "tool.start", seq: 2, toolCallId: "c1", name: "echo", turnId: "t1" },
        { type: "tool.start", seq: 3, toolCallId: "c1", name: "echo", turnId: "t1" },
      ]);
      expect(r.needsResync).toBe(true);
    });
    it("a second final (more-less) tool.done for the same toolCallId parks; a preliminary then a final does not", () => {
      const base: AgEvent[] = [...head(), { type: "tool.start", seq: 2, toolCallId: "c1", name: "echo", turnId: "t1" }];
      const ok = fold([
        ...base,
        { type: "tool.done", seq: 3, toolCallId: "c1", content: [], outcome: "ok", more: true, turnId: "t1" },
        { type: "tool.done", seq: 4, toolCallId: "c1", content: [{ type: "text", text: "final" }], outcome: "ok", turnId: "t1" },
      ]);
      expect(ok.needsResync).toBe(false);
      const twice = fold([
        ...base,
        { type: "tool.done", seq: 3, toolCallId: "c1", content: [{ type: "text", text: "final" }], outcome: "ok", turnId: "t1" },
        { type: "tool.done", seq: 4, toolCallId: "c1", content: [{ type: "text", text: "again" }], outcome: "ok", turnId: "t1" },
      ]);
      expect(twice.needsResync).toBe(true);
    });
    it("control: the scope resets at the 0-restart, so a new invoke may reuse block ids", () => {
      const r = fold([
        ...head(),
        { type: "text.start", seq: 2, id: "x1", turnId: "t1" },
        { type: "message.end", seq: 3, id: "m1" },
        done("t1", 4),
        ...head("t2", "m2"),
        { type: "text.start", seq: 2, id: "x1", turnId: "t2" },
      ]);
      expect(r.needsResync).toBe(false);
    });
  });

  describe("INV-MSG closed turn: nothing attaches to a message of a closed turn", () => {
    it("a message.start after its turn's terminal parks", () => {
      const r = fold([...head(), { type: "message.end", seq: 2, id: "m1" }, done("t1", 3), { type: "message.start", seq: 4, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" }]);
      expect(r.needsResync).toBe(true);
    });
    it("a delta into an UNSEALED message of a closed turn parks", () => {
      const r = fold([...head(), { type: "text.start", seq: 2, id: "x1", turnId: "t1" }, done("t1", 3), { type: "text.delta", seq: 4, id: "x1", delta: "late" }]);
      expect(r.needsResync).toBe(true);
    });
    it("control: a block-create after the turn closes already parks (the pointer is gone)", () => {
      const r = fold([...head(), done("t1", 2), { type: "text.start", seq: 3, id: "x2", turnId: "t1" }]);
      expect(r.needsResync).toBe(true);
    });
  });
});

describe("providerMetadata: no explicit undefined key on blocks without metadata", () => {
  const base = { turnId: "t1", threadId: "th1" };
  const fold = (withMeta: boolean) =>
    reduce([
      { type: "turn.start", seq: 0, ...base },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", ...base },
      { type: "text.start", seq: 2, id: "x1", ...base },
      { type: "text.delta", seq: 3, id: "x1", delta: "hi", ...base, ...(withMeta ? { providerMetadata: { openai: { a: 1 } } } : {}) },
      { type: "text.end", seq: 4, id: "x1", ...base },
      { type: "reasoning.start", seq: 5, id: "r1", ...base },
      { type: "reasoning.delta", seq: 6, id: "r1", delta: "think", ...base },
      { type: "reasoning.end", seq: 7, id: "r1", ...base },
      { type: "tool.start", seq: 8, toolCallId: "tc1", name: "search", ...base },
      { type: "tool.args.assembled", seq: 9, toolCallId: "tc1", input: { q: "x" }, ...base },
      { type: "tool.done", seq: 10, toolCallId: "tc1", outcome: "ok", content: [], ...base },
      { type: "message.end", seq: 11, id: "m1" },
      { type: "turn.done", seq: 12, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
    ] as AgEvent[]).result;

  it("text, reasoning and tool blocks folded with no metadata carry no own providerMetadata key", () => {
    const blocks = fold(false).messages[0]?.content ?? [];
    expect(blocks.length).toBeGreaterThanOrEqual(3);
    for (const b of blocks) expect(Object.prototype.hasOwnProperty.call(b, "providerMetadata"), JSON.stringify(b)).toBe(false);
  });

  it("a delta that carries metadata still merges it onto the block (control)", () => {
    const text = (fold(true).messages[0]?.content ?? []).find((b) => (b as { type: string }).type === "text");
    expect((text as { providerMetadata?: unknown }).providerMetadata).toEqual({ openai: { a: 1 } });
  });
});

describe("draft.5 INV-MSG: turn closure follows the fold's turn records", () => {
  const fold = (evs: AgEvent[]): Reducer => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  };
  const ser = (r: Reducer) => JSON.stringify(r.result());
  // E: turn t1 opens, message m1 carries one text block and seals, t1 closes success.
  const E = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "text.start", seq: 2, id: "x1", turnId: "t1" },
    { type: "text.delta", seq: 3, id: "x1", delta: "hi" },
    { type: "text.end", seq: 4, id: "x1" },
    { type: "message.end", seq: 5, id: "m1" },
    { type: "turn.done", seq: 6, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
  ] as AgEvent[];
  const folded = fold(E).result();
  const snapshot = (turns?: AgReduceResult["turns"]): AgEvent =>
    ({ type: "messages.snapshot", seq: 7, messages: folded.messages, ...(turns !== undefined ? { turns } : {}) }) as AgEvent;
  const m2 = { type: "message.start", seq: 8, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" } as AgEvent;
  const hasM2 = (r: Reducer) => r.result().messages.some((m) => m.id === "m2");

  it("precondition: the closed turn's record carries its outcome", () => {
    expect(folded.turns).toEqual([expect.objectContaining({ turnId: "t1", outcome: { type: "success" } })]);
  });

  it("a snapshot that carries the turn WITH its outcome keeps it closed: a message.start naming it parks, the fold unchanged", () => {
    const at = fold([...E, snapshot(folded.turns)]);
    const r = fold([...E, snapshot(folded.turns), m2]);
    expect(r.needsResync).toBe(true);
    expect(ser(r)).toBe(ser(at));
    expect(hasM2(r)).toBe(false);
  });

  it("a snapshot that omits `turns` keeps every record, so every closure: the same message.start parks", () => {
    const r = fold([...E, snapshot(), m2]);
    expect(r.needsResync).toBe(true);
    expect(r.result().turns).toEqual([expect.objectContaining({ turnId: "t1", outcome: { type: "success" } })]);
    expect(hasM2(r)).toBe(false);
  });

  it("a snapshot that carries the turn's record WITHOUT an outcome reopens it: the message.start folds", () => {
    const r = fold([...E, snapshot([{ turnId: "t1", threadId: "th1" }]), m2]);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.find((m) => m.id === "m2")?.turnId).toBe("t1");
  });

  it("a snapshot that carries `turns: []` reopens it: the message.start folds", () => {
    const r = fold([...E, snapshot([]), m2]);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.find((m) => m.id === "m2")?.turnId).toBe("t1");
  });

  it("no snapshot: a turnId-less turn.error with two open turns has an unresolvable owner: it parks, and no record is created (draft.5 replaces the draft.4 stub)", () => {
    const pre = [
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "turn.start", seq: 1, threadId: "th1", turnId: "t2" },
    ] as AgEvent[];
    const r = fold([...pre, { type: "turn.error", seq: 2, message: "boom" } as AgEvent]);
    expect(r.needsResync).toBe(true);
    expect(r.result().turns.find((t) => t.turnId === "unknown-turn")).toBeUndefined();
    expect(ser(r)).toBe(ser(fold(pre)));
  });

  it("across a snapshot a kept-open result's final tool.done naming its messageId appends a second tool-result; without messageId it parks (unchanged by the draft.5 closure rule)", () => {
    const open = [
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "poll", turnId: "t1" },
      { type: "tool.done", seq: 3, toolCallId: "c1", more: true, content: [{ type: "text", text: "A" }], outcome: "ok", turnId: "t1" },
    ] as AgEvent[];
    const snap = fold(open).result();
    const results = (r: Reducer) => r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result").length;
    const final = (messageId?: string) =>
      ({ type: "tool.done", seq: 5, toolCallId: "c1", content: [{ type: "text", text: "B" }], outcome: "ok", turnId: "t1", ...(messageId !== undefined ? { messageId } : {}) }) as AgEvent;
    for (const turns of [snap.turns, undefined]) {
      const s = { type: "messages.snapshot", seq: 4, messages: snap.messages, ...(turns !== undefined ? { turns } : {}) } as AgEvent;
      const adopted = fold([...open, s, final("m1")]);
      expect(adopted.needsResync).toBe(false);
      expect(results(adopted)).toBe(2); // the duplicate SPEC.md:239/:363/:817 names
      const bare = fold([...open, s, final()]);
      expect(bare.needsResync).toBe(true);
      expect(results(bare)).toBe(1);
    }
  });
});

describe("draft.5 §5.0 INV-OWNER: a record event for a turn whose thread is not known is held, and lands on that turn's thread", () => {
  const fold = (evs: AgEvent[]): Reducer => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  };
  type Kind = "source" | "handoff" | "prompt.blocked" | "guardrail.result" | "display.required" | "agent.capabilities";
  const KINDS: Kind[] = ["source", "handoff", "prompt.blocked", "guardrail.result", "display.required", "agent.capabilities"];
  const rec = (kind: Kind, seq: number, turnId?: string): AgEvent => {
    const t = turnId !== undefined ? { turnId } : {};
    const body: Record<Kind, Record<string, unknown>> = {
      source: { sourceId: "s1", source: { url: "https://example.com" } },
      handoff: { kind: "transfer", toAgentName: "A" },
      "prompt.blocked": { reason: "safety" },
      "guardrail.result": { target: "input", passed: false },
      "display.required": { provider: "google", html: "<div>s</div>" },
      "agent.capabilities": { capabilities: { pushNotifications: false } },
    };
    return AgEvent.parse({ type: kind, seq, ...t, ...body[kind] });
  };
  type Rec = AgReduceResult["turns"][number];
  const landed = (kind: Kind, r: Rec | undefined): boolean =>
    ({
      source: r?.sources?.length === 1,
      handoff: r?.handoffs?.length === 1,
      "prompt.blocked": r?.promptBlocked?.reason === "safety",
      "guardrail.result": r?.guardrails?.length === 1,
      "display.required": r?.displayRequired?.length === 1,
      "agent.capabilities": r?.capabilities?.pushNotifications === false,
    })[kind];
  const recs = (r: Reducer, id: string) => r.result().turns.filter((t) => t.turnId === id);
  const ev = (e: Record<string, unknown>): AgEvent => AgEvent.parse(e);
  // Every vector below is also checked by (h) at the end.
  const VECTORS: AgEvent[][] = [];
  const run = (evs: AgEvent[]): Reducer => {
    VECTORS.push(evs);
    const r = fold(evs);
    // batch reduce() and incremental push()+result() agree
    const b = reduce(evs);
    expect(JSON.stringify(b.result)).toBe(JSON.stringify(r.result()));
    expect(b.needsResync).toBe(r.needsResync);
    return r;
  };

  for (const k of KINDS) {
    describe(k, () => {
      it("(a) alone, naming an unopened turn: no record, no park", () => {
        const r = run([rec(k, 0, "X")]);
        expect(recs(r, "X")).toEqual([]);
        expect(r.needsResync).toBe(false);
      });
      it("(b) then turn.start{X,T}, then turn.done: exactly one record on T, carrying the landing, success", () => {
        const r = run([rec(k, 0, "X"), ev({ type: "turn.start", seq: 1, turnId: "X", threadId: "T" }), ev({ type: "turn.done", seq: 2, turnId: "X", outcome: { type: "success" }, finishReason: "stop" })]);
        const got = recs(r, "X");
        expect(got).toHaveLength(1);
        expect(got[0]!.threadId).toBe("T");
        expect(landed(k, got[0])).toBe(true);
        expect(got[0]!.outcome).toEqual({ type: "success" });
        expect(r.needsResync).toBe(false);
      });
      it("(c) after a turns-less snapshot whose message names X on T: E then turn.done give one record on T", () => {
        const r = run([
          ev({ type: "messages.snapshot", seq: 0, messages: [{ id: "m1", role: "assistant", content: [], turnId: "X", threadId: "T" }] }),
          rec(k, 1, "X"),
          ev({ type: "turn.done", seq: 2, turnId: "X", outcome: { type: "success" }, finishReason: "stop" }),
        ]);
        const got = recs(r, "X");
        expect(got).toHaveLength(1);
        expect(got[0]!.threadId).toBe("T");
        expect(landed(k, got[0])).toBe(true);
      });
      it("(e) then a turns-less empty snapshot, then tool.done{X, messageId M}: parks, and no message M (a held record is never an adoption target)", () => {
        const r = run([
          rec(k, 0, "X"),
          ev({ type: "messages.snapshot", seq: 1, messages: [] }),
          ev({ type: "tool.done", seq: 2, toolCallId: "c1", turnId: "X", messageId: "M", outcome: "ok", content: [] }),
        ]);
        expect(r.needsResync).toBe(true);
        expect(r.result().messages.find((m) => m.id === "M")).toBeUndefined();
      });
    });
  }

  it("(d) message.start{X,T} with no turn.start, then display.required{X}: one record on T with the entry", () => {
    const r = run([
      ev({ type: "message.start", seq: 0, id: "m1", role: "assistant", turnId: "X", threadId: "T" }),
      rec("display.required", 1, "X"),
    ]);
    const got = recs(r, "X");
    expect(got).toHaveLength(1);
    expect(got[0]!.threadId).toBe("T");
    expect(got[0]!.displayRequired).toHaveLength(1);
  });

  it("(d′) a record event held before a message.start is adopted onto the message's thread", () => {
    const r = run([rec("display.required", 0, "X"), ev({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "X", threadId: "T" })]);
    const got = recs(r, "X");
    expect(got).toHaveLength(1);
    expect(got[0]!.threadId).toBe("T");
    expect(got[0]!.displayRequired).toHaveLength(1);
  });

  it("(f) after turn X closes with usage U, a turnId-less turn.error parks and leaves X's usage and outcome as they were", () => {
    const U = { inputTokens: 3, outputTokens: 5 };
    const r = run([
      ev({ type: "turn.start", seq: 0, turnId: "t1", threadId: "T" }),
      ev({ type: "turn.done", seq: 1, turnId: "t1", outcome: { type: "success" }, finishReason: "stop", usage: U }),
      ev({ type: "turn.error", seq: 2, message: "boom" }),
    ]);
    expect(r.needsResync).toBe(true);
    const t1 = recs(r, "t1")[0]!;
    expect(t1.usage).toEqual(U);
    expect(t1.outcome?.type).toBe("success");
  });

  it("(g) handoff{c} before subagent.start{c, parentTurnId p}: record c carries parentTurnId p and p's thread", () => {
    const r = run([
      ev({ type: "turn.start", seq: 0, turnId: "p", threadId: "T" }),
      rec("handoff", 1, "c"),
      ev({ type: "subagent.start", seq: 2, turnId: "c", parentTurnId: "p" }),
      ev({ type: "turn.done", seq: 3, turnId: "c", outcome: { type: "success" }, finishReason: "stop" }),
      ev({ type: "subagent.done", seq: 4, turnId: "c", parentTurnId: "p" }),
    ]);
    const c = recs(r, "c");
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ turnId: "c", parentTurnId: "p", threadId: "T", outcome: { type: "success" } });
    expect(c[0]!.handoffs).toHaveLength(1);
  });

  it("billing case 1: display.required(tX), then turn.start{tX, th1}, then turn.done{usage}: the billed record is on th1, not a placeholder", () => {
    const r = run([
      rec("display.required", 0, "tX"),
      ev({ type: "turn.start", seq: 1, turnId: "tX", threadId: "th1" }),
      ev({ type: "turn.done", seq: 2, turnId: "tX", outcome: { type: "success" }, finishReason: "stop", usage: { inputTokens: 100, outputTokens: 100 } }),
    ]);
    expect(recs(r, "tX")).toEqual([
      expect.objectContaining({ turnId: "tX", threadId: "th1", usage: { inputTokens: 100, outputTokens: 100 }, displayRequired: [{ provider: "google", html: "<div>s</div>" }] }),
    ]);
  });

  it("billing case 2: two turnId-less turn.errors (usage 7, then 9) with two open turns: the first parks, no stub record, no usage lost silently", () => {
    const pre = [ev({ type: "turn.start", seq: 0, turnId: "t1", threadId: "T" }), ev({ type: "turn.start", seq: 1, turnId: "t2", threadId: "T" })];
    const r = run([...pre, ev({ type: "turn.error", seq: 2, message: "a", usage: { outputTokens: 7 } }), ev({ type: "turn.error", seq: 3, message: "b", usage: { outputTokens: 9 } })]);
    expect(r.needsResync).toBe(true);
    expect(r.result().turns.map((t) => t.turnId)).toEqual(["t1", "t2"]);
    expect(r.result().turns.every((t) => t.usage === undefined && t.outcome === undefined)).toBe(true);
  });

  it("billing case 3: t1 closed with usage 50, then a turnId-less guardrail.result and turn.error{usage 7}: parks, t1 keeps 50 and success", () => {
    const r = run([
      ev({ type: "turn.start", seq: 0, turnId: "t1", threadId: "T" }),
      ev({ type: "turn.done", seq: 1, turnId: "t1", outcome: { type: "success" }, finishReason: "stop", usage: { outputTokens: 50 } }),
      rec("guardrail.result", 2),
      ev({ type: "turn.error", seq: 3, message: "tripwire", usage: { outputTokens: 7 } }),
    ]);
    expect(r.needsResync).toBe(true);
    const t1 = recs(r, "t1")[0]!;
    expect(t1.usage).toEqual({ outputTokens: 50 });
    expect(t1.outcome).toEqual({ type: "success" });
    expect(t1.guardrails).toBeUndefined();
  });

  it("control: a turnId-less record event with exactly one open turn lands on it (the sole open turn)", () => {
    const r = run([ev({ type: "turn.start", seq: 0, turnId: "t1", threadId: "T" }), rec("source", 1)]);
    expect(r.needsResync).toBe(false);
    expect(recs(r, "t1")[0]!.sources).toHaveLength(1);
  });

  it("a turn.start gives the thread (INV-TURN merge): a record created on a message's thread takes the later turn.start's", () => {
    const r = run([
      ev({ type: "message.start", seq: 0, id: "m1", role: "assistant", turnId: "X", threadId: "Tm" }),
      rec("source", 1, "X"),
      ev({ type: "turn.start", seq: 2, turnId: "X", threadId: "Tt" }),
    ]);
    expect(recs(r, "X")).toEqual([expect.objectContaining({ threadId: "Tt" })]);
  });

  it("a turns-carrying snapshot drops held landings other than a display.required; a turns-less one adopts those whose thread its messages teach", () => {
    const dropped = run([
      rec("source", 0, "X"),
      ev({ type: "messages.snapshot", seq: 1, messages: [{ id: "m1", role: "assistant", content: [], turnId: "X", threadId: "T" }], turns: [] }),
      ev({ type: "turn.start", seq: 2, turnId: "X", threadId: "T" }),
    ]);
    expect(recs(dropped, "X")[0]!.sources).toBeUndefined();
    const adopted = run([
      rec("source", 0, "X"),
      ev({ type: "messages.snapshot", seq: 1, messages: [{ id: "m1", role: "assistant", content: [], turnId: "X", threadId: "T" }] }),
    ]);
    expect(recs(adopted, "X")).toEqual([expect.objectContaining({ threadId: "T", sources: [expect.objectContaining({ sourceId: "s1" })] })]);
  });

  describe("a held display.required is never discarded by a turns-carrying snapshot (§5 display.required: MUST NOT be dropped; held until the turn's thread is known)", () => {
    const dr = (seq: number, turnId: string, html: string): AgEvent => ev({ type: "display.required", seq, turnId, provider: "google", html });
    const snap = (seq: number, turns: Array<Record<string, unknown>>, messages: Array<Record<string, unknown>> = []): AgEvent =>
      ev({ type: "messages.snapshot", seq, messages, turns });

    it("a snapshot that teaches the turn's thread lands the held entry on the snapshot's own record, its fields intact", () => {
      const r = run([dr(0, "X", "<div>a</div>"), snap(1, [{ turnId: "X", threadId: "T", outcome: { type: "success" } }])]);
      expect(r.needsResync).toBe(false);
      expect(recs(r, "X")).toEqual([
        expect.objectContaining({ threadId: "T", outcome: { type: "success" }, displayRequired: [{ provider: "google", html: "<div>a</div>" }] }),
      ]);
    });

    it("a turns-carrying snapshot that names the turn only in a message adopts the held entry onto that message's thread", () => {
      const r = run([dr(0, "X", "<div>a</div>"), snap(1, [], [{ id: "m1", role: "assistant", content: [], turnId: "X", threadId: "T" }])]);
      expect(recs(r, "X")).toEqual([expect.objectContaining({ threadId: "T", displayRequired: [{ provider: "google", html: "<div>a</div>" }] })]);
    });

    it("a snapshot that does not name the turn keeps the entry held; it lands once the thread is known", () => {
      const r = run([dr(0, "X", "<div>a</div>"), snap(1, []), ev({ type: "turn.start", seq: 2, turnId: "X", threadId: "T" })]);
      expect(recs(r, "X")).toEqual([expect.objectContaining({ threadId: "T", displayRequired: [{ provider: "google", html: "<div>a</div>" }] })]);
    });

    it("an entry the snapshot's record already carries is not duplicated, and a different held entry is appended", () => {
      const r = run([
        dr(0, "X", "<div>a</div>"),
        dr(1, "X", "<div>b</div>"),
        snap(2, [{ turnId: "X", threadId: "T", displayRequired: [{ provider: "google", html: "<div>a</div>" }] }]),
      ]);
      expect(recs(r, "X")[0]!.displayRequired).toEqual([
        { provider: "google", html: "<div>a</div>" },
        { provider: "google", html: "<div>b</div>" },
      ]);
    });

    it("two identical held entries keep their count; one the snapshot already carries matches only one of them", () => {
      const r = run([
        dr(0, "X", "<div>a</div>"),
        dr(1, "X", "<div>a</div>"),
        snap(2, [{ turnId: "X", threadId: "T", displayRequired: [{ provider: "google", html: "<div>a</div>" }] }]),
      ]);
      expect(recs(r, "X")[0]!.displayRequired).toEqual([
        { provider: "google", html: "<div>a</div>" },
        { provider: "google", html: "<div>a</div>" },
      ]);
      const live = run([ev({ type: "turn.start", seq: 0, turnId: "X", threadId: "T" }), dr(1, "X", "<div>a</div>"), dr(2, "X", "<div>a</div>")]);
      expect(recs(live, "X")[0]!.displayRequired).toHaveLength(2); // the live fold keeps both too
    });

    it("the other five held landings still follow the snapshot: dropped by a turns-carrying one (control)", () => {
      const others: Kind[] = ["source", "handoff", "prompt.blocked", "guardrail.result", "agent.capabilities"];
      for (const kind of others) {
        const r = run([rec(kind, 0, "X"), dr(1, "X", "<div>a</div>"), snap(2, [{ turnId: "X", threadId: "T" }])]);
        const [x] = recs(r, "X");
        expect(landed(kind, x), kind).toBe(false);
        expect(x?.displayRequired, kind).toEqual([{ provider: "google", html: "<div>a</div>" }]);
        // ...and when the snapshot does not name the turn, only the display.required entry stays held for it.
        const later = run([rec(kind, 0, "X"), dr(1, "X", "<div>a</div>"), snap(2, []), ev({ type: "turn.start", seq: 3, turnId: "X", threadId: "T" })]);
        const [y] = recs(later, "X");
        expect(landed(kind, y), `${kind} (snapshot without the turn)`).toBe(false);
        expect(y?.displayRequired, kind).toEqual([{ provider: "google", html: "<div>a</div>" }]);
      }
    });

    it("the bound counts held display.required entries apart: orphans at its cap park the next one, yet a snapshot still frees the other landings", () => {
      // 64 turns whose threads never become known, each holding one display.required entry.
      const orphans = Array.from({ length: 64 }, (_, i) => dr(i, `o${i}`, `<div>${i}</div>`));
      const full = run([...orphans, dr(64, "late1", "<div>late1</div>")]);
      expect(full.needsResync).toBe(true); // the 65th held display.required turn is past the bound
      const r = run([
        ...orphans,
        dr(64, "late1", "<div>late1</div>"),
        snap(65, [{ turnId: "A", threadId: "S" }]),
        rec("source", 66, "late3"),
      ]);
      expect(r.needsResync).toBe(false); // the snapshot un-parked, and the orphans do not fill the other landings' bound
      const after = run([
        ...orphans,
        snap(64, [{ turnId: "A", threadId: "S" }]),
        rec("source", 65, "late3"),
        dr(66, "late2", "<div>late2</div>"),
      ]);
      expect(after.needsResync).toBe(true); // still past the display.required bound: the orphans stay held, never discarded
      const again = run([
        ...orphans,
        snap(64, [{ turnId: "A", threadId: "S" }]),
        dr(65, "late2", "<div>late2</div>"),
        snap(66, [{ turnId: "A", threadId: "S" }]),
        rec("source", 67, "late4"),
      ]);
      expect(again.needsResync).toBe(false);
      // after the snapshot the other landings have their whole bound: 1024 held on one turn fold without a park
      const others = Array.from({ length: 1024 }, (_, i) => rec("source", 65 + i, "one"));
      expect(run([...orphans, snap(64, [{ turnId: "A", threadId: "S" }]), ...others]).needsResync).toBe(false);
      // the orphans land once their threads are known
      const known = run([...orphans, snap(64, [{ turnId: "o0", threadId: "T" }])]);
      expect(recs(known, "o0")[0]!.displayRequired).toEqual([{ provider: "google", html: "<div>0</div>" }]);
    });

    it("held display.required orphans at their cap do not block another kind's landing, before any snapshot", () => {
      const orphans = Array.from({ length: 64 }, (_, i) => dr(i, `o${i}`, `<div>${i}</div>`));
      const r = run([...orphans, rec("source", 64, "late3"), ev({ type: "turn.start", seq: 65, turnId: "late3", threadId: "T" })]);
      expect(r.needsResync).toBe(false);
      expect(recs(r, "late3")[0]!.sources).toHaveLength(1);
    });

    it("batch == incremental, and the fold result carries no held record", () => {
      const evs = [dr(0, "X", "<div>a</div>"), dr(1, "Y", "<div>y</div>"), snap(2, [{ turnId: "X", threadId: "T" }])];
      const batch = reduce(evs).result;
      expect(run(evs).result()).toEqual(batch);
      expect(batch.turns.map((t) => t.turnId)).toEqual(["X"]);
    });
  });

  it("implementation bound (not normative): past 64 held turns, or 1024 held landings, the fold parks instead of holding", () => {
    const turns = Array.from({ length: 65 }, (_, i) => rec("source", i, `u${i}`));
    const r1 = fold(turns.slice(0, 64));
    expect(r1.needsResync).toBe(false);
    const r2 = fold(turns);
    expect(r2.needsResync).toBe(true);
    const many = Array.from({ length: 1025 }, (_, i) => rec("source", i, "one"));
    expect(fold(many.slice(0, 1024)).needsResync).toBe(false);
    expect(fold(many).needsResync).toBe(true);
    // adopting releases the budget
    const r3 = fold([...many.slice(0, 1024), ev({ type: "turn.start", seq: 1024, turnId: "one", threadId: "T" }), rec("source", 1025, "two")]);
    expect(r3.needsResync).toBe(false);
    expect(recs(r3, "one")[0]!.sources).toHaveLength(1024);
  });

  it("(h) in every vector above, each turn record's threadId, and each message's, is a thread an event carried for that turn", () => {
    const carried = (evs: AgEvent[]): Map<string, Set<string>> => {
      const m = new Map<string, Set<string>>();
      const add = (turnId: string | undefined, threadId: string | undefined) => {
        if (turnId === undefined || threadId === undefined) return;
        if (!m.has(turnId)) m.set(turnId, new Set());
        m.get(turnId)!.add(threadId);
      };
      for (const e of evs as Array<Record<string, any>>) {
        if (e["type"] === "turn.start" || e["type"] === "message.start") add(e["turnId"], e["threadId"]);
        if (e["type"] === "messages.snapshot") {
          for (const t of e["turns"] ?? []) add(t.turnId, t.threadId);
          for (const msg of e["messages"] ?? []) add(msg.turnId, msg.threadId);
        }
        if (e["type"] === "subagent.start") for (const th of m.get(e["parentTurnId"]) ?? []) add(e["turnId"], th);
      }
      return m;
    };
    expect(VECTORS.length).toBeGreaterThanOrEqual(35);
    const bad: string[] = [];
    for (const [i, evs] of VECTORS.entries()) {
      const c = carried(evs);
      const res = fold(evs).result();
      for (const t of res.turns) if (!c.get(t.turnId)?.has(t.threadId)) bad.push(`vector ${i}: turn ${t.turnId} on ${t.threadId}`);
      for (const msg of res.messages) if (msg.turnId !== undefined && !c.get(msg.turnId)?.has(msg.threadId ?? "")) bad.push(`vector ${i}: message ${msg.id} on ${msg.threadId}`);
    }
    expect(bad).toEqual([]);
  });
});

describe("draft.5 (§5.0 INV-MSG, INV-TURN): a second terminal for a closed turn parks, the paused refresh excepted", () => {
  type E = Record<string, unknown>;
  const fold = (evs: E[]) => {
    const r = new Reducer();
    for (const e of evs) r.push(AgEvent.parse(e));
    return r;
  };
  const start = (seq: number): E => ({ type: "turn.start", seq, threadId: "th", turnId: "T" });
  const ask = (askId: string, seq: number): E => ({ type: "hitl.ask", seq, turnId: "T", askId, kind: "approval" });
  const asks = (id: string) => [{ askId: id, kind: "approval" }];
  const U1 = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
  // Each first/second terminal, named by the outcome type it records.
  const TERMINALS: Array<{ name: string; recorded: string; ev: (seq: number) => E }> = [
    { name: "turn.done success", recorded: "success", ev: (seq) => ({ type: "turn.done", seq, turnId: "T", outcome: { type: "success" }, finishReason: "stop", usage: U1 }) },
    { name: "turn.done paused", recorded: "paused", ev: (seq) => ({ type: "turn.done", seq, turnId: "T", outcome: { type: "paused", asks: asks("a") }, finishReason: "paused" }) },
    { name: "turn.done outcome error", recorded: "error", ev: (seq) => ({ type: "turn.done", seq, turnId: "T", outcome: { type: "error", message: "first" }, finishReason: "other" }) },
    { name: "turn.done outcome rejected", recorded: "rejected", ev: (seq) => ({ type: "turn.done", seq, turnId: "T", outcome: { type: "rejected" }, finishReason: "rejected" }) },
    { name: "turn.error", recorded: "error", ev: (seq) => ({ type: "turn.error", seq, turnId: "T", message: "boom", code: "E1", usage: U1 }) },
    { name: "turn.abort", recorded: "aborted", ev: (seq) => ({ type: "turn.abort", seq, turnId: "T", reason: "cancelled" }) },
  ];
  const pairs = TERMINALS.flatMap((x) => TERMINALS.map((y) => ({ x, y }))).filter(({ x, y }) => !(x.recorded === "paused" && y.recorded === "paused"));

  it("(v-h) a second terminal of another outcome type parks, and the fold equals the fold before it", () => {
    const rows = pairs.filter(({ x, y }) => x.recorded !== y.recorded);
    expect(rows.length).toBe(28);
    for (const { x, y } of rows) {
      const prefix = [start(0), x.ev(1)];
      const r = fold([...prefix, y.ev(2)]);
      expect(r.needsResync, `${x.name} then ${y.name}`).toBe(true);
      expect(r.result(), `${x.name} then ${y.name}`).toEqual(fold(prefix).result());
    }
  });

  it("(v-i) a same-type re-close parks within one invoke, across a seq-0 restart, and after a re-sent turn.start; the first terminal's fields stay", () => {
    const rows = pairs.filter(({ x, y }) => x.recorded === y.recorded);
    expect(rows.length).toBe(7);
    for (const { x, y } of rows) {
      for (const [label, prefix, tail] of [
        ["one invoke", [start(0), x.ev(1)], [y.ev(2)]],
        ["seq-0 restart", [start(0), x.ev(1)], [y.ev(0)]],
        ["re-sent turn.start", [start(0), x.ev(1), start(0)], [y.ev(1)]],
      ] as Array<[string, E[], E[]]>) {
        const r = fold([...prefix, ...tail]);
        expect(r.needsResync, `${x.name} then ${y.name}, ${label}`).toBe(true);
        expect(r.result(), `${x.name} then ${y.name}, ${label}`).toEqual(fold(prefix).result());
      }
    }
    // The first terminal's usage and error message are the ones recorded.
    const t = fold([start(0), TERMINALS[4]!.ev(1), { type: "turn.error", seq: 2, turnId: "T", message: "second", usage: { inputTokens: 9, outputTokens: 9, totalTokens: 18 } }]).result().turns[0]!;
    expect(t.outcome).toEqual({ type: "error", message: "boom", code: "E1" });
    expect(t.usage).toEqual(U1);
  });

  it("(v-j) a paused re-close with no turn.start since the terminal parks, and the recorded asks stay", () => {
    const paused = (seq: number, id: string): E => ({ type: "turn.done", seq, turnId: "T", outcome: { type: "paused", asks: asks(id) }, finishReason: "paused" });
    const r = fold([start(0), paused(1, "a"), paused(2, "b")]);
    expect(r.needsResync).toBe(true);
    expect(r.result().turns[0]!.outcome).toEqual({ type: "paused", asks: asks("a") });
    // Across a seq-0 restart without a turn.start, likewise.
    const r2 = fold([start(0), paused(1, "a"), paused(0, "b")]);
    expect(r2.needsResync).toBe(true);
    expect(r2.result().turns[0]!.outcome).toEqual({ type: "paused", asks: asks("a") });
  });

  it("(v-g) the paused refresh: a re-sent turn.start plus turn.done{paused} replaces outcome and asks, keeps omitted fields, one record, no park", () => {
    const r = fold([
      start(0), ask("a1", 1), { type: "turn.done", seq: 2, turnId: "T", outcome: { type: "paused", asks: asks("a1") }, finishReason: "paused", usage: U1 },
      start(0), ask("a2", 1), { type: "turn.done", seq: 2, turnId: "T", outcome: { type: "paused", asks: asks("a2") }, finishReason: "paused" },
    ]);
    expect(r.needsResync).toBe(false);
    const turns = r.result().turns;
    expect(turns).toHaveLength(1);
    expect(turns[0]!.outcome).toEqual({ type: "paused", asks: asks("a2") });
    expect(turns[0]!.asks).toEqual(asks("a2"));
    expect(turns[0]!.usage).toEqual(U1);
    // The refresh consumes its turn.start: a third paused close with no new turn.start parks.
    r.push(AgEvent.parse({ type: "turn.done", seq: 3, turnId: "T", outcome: { type: "paused", asks: asks("a3") }, finishReason: "paused" }));
    expect(r.needsResync).toBe(true);
    expect(r.result().turns[0]!.outcome).toEqual({ type: "paused", asks: asks("a2") });
    // A refresh split by a reconnect: the turn.start before a messages.snapshot
    // (carrying T closed paused) still opens it, since a snapshot folds no terminal.
    const split = fold([
      start(0), { type: "turn.done", seq: 1, turnId: "T", outcome: { type: "paused", asks: asks("a1") }, finishReason: "paused" },
      start(0),
      { type: "messages.snapshot", seq: 1, messages: [], turns: [{ turnId: "T", threadId: "th", outcome: { type: "paused", asks: asks("a1") }, asks: asks("a1") }] },
      ask("a2", 2), { type: "turn.done", seq: 3, turnId: "T", outcome: { type: "paused", asks: asks("a2") }, finishReason: "paused" },
    ]);
    expect(split.needsResync).toBe(false);
    expect(split.result().turns[0]!.outcome).toEqual({ type: "paused", asks: asks("a2") });
    expect(split.result().turns[0]!.asks).toEqual(asks("a2"));
    // A re-sent turn.start opens the refresh only for a turn closed PAUSED.
    const s = fold([start(0), TERMINALS[0]!.ev(1), start(0), { type: "turn.done", seq: 1, turnId: "T", outcome: { type: "paused", asks: asks("x") }, finishReason: "paused" }]);
    expect(s.needsResync).toBe(true);
    expect(s.result().turns[0]!.outcome).toEqual({ type: "success" });
  });

  it("(v-k) a turnId-less turn.error or turn.abort never resolves to a closed turn: with none open it parks and the fold is unchanged", () => {
    for (const tail of [{ type: "turn.error", seq: 2, message: "late" }, { type: "turn.abort", seq: 2 }] as E[]) {
      const prefix = [start(0), TERMINALS[0]!.ev(1)];
      const r = fold([...prefix, tail]);
      expect(r.needsResync, String(tail["type"])).toBe(true);
      expect(r.result(), String(tail["type"])).toEqual(fold(prefix).result());
      expect(r.result().turns[0]!.outcome).toEqual({ type: "success" });
    }
    // With one closed and one open turn it lands on the open one, never the closed one.
    const r = fold([start(0), TERMINALS[0]!.ev(1), { type: "turn.start", seq: 2, threadId: "th", turnId: "U" }, { type: "turn.abort", seq: 3 }]);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.map((t) => [t.turnId, t.outcome?.type])).toEqual([["T", "success"], ["U", "aborted"]]);
  });

  it("(v-l) after a messages.snapshot, closure follows the carried records: a carried closed turn parks a later terminal, a carried open one folds it", () => {
    const paused = { type: "turn.done", seq: 1, turnId: "T", outcome: { type: "paused", asks: asks("a") }, finishReason: "paused" };
    const done = { type: "turn.done", seq: 1, turnId: "T", outcome: { type: "success" }, finishReason: "stop" };
    const closed = fold([start(0), paused, { type: "messages.snapshot", seq: 0, messages: [], turns: [{ turnId: "T", threadId: "th", outcome: { type: "paused", asks: asks("a") } }] }]);
    expect(closed.needsResync).toBe(false);
    closed.push(AgEvent.parse(done));
    expect(closed.needsResync).toBe(true);
    expect(closed.result().turns[0]!.outcome?.type).toBe("paused");
    const open = fold([start(0), paused, { type: "messages.snapshot", seq: 0, messages: [], turns: [{ turnId: "T", threadId: "th" }] }]);
    open.push(AgEvent.parse(done));
    expect(open.needsResync).toBe(false);
    expect(open.result().turns[0]!.outcome).toEqual({ type: "success" });
    // A turns-omitting snapshot keeps every record, and with it every closure.
    const kept = fold([start(0), done, { type: "messages.snapshot", seq: 0, messages: [] }]);
    kept.push(AgEvent.parse({ type: "turn.abort", seq: 1, turnId: "T" }));
    expect(kept.needsResync).toBe(true);
    expect(kept.result().turns[0]!.outcome).toEqual({ type: "success" });
  });

  it("a parked second terminal merges nothing: turn.done's messageMetadata is not written onto the closed turn's message", () => {
    const prefix: E[] = [start(0), { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "T", threadId: "th" }, { type: "message.end", seq: 2, id: "m" }, TERMINALS[0]!.ev(3)];
    const r = fold([...prefix, { type: "turn.done", seq: 4, turnId: "T", messageId: "m", outcome: { type: "success" }, finishReason: "stop", messageMetadata: { late: true } }]);
    expect(r.needsResync).toBe(true);
    expect(r.result()).toEqual(fold(prefix).result());
  });
});

describe("turn.done.messageMetadata replaces the named message's messageMetadata bag whole (SPEC §5 turn.done row, §13.10)", () => {
  type E = Record<string, unknown>;
  const fold = (evs: E[]) => {
    const r = new Reducer();
    for (const e of evs) r.push(AgEvent.parse(e));
    return r;
  };
  const start = (seq: number): E => ({ type: "turn.start", seq, threadId: "th", turnId: "T" });
  const msgStart: E = { type: "message.start", seq: 1, id: "m", role: "assistant", turnId: "T", threadId: "th" };

  it("a message restored holding messageMetadata {a:1} takes turn.done{messageId, messageMetadata:{b:2}} as {b:2}, and its per-key `metadata` is untouched", () => {
    const r = fold([
      { type: "messages.snapshot", seq: 0, messages: [{ id: "m", role: "assistant", content: [], turnId: "T", threadId: "th", messageMetadata: { a: 1 }, metadata: { k: 1 } }], turns: [{ turnId: "T", threadId: "th" }] },
      { type: "message.metadata", seq: 1, messageId: "m", metadata: { j: 2 } },
      { type: "turn.done", seq: 2, turnId: "T", messageId: "m", outcome: { type: "success" }, finishReason: "stop", messageMetadata: { b: 2 } },
    ]);
    expect(r.needsResync).toBe(false);
    const m = r.result().messages.find((x) => x.id === "m")!;
    expect(m.messageMetadata).toEqual({ b: 2 });
    expect(m.metadata).toEqual({ k: 1, j: 2 }); // the message.metadata event merges per key into a different field
  });

  it("the paused refresh replaces the bag too: {a:1} then {b:2} folds to {b:2}, while the turn record keeps the usage the refresh omits", () => {
    const U = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    const paused = (seq: number, id: string, mm: unknown, usage?: unknown): E => ({
      type: "turn.done", seq, turnId: "T", messageId: "m",
      outcome: { type: "paused", asks: [{ askId: id, kind: "approval" }] }, finishReason: "paused", messageMetadata: mm,
      ...(usage !== undefined ? { usage } : {}),
    });
    const r = fold([start(0), msgStart, { type: "message.end", seq: 2, id: "m" }, paused(3, "a1", { a: 1 }, U), start(0), paused(1, "a2", { b: 2 })]);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.find((x) => x.id === "m")!.messageMetadata).toEqual({ b: 2 });
    expect(r.result().turns[0]!.usage).toEqual(U);
  });
});

describe("draft.5: turn.error's retriable is recorded on the error outcome; absent stays absent; the non-terminal error never folds it", () => {
  type E = Record<string, unknown>;
  const fold = (evs: E[]) => {
    const r = new Reducer();
    for (const e of evs) r.push(AgEvent.parse(e));
    return r;
  };
  const start: E = { type: "turn.start", seq: 0, threadId: "th", turnId: "t" };
  it("retriable:false and retriable:true are recorded verbatim beside message and code", () => {
    for (const retriable of [false, true]) {
      const r = fold([start, { type: "turn.error", seq: 1, turnId: "t", message: "m", code: "c", retriable }]);
      expect(r.needsResync).toBe(false);
      expect(r.result().turns[0]!.outcome).toEqual({ type: "error", message: "m", code: "c", retriable });
    }
  });
  it("a turn.error without retriable records no retriable key (never coerced to false)", () => {
    const outcome = fold([start, { type: "turn.error", seq: 1, turnId: "t", message: "m", code: "c" }]).result().turns[0]!.outcome!;
    expect(outcome).toEqual({ type: "error", message: "m", code: "c" });
    expect("retriable" in outcome).toBe(false);
  });
  it("a non-terminal error{retriable:true} before the terminal never folds: the outcome carries only turn.error's own fields", () => {
    const outcome = fold([start, { type: "error", seq: 1, turnId: "t", message: "transient", retriable: true }, { type: "turn.error", seq: 2, turnId: "t", message: "m" }]).result().turns[0]!.outcome!;
    expect(outcome).toEqual({ type: "error", message: "m" });
  });
});

describe("draft.6: an agent.capabilities event carrying memoryScopes lands on the turn record verbatim", () => {
  it("turns[].capabilities.memoryScopes equals the declared list (no reducer change: the existing row folds AgCapabilities whole)", () => {
    const r = new Reducer();
    for (const e of [
      { type: "turn.start", seq: 0, turnId: "t", threadId: "th" },
      { type: "agent.capabilities", seq: 1, turnId: "t", capabilities: { profile: "EXTENDED", memoryScopes: ["user"] } },
    ]) r.push(AgEvent.parse(e));
    expect(r.result().turns[0]!.capabilities).toEqual({ profile: "EXTENDED", memoryScopes: ["user"] });
  });
});

describe("reduce — prompt.blocked carries its reasonRaw companion onto the turn record", () => {
  const block = (reasonRaw?: string) => [
    AgEvent.parse({ type: "turn.start", seq: 0, turnId: "t", threadId: "th" }),
    AgEvent.parse({ type: "prompt.blocked", seq: 1, turnId: "t", reason: "other", ...(reasonRaw !== undefined ? { reasonRaw } : {}) }),
  ];

  it("a present reasonRaw lands verbatim beside reason; an absent one stays absent", () => {
    expect(reduce(block("BLOCKED_REASON_UNSPECIFIED")).result.turns[0]!.promptBlocked).toEqual({ reason: "other", reasonRaw: "BLOCKED_REASON_UNSPECIFIED" });
    expect(reduce(block()).result.turns[0]!.promptBlocked).toEqual({ reason: "other" });
  });

  it("incremental equals batch, and the record type declares the member", () => {
    const events = block("JAILBREAK");
    const r = new Reducer();
    for (const e of events) r.push(e);
    expect(r.result()).toEqual(reduce(events).result);
    expect(AgTurnRecord.parse(r.result().turns[0]).promptBlocked).toEqual({ reason: "other", reasonRaw: "JAILBREAK" });
  });
});

describe("reduce — a memory record carries its write's _meta", () => {
  // value replaces the record whole (its _meta included); a patch replaces _meta
  // only when the write carries one; an undeclared write member is never carried.
  const stream: JsonValue[] = [
    { seq: 0, type: "turn.start", turnId: "t", threadId: "th" },
    { seq: 1, type: "memory.write", turnId: "t", scope: "thread", key: "k", value: { a: 1 }, _meta: { provenance: { source: "user" } }, zzTop: 1 },
    { seq: 2, type: "memory.write", turnId: "t", scope: "thread", key: "k", patch: [{ op: "replace", path: "/a", value: 2 }] },
    { seq: 3, type: "memory.write", turnId: "t", scope: "thread", key: "k", patch: [{ op: "replace", path: "/a", value: 3 }], _meta: { x: 1 } },
    { seq: 4, type: "memory.write", turnId: "t", scope: "thread", key: "k", value: { a: 4 } },
    { seq: 5, type: "turn.done", turnId: "t", outcome: { type: "success" }, finishReason: "stop" },
  ];
  const events = ingestAgEvents(stream);

  it("value sets _meta, a patch without one keeps it, a patch with one replaces it whole, a later value clears it", () => {
    expect(events).toHaveLength(stream.length);
    const r = new Reducer();
    const after: unknown[] = [];
    for (const e of events) { r.push(e); after.push(structuredClone(r.result().memory)); }
    expect(after[1]).toEqual([{ scope: "thread", key: "k", value: { a: 1 }, turnId: "t", _meta: { provenance: { source: "user" } } }]);
    expect(after[2]).toEqual([{ scope: "thread", key: "k", value: { a: 2 }, turnId: "t", _meta: { provenance: { source: "user" } } }]);
    expect(after[3]).toEqual([{ scope: "thread", key: "k", value: { a: 3 }, turnId: "t", _meta: { x: 1 } }]);
    expect(after[4]).toEqual([{ scope: "thread", key: "k", value: { a: 4 }, turnId: "t" }]);
    expect(JSON.stringify(r.result())).not.toContain("zzTop");
    expect(r.needsResync).toBe(false);
  });

  it("incremental equals batch, and the persistable projection keeps _meta", () => {
    const r = new Reducer();
    for (const e of events.slice(0, 4)) r.push(e);
    expect(reduce(events.slice(0, 4)).result).toEqual(r.result());
    expect(toPersistable(r.result()).memory).toEqual([{ scope: "thread", key: "k", value: { a: 3 }, turnId: "t", _meta: { x: 1 } }]);
  });
});

describe("§2.2 errorText scoping, consumer side: outcome is authoritative, and no event is rejected for the producer rule", () => {
  const opened = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "tool.start", seq: 2, toolCallId: "c1", name: "lookup", turnId: "t1" },
  ] as JsonValue[];
  const resultOf = (r: AgReduceResult) => r.messages.flatMap((m) => m.content).find((b) => b.type === "tool-result") as Record<string, unknown> | undefined;

  it("a final tool.done with outcome error and no errorText folds to an error result, never a success", () => {
    const events = ingestAgEvents([...opened, { type: "tool.done", seq: 3, toolCallId: "c1", content: [{ type: "data", name: "response", data: { error: { code: "E" } } }], outcome: "error", isError: true, turnId: "t1" }]);
    expect(events.map((e) => e.type)).toEqual(["turn.start", "message.start", "tool.start", "tool.done"]);
    const { result, needsResync } = reduce(events);
    expect(needsResync).toBe(false);
    const block = resultOf(result);
    expect(block?.["outcome"]).toBe("error");
    expect(block?.["isError"]).toBe(true);
    expect("errorText" in (block ?? {})).toBe(false);
  });

  for (const outcome of ["ok", "denied"] as const) {
    it(`a tool.done with outcome ${outcome} that carries errorText parses, ingests and folds with no park or drop, errorText kept`, () => {
      const done = { type: "tool.done", seq: 3, toolCallId: "c1", content: [{ type: "text", text: "fine" }], outcome, errorText: "x", turnId: "t1" };
      expect(AgEvent.safeParse(done).success).toBe(true);
      const events = ingestAgEvents([...opened, done]);
      expect(events.map((e) => e.type)).toEqual(["turn.start", "message.start", "tool.start", "tool.done"]);
      const { result, needsResync } = reduce(events);
      expect(needsResync).toBe(false);
      expect(resultOf(result)).toMatchObject({ outcome, errorText: "x" });
      const r = new Reducer();
      for (const e of events) r.push(e);
      expect(r.needsResync).toBe(false);
      expect(r.result()).toEqual(result);
    });
  }
});

describe("INV-MSG: taskState alone never closes a turn, and removing a sealed message un-seals it", () => {
  const E = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    { type: "message.end", seq: 2, id: "m1" },
  ] as AgEvent[];
  const m2 = { type: "message.start", seq: 4, id: "m2", role: "assistant", turnId: "t1", threadId: "th1" } as AgEvent;

  it("a snapshot whose turn record carries taskState and no outcome leaves the turn open: a later message.start folds", () => {
    const folded = reduce(E).result;
    for (const taskState of ["completed", "failed", "canceled"]) {
      const snap = { type: "messages.snapshot", seq: 3, messages: folded.messages, turns: [{ turnId: "t1", threadId: "th1", taskState }] } as AgEvent;
      const r = new Reducer();
      for (const e of [...E, snap, m2]) r.push(e);
      expect(r.needsResync, taskState).toBe(false);
      expect(r.result().turns).toEqual([{ turnId: "t1", threadId: "th1", taskState }]);
      expect(r.result().messages.find((m) => m.id === "m2")?.turnId, taskState).toBe("t1");
    }
  });

  it("control: the same snapshot whose record also carries an outcome closes the turn, and the message.start parks", () => {
    const folded = reduce(E).result;
    const snap = { type: "messages.snapshot", seq: 3, messages: folded.messages, turns: [{ turnId: "t1", threadId: "th1", taskState: "completed", outcome: { type: "success" } }] } as AgEvent;
    const r = new Reducer();
    for (const e of [...E, snap, m2]) r.push(e);
    expect(r.needsResync).toBe(true);
  });

  const sealedThenReopened = (remove: boolean): Reducer => {
    const r = new Reducer();
    r.push({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    r.push({ type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    r.push({ type: "text.start", seq: 2, id: "x1", turnId: "t1" });
    r.push({ type: "text.delta", seq: 3, id: "x1", delta: "old" });
    r.push({ type: "text.end", seq: 4, id: "x1" });
    r.push({ type: "message.end", seq: 5, id: "m1" });
    if (remove) r.push({ type: "message.remove", seq: 6, id: "m1", turnId: "t1" });
    r.push({ type: "message.start", seq: 7, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    r.push({ type: "text.start", seq: 8, id: "x2", turnId: "t1" });
    r.push({ type: "text.delta", seq: 9, id: "x2", delta: "new" });
    return r;
  };

  it("a sealed message that is removed is un-sealed: its id re-opens and takes new blocks", () => {
    const r = sealedThenReopened(true);
    expect(r.needsResync).toBe(false);
    const msgs = r.result().messages;
    expect(msgs.map((m) => m.id)).toEqual(["m1"]);
    expect(msgs[0]!.content).toEqual([expect.objectContaining({ type: "text", text: "new" })]);
  });

  it("control: without the remove, a block for the re-started sealed id parks", () => {
    expect(sealedThenReopened(false).needsResync).toBe(true);
  });
});

describe("§5 fold rows at N≥2 and the members each row lands", () => {
  const fold = (evs: unknown[]) => { const r = new Reducer(); for (const e of evs) r.push(e as AgEvent); return r; };
  const open = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
  ];
  const blockOf = (r: Reducer, type: string) => r.result().messages.flatMap((m) => m.content).find((b) => b.type === type) as Record<string, unknown> | undefined;

  it("a stream that starts at seq 5 on a fresh reducer folds (no earlier seq to gap from); after a seq-0 event the same jump parks", () => {
    const tail = [
      { type: "turn.start", seq: 5, threadId: "th1", turnId: "t1" },
      { type: "message.start", seq: 6, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    ];
    const fresh = fold(tail);
    expect(fresh.needsResync).toBe(false);
    expect(fresh.result().messages.map((m) => m.id)).toEqual(["m1"]);
    expect(fold([{ type: "turn.start", seq: 0, threadId: "th0", turnId: "t0" }, ...tail]).needsResync).toBe(true);
  });

  it("the event types that are gone: no schema takes them, and in an old stream each is an ignored event that keeps its seq slot", () => {
    const gone = [
      { type: "ui.call", surfaceId: "s1", callId: "c1", method: "m", args: { a: 1 }, wantResponse: true },
      { type: "ui.result", surfaceId: "s1", callId: "c1", value: { ok: true } },
      { type: "ui.action-result", surfaceId: "s1", actionId: "a1", value: 1 },
      { type: "ui.widget.result", surfaceId: "s1", callId: "c1", result: "done" },
      { type: "ui.display-mode", mode: "fullscreen", surfaceId: "s1" },
      { type: "ui.surface.start", surfaceId: "s1", catalogId: "cat" },
      { type: "ui.surface.update", surfaceId: "s1", components: [{ id: "c" }] },
      { type: "ui.surface.end", surfaceId: "s1" },
      { type: "ui.data-model", surfaceId: "s1", path: "/a", value: 2 },
      { type: "host.context", theme: { mode: "dark" } },
      { type: "reasoning.opaque.delta", id: "r1", delta: "frag" },
    ];
    expect(gone).toHaveLength(11);
    for (const ev of gone) expect(AgEvent.safeParse({ ...ev, seq: 2 }).success, ev.type).toBe(false);
    const reasoning = [...open, { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1" }];
    const last = { type: "reasoning.opaque", id: "r1", kind: "signature", value: "whole" };
    const rejected: unknown[] = [];
    const read = (events: object[]): Reducer => fold(ingestAgEvents(events as JsonValue[], { onReject: (reject) => rejected.push(reject) }));
    const r = read([...reasoning, ...gone.map((ev, i) => ({ ...ev, seq: 3 + i })), { ...last, seq: 14 }]);
    expect(r.needsResync).toBe(false);
    expect(rejected).toEqual([]);
    // Only the value of `reasoning.opaque` counts, no fragment before it.
    expect(r.result()).toEqual(read([...reasoning, { ...last, seq: 3 }]).result());
    expect(blockOf(r, "reasoning")).toMatchObject({ opaque: { value: "whole" } });
  });

  it("tool.start lands title, toolMetadata, uiVisibility and serverName on the tool-call block; tool.args.assembled sets title and toolMetadata when present", () => {
    const r = fold([...open,
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "lookup", turnId: "t1", title: "Look up", toolMetadata: { m: 1 }, uiVisibility: ["model", "app"], serverName: "srv" },
      { type: "tool.start", seq: 3, toolCallId: "c2", name: "fetch", turnId: "t1" },
      { type: "tool.args.assembled", seq: 4, toolCallId: "c2", input: { q: 1 }, title: "Fetch it", toolMetadata: { n: 2 } },
    ]);
    expect(r.needsResync).toBe(false);
    const calls = r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-call") as Array<Record<string, unknown>>;
    expect(calls[0]).toMatchObject({ toolCallId: "c1", title: "Look up", toolMetadata: { m: 1 }, uiVisibility: ["model", "app"], serverName: "srv" });
    expect(calls[1]).toMatchObject({ toolCallId: "c2", input: { q: 1 }, title: "Fetch it", toolMetadata: { n: 2 } });
  });

  it("artifact.start opens the artifact with its extensions; turn.done records taskState on the turn", () => {
    const r = fold([...open,
      { type: "artifact.start", seq: 2, artifactId: "a1", turnId: "t1", threadId: "th1", name: "report", extensions: ["https://example.com/ext/v1"] },
      { type: "message.end", seq: 3, id: "m1" },
      { type: "turn.done", seq: 4, turnId: "t1", outcome: { type: "success" }, finishReason: "stop", taskState: "completed" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.result().artifacts?.[0]).toMatchObject({ artifactId: "a1", turnId: "t1", threadId: "th1", extensions: ["https://example.com/ext/v1"] });
    expect(r.result().turns.find((t) => t.turnId === "t1")?.taskState).toBe("completed");
  });

  it("reasoning.delta merges providerMetadata; reasoning.end merges it by key (a later key replaces, earlier keys stay) and sets provider", () => {
    const r = fold([...open,
      { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1" },
      { type: "reasoning.delta", seq: 3, id: "r1", delta: "think", providerMetadata: { first: { a: 1 }, shared: { b: 1 } } },
      { type: "reasoning.end", seq: 4, id: "r1", provider: "anthropic", providerMetadata: { shared: { b: 2 }, last: { c: 3 } } },
    ]);
    expect(r.needsResync).toBe(false);
    const b = blockOf(r, "reasoning")!;
    expect(b["provider"]).toBe("anthropic");
    expect(b["providerMetadata"]).toEqual({ first: { a: 1 }, shared: { b: 2 }, last: { c: 3 } });
  });

  it("a second reasoning.opaque replaces the first, each on its own block", () => {
    const r = fold([...open,
      { type: "reasoning.start", seq: 2, id: "r1", turnId: "t1" },
      { type: "reasoning.start", seq: 3, id: "r2", turnId: "t1" },
      { type: "reasoning.opaque", seq: 4, id: "r1", kind: "signature", value: "first", provider: "anthropic" },
      { type: "reasoning.opaque", seq: 5, id: "r2", kind: "signature", value: "other", provider: "pydantic" },
      { type: "reasoning.opaque", seq: 6, id: "r1", kind: "signature", value: "second", provider: "anthropic" },
    ]);
    expect(r.needsResync).toBe(false);
    const blocks = r.result().messages.flatMap((m) => m.content).filter((x) => x.type === "reasoning") as Array<{ opaque?: { value: string; provider?: string } }>;
    expect(blocks.map((b) => b.opaque)).toEqual([{ kind: "signature", value: "second", provider: "anthropic" }, { kind: "signature", value: "other", provider: "pydantic" }]);
  });

  it("two guardrail.result events on one turn both land, in order", () => {
    const r = fold([...open,
      { type: "guardrail.result", seq: 2, turnId: "t1", target: "input", passed: true, guardrailName: "pii" },
      { type: "guardrail.result", seq: 3, turnId: "t1", target: "output", passed: false, action: "block", reason: "unsafe" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.find((t) => t.turnId === "t1")?.guardrails).toEqual([
      expect.objectContaining({ target: "input", passed: true, guardrailName: "pii" }),
      expect.objectContaining({ target: "output", passed: false, action: "block", reason: "unsafe" }),
    ]);
  });

  it("a snapshot's memory replaces only thread records: a skill record survives it", () => {
    const r = fold([...open,
      { type: "memory.write", seq: 2, scope: "skill", key: "k", value: { v: 1 } },
      { type: "memory.write", seq: 3, scope: "thread", key: "t", value: { v: 2 } },
      { type: "messages.snapshot", seq: 4, messages: [], memory: [{ scope: "thread", key: "t2", value: { v: 3 } }] },
    ]);
    expect(r.needsResync).toBe(false);
    const mem = r.result().memory ?? [];
    expect(mem.find((m) => m.scope === "skill" && m.key === "k")?.value).toEqual({ v: 1 });
    expect(mem.filter((m) => m.scope === "thread").map((m) => m.key)).toEqual(["t2"]);
  });

  it("removing the middle of three messages keeps the other two, in order, with their blocks", () => {
    const msg = (id: string, seq: number, text: string) => [
      { type: "message.start", seq, id, role: "assistant", turnId: "t1", threadId: "th1" },
      { type: "text.start", seq: seq + 1, id: `x-${id}`, turnId: "t1" },
      { type: "text.delta", seq: seq + 2, id: `x-${id}`, delta: text },
      { type: "text.end", seq: seq + 3, id: `x-${id}` },
      { type: "message.end", seq: seq + 4, id },
    ];
    const r = fold([{ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" }, ...msg("m1", 1, "one"), ...msg("m2", 6, "two"), ...msg("m3", 11, "three"),
      { type: "message.remove", seq: 16, id: "m2", turnId: "t1" }]);
    expect(r.needsResync).toBe(false);
    const msgs = r.result().messages;
    expect(msgs.map((m) => m.id)).toEqual(["m1", "m3"]);
    expect(msgs.map((m) => (m.content[0] as { text?: string }).text)).toEqual(["one", "three"]);
  });
});

describe("a subagent.start for a turn the fold already holds gives it a parentTurnId when it has none (§5 turn-open idempotency, INV-OWNER)", () => {
  const fold = (evs: unknown[]) => { const r = new Reducer(); for (const e of evs) r.push(e as AgEvent); return r; };
  const turnOf = (r: Reducer, id: string) => r.result().turns.find((t) => t.turnId === id);

  it("turn.start{c} then subagent.start{c, parentTurnId p}: c takes p as its parent and keeps its thread", () => {
    const r = fold([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "p" },
      { type: "turn.start", seq: 1, threadId: "th1", turnId: "c" },
      { type: "subagent.start", seq: 2, turnId: "c", parentTurnId: "p" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnOf(r, "c")).toEqual({ turnId: "c", threadId: "th1", parentTurnId: "p" });
    expect(r.result().turns).toHaveLength(2);
  });

  it("a snapshot carrying turn c with no parent, then subagent.start{c, p}: c takes p, and its carried outcome stays (not reopened)", () => {
    const r = fold([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "p" },
      { type: "messages.snapshot", seq: 1, messages: [], turns: [{ turnId: "p", threadId: "th1" }, { turnId: "c", threadId: "th1", outcome: { type: "success" } }] },
      { type: "subagent.start", seq: 2, turnId: "c", parentTurnId: "p" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnOf(r, "c")).toEqual({ turnId: "c", threadId: "th1", parentTurnId: "p", outcome: { type: "success" } });
    r.push({ type: "message.start", seq: 3, id: "m1", role: "assistant", turnId: "c", threadId: "th1" } as AgEvent);
    expect(r.needsResync).toBe(true);
  });

  it("a subagent.start naming a closed turn with no parent gives it the parent and does not reopen it", () => {
    const r = fold([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "p" },
      { type: "turn.start", seq: 1, threadId: "th1", turnId: "c" },
      { type: "turn.done", seq: 2, turnId: "c", outcome: { type: "success" }, finishReason: "stop" },
      { type: "subagent.start", seq: 3, turnId: "c", parentTurnId: "p" },
    ]);
    expect(r.needsResync).toBe(false);
    expect(turnOf(r, "c")).toMatchObject({ turnId: "c", threadId: "th1", parentTurnId: "p", outcome: { type: "success" } });
    r.push({ type: "message.start", seq: 4, id: "m1", role: "assistant", turnId: "c", threadId: "th1" } as AgEvent);
    expect(r.needsResync).toBe(true);
  });
});

describe("fold rows whose landed members had no positive test: tool.done pendingInput, source providerMetadata, keyless memory, memory patch metadata", () => {
  const fold = (evs: unknown[]) => { const r = new Reducer(); for (const e of evs) r.push(e as AgEvent); return r; };
  const open = [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
  ];

  it("a tool.done carrying pendingInput lands it on the tool-result block", () => {
    const r = fold([...open,
      { type: "tool.start", seq: 2, toolCallId: "c1", name: "ask", turnId: "t1" },
      { type: "tool.done", seq: 3, toolCallId: "c1", turnId: "t1", content: [], outcome: "input_required", pendingInput: { requestState: "rs-1", inputKeys: ["city"] } },
    ]);
    expect(r.needsResync).toBe(false);
    const block = r.result().messages.flatMap((m) => m.content).find((b) => b.type === "tool-result") as Record<string, unknown> | undefined;
    expect(block).toMatchObject({ toolCallId: "c1", outcome: "input_required", pendingInput: { requestState: "rs-1", inputKeys: ["city"] } });
  });

  it("a source carrying providerMetadata lands it on the turn's sources[]", () => {
    const r = fold([...open,
      { type: "source", seq: 2, turnId: "t1", sourceId: "s1", source: { url: "https://example.com/a", title: "A" }, chunkIndex: 0, providerMetadata: { google: { score: 0.9 } } },
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.find((t) => t.turnId === "t1")?.sources).toEqual([
      { sourceId: "s1", source: { url: "https://example.com/a", title: "A" }, chunkIndex: 0, providerMetadata: { google: { score: 0.9 } } },
    ]);
  });

  it("keyless memory.write events: two to one scope fold to one record (the later value), keyless writes to two scopes to two", () => {
    const r = fold([...open,
      { type: "memory.write", seq: 2, scope: "user", value: { v: 1 } },
      { type: "memory.write", seq: 3, scope: "user", value: { v: 2 } },
      { type: "memory.write", seq: 4, scope: "agent", value: { v: 3 } },
    ]);
    expect(r.needsResync).toBe(false);
    const mem = r.result().memory ?? [];
    expect(mem.filter((m) => m.scope === "user")).toEqual([expect.objectContaining({ scope: "user", value: { v: 2 } })]);
    expect(mem.filter((m) => m.scope === "agent")).toEqual([expect.objectContaining({ scope: "agent", value: { v: 3 } })]);
    expect(mem).toHaveLength(2);
  });

  it("a memory.write patch without reason or durable keeps the record's; one carrying them replaces them", () => {
    const base = [...open, { type: "memory.write", seq: 2, scope: "user", key: "k", value: { n: 1 }, reason: "first", durable: true }];
    const kept = fold([...base, { type: "memory.write", seq: 3, scope: "user", key: "k", patch: [{ op: "replace", path: "/n", value: 2 }] }]);
    expect(kept.needsResync).toBe(false);
    expect(kept.result().memory?.find((m) => m.key === "k")).toMatchObject({ value: { n: 2 }, reason: "first", durable: true });
    const replaced = fold([...base, { type: "memory.write", seq: 3, scope: "user", key: "k", patch: [{ op: "replace", path: "/n", value: 3 }], reason: "second", durable: false }]);
    expect(replaced.needsResync).toBe(false);
    expect(replaced.result().memory?.find((m) => m.key === "k")).toMatchObject({ value: { n: 3 }, reason: "second", durable: false });
  });
});

describe("memory records a snapshot cannot seed, and the keyless record's key", () => {
  const fold = (evs: unknown[]) => { const r = new Reducer(); for (const e of evs) r.push(e as AgEvent); return r; };

  it("a fresh reducer given a snapshot whose memory holds a user record and a thread record folds the thread record only", () => {
    const r = fold([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "messages.snapshot", seq: 1, messages: [], memory: [{ scope: "user", key: "u", value: { v: 1 } }, { scope: "thread", key: "t", value: { v: 2 } }] },
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.result().memory).toEqual([expect.objectContaining({ scope: "thread", key: "t", value: { v: 2 } })]);
  });

  it("a write with key \"\" and a keyless write to the same scope land on one record", () => {
    const r = fold([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "memory.write", seq: 1, scope: "user", key: "", value: { v: 1 } },
      { type: "memory.write", seq: 2, scope: "user", value: { v: 2 } },
    ]);
    expect(r.needsResync).toBe(false);
    expect((r.result().memory ?? []).filter((m) => m.scope === "user").map((m) => m.value)).toEqual([{ v: 2 }]);
  });
});

describe("reduce — an own __proto__ member is omitted at every depth of every folded event (§13.7)", () => {
  const T = "turn_x";
  const M = "msg_turn_x";
  const stream = (): AgEvent[] =>
    JSON.parse(
      JSON.stringify([
        { type: "turn.start", seq: 0, turnId: T, threadId: "t" },
        { type: "message.start", seq: 1, id: M, turnId: T, threadId: "t", role: "assistant" },
        { type: "tool.start", seq: 2, turnId: T, toolCallId: "c1", name: "echo", index: 0 },
        { type: "tool.args.delta", seq: 3, toolCallId: "c1", delta: '{"text":"hi"}' },
        { type: "tool.args.assembled", seq: 4, toolCallId: "c1", input: { text: "hi", nested: { deep: [{ k: 1 }] } } },
        { type: "tool.done", seq: 5, turnId: T, toolCallId: "c1", content: [{ type: "text", text: "echo: hi" }], outcome: "ok" },
        { type: "text.start", seq: 6, id: "text:0", messageId: M, turnId: T, providerMetadata: { v: { sig: "s", inner: { a: [1, { b: 2 }] } } } },
        { type: "text.delta", seq: 7, id: "text:0", messageId: M, delta: "Done.", turnId: T },
        { type: "text.end", seq: 8, id: "text:0", messageId: M, turnId: T },
        { type: "message.end", seq: 9, id: M },
        { type: "state.delta", seq: 10, patch: { cfg: { a: 1, list: [{ x: 1 }] }, n: 2 } },
        { type: "state.delta", seq: 11, patch: [{ op: "add", path: "/cfg/b", value: { c: 3 } }] },
        { type: "memory.write", seq: 12, scope: "user", key: "k", value: { pref: { tone: "short" } } },
        {
          type: "turn.done",
          seq: 13,
          turnId: T,
          outcome: { type: "success" },
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, cumulative: false },
        },
      ]),
    ) as AgEvent[];

  /** Plants `extra` members (defined, never assigned) on every object node below the event's top level. */
  const plant = (v: unknown, extra: Record<string, unknown>, top = true): unknown => {
    if (Array.isArray(v)) return v.map((x) => plant(x, extra, false));
    if (v === null || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = plant(x, extra, false);
    if (!top) {
      for (const [k, x] of Object.entries(extra)) {
        Object.defineProperty(out, k, { value: structuredClone(x), enumerable: true, writable: true, configurable: true });
      }
    }
    return out;
  };

  /** Every own `__proto__` and every object whose prototype is not the ordinary one, by path. */
  const offenders = (v: unknown, path = "$"): string[] => {
    if (v === null || typeof v !== "object") return [];
    const out: string[] = [];
    const want = Array.isArray(v) ? Array.prototype : Object.prototype;
    if (Object.getPrototypeOf(v) !== want) out.push(`${path} prototype`);
    if (Object.hasOwn(v, "__proto__")) out.push(`${path}.__proto__`);
    for (const k of Object.keys(v)) out.push(...offenders((v as Record<string, unknown>)[k], `${path}.${k}`));
    return out;
  };

  const SIB = "zzPlanted";
  const legs: Array<[string, unknown]> = [
    ["object", { polluted: true }],
    ["null", null],
    ["array", [{ polluted: true }]],
    ["primitive", "s"],
  ];
  const accessorLive = (() => {
    const o: Record<string, unknown> = {};
    try {
      o["__proto__"] = { marker: 1 };
    } catch {
      return false;
    }
    return (o as { marker?: unknown }).marker === 1;
  })();

  for (const [leg, value] of legs) {
    it(`value leg ${leg}: the folded result holds no own __proto__ at any depth, every object is ordinary, and it equals the unplanted fold`, () => {
      const control = stream().map((e) => plant(e, { [SIB]: 1 })) as AgEvent[];
      const planted = stream().map((e) => plant(e, { ["__proto__"]: value, [SIB]: 1 })) as AgEvent[];
      const before = JSON.stringify(planted);
      // non-vacuity: the planted stream holds the member as own data (JSON text shows it)
      expect((before.match(/"__proto__":/g) ?? []).length).toBeGreaterThan(10);
      expect(JSON.stringify(control)).not.toContain('"__proto__"');
      const want = reduce(control);
      const got = reduce(planted);
      expect(offenders(got.result)).toEqual([]);
      expect(JSON.stringify(got.result)).toBe(JSON.stringify(want.result));
      expect(got.needsResync).toBe(want.needsResync);
      // non-vacuity: the sibling planted beside the member is carried in both runs
      expect(JSON.stringify(got.result)).toContain(SIB);
      // the fold mutated no pushed event
      expect(JSON.stringify(planted)).toBe(before);
      expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    });
  }

  it("batch == incremental and decoded == undecoded for a planted stream", () => {
    const planted = stream().map((e) => plant(e, { ["__proto__"]: { polluted: true }, [SIB]: 1 })) as AgEvent[];
    const batch = reduce(planted).result;
    const acc = new Reducer();
    for (const e of planted) acc.push(e);
    expect(JSON.stringify(acc.result())).toBe(JSON.stringify(batch));
    const decoded = ingestAgEvents(JSON.parse(JSON.stringify(planted)) as JsonValue[]);
    expect(decoded).toHaveLength(planted.length);
    expect(JSON.stringify(reduce(decoded).result)).toBe(JSON.stringify(batch));
  });

  it("the runtime check: where the __proto__ accessor is live, an assigned plant would have moved a prototype, and the fold's did not", () => {
    const planted = stream().map((e) => plant(e, { ["__proto__"]: { marker: 1 } })) as AgEvent[];
    expect(JSON.stringify(planted)).toContain('"__proto__":{"marker":1}');
    const { result } = reduce(planted);
    if (accessorLive) {
      // An assigning copy of a planted node selects its prototype on this runtime.
      const assigned = Object.assign({}, JSON.parse('{"__proto__":{"marker":1}}') as object);
      expect((assigned as { marker?: unknown }).marker).toBe(1);
    }
    const walk = (v: unknown): void => {
      if (v === null || typeof v !== "object") return;
      expect((v as { marker?: unknown }).marker).toBeUndefined();
      for (const k of Object.keys(v)) walk((v as Record<string, unknown>)[k]);
    };
    walk(result);
    expect(offenders(result)).toEqual([]);
  });

  it("an event structuredClone cannot copy is folded less the member, and the host's event is not mutated", () => {
    const fn = () => 1;
    const ev = { type: "state.delta", seq: 0, patch: JSON.parse('{"__proto__":{"polluted":true},"k":{"__proto__":1,"j":2}}'), hook: fn } as unknown as AgEvent;
    const acc = new Reducer();
    expect(() => acc.push(ev)).not.toThrow();
    const state = acc.result().state as Record<string, unknown>;
    expect(offenders(state)).toEqual([]);
    expect(state).toEqual({ k: { j: 2 } });
    const patch = (ev as unknown as { patch: Record<string, unknown> }).patch;
    expect(Object.hasOwn(patch, "__proto__")).toBe(true);
    expect(Object.hasOwn(patch["k"] as object, "__proto__")).toBe(true);
    expect((ev as unknown as { hook: unknown }).hook).toBe(fn);
  });

  it("an uncloneable event whose getter throws does not throw out of push()", () => {
    const ev = { type: "turn.start", seq: 0, turnId: T, hook: () => 1 } as Record<string, unknown>;
    Object.defineProperty(ev, "boom", { enumerable: true, get: () => { throw new Error("getter"); } });
    const acc = new Reducer();
    expect(() => acc.push(ev as unknown as AgEvent)).not.toThrow();
    expect(() => acc.result()).not.toThrow();
  });

  const seeded = (patch: JsonValue): AgEvent[] => [
    { type: "state.delta", seq: 0, patch: { k: 1 } } as AgEvent,
    { type: "state.delta", seq: 1, patch } as AgEvent,
  ];
  const memSeeded = (patch: JsonValue): AgEvent[] => [
    { type: "memory.write", seq: 0, scope: "user", key: "m", value: { k: 1 } } as AgEvent,
    { type: "memory.write", seq: 1, scope: "user", key: "m", patch } as AgEvent,
  ];

  const resyncLegs: Array<[string, JsonValue]> = [
    ["a path token named __proto__", [{ op: "add", path: "/__proto__/x", value: 1 }]],
    ["a from token named __proto__", [{ op: "copy", from: "/__proto__", path: "/x" }]],
    ["replace /toString", [{ op: "replace", path: "/toString", value: 1 }]],
    ["remove /constructor", [{ op: "remove", path: "/constructor" }]],
    ["move from /hasOwnProperty", [{ op: "move", from: "/hasOwnProperty", path: "/h" }]],
  ];
  for (const [name, patch] of resyncLegs) {
    it(`state.delta ${name} resyncs, leaves the state unchanged, and result() returns`, () => {
      const out = reduce(seeded(patch));
      expect(out.needsResync).toBe(true);
      expect(out.result.state).toEqual({ k: 1 });
      const acc = new Reducer();
      for (const e of seeded(patch)) acc.push(e);
      expect(() => acc.result()).not.toThrow();
    });
    it(`memory.write ${name} resyncs, leaves the record unchanged, and result() returns`, () => {
      const out = reduce(memSeeded(patch));
      expect(out.needsResync).toBe(true);
      expect(out.result.memory[0]?.value).toEqual({ k: 1 });
      const acc = new Reducer();
      for (const e of memSeeded(patch)) acc.push(e);
      expect(() => acc.result()).not.toThrow();
    });
  }

  it("add /toString applies as an own member and does not resync (control)", () => {
    const patch: JsonValue = [{ op: "add", path: "/toString", value: "s" }];
    const s = reduce(seeded(patch));
    expect(s.needsResync).toBe(false);
    expect(s.result.state).toEqual({ k: 1, toString: "s" });
    const m = reduce(memSeeded(patch));
    expect(m.needsResync).toBe(false);
    expect(m.result.memory[0]?.value).toEqual({ k: 1, toString: "s" });
  });
});

describe("reduce — an own __proto__ member is omitted however deep it sits", () => {
  /** A merge patch nested `d` objects deep whose innermost object holds the member beside a sibling. */
  const nested = (d: number): JsonValue => JSON.parse('{"k":'.repeat(d - 1) + '{"__proto__":{"polluted":true},"s":1}' + "}".repeat(d - 1)) as JsonValue;
  /** The depth of the first own __proto__ member, by an iterative walk; -1 when none. */
  const ownProtoDepth = (v: unknown): number => {
    const stack: Array<[unknown, number]> = [[v, 0]];
    while (stack.length > 0) {
      const [x, d] = stack.pop()!;
      if (x === null || typeof x !== "object") continue;
      if (Object.hasOwn(x, "__proto__")) return d;
      for (const k of Object.keys(x)) stack.push([(x as Record<string, unknown>)[k], d + 1]);
    }
    return -1;
  };
  const innermost = (v: unknown): unknown => {
    let x = v;
    while (x !== null && typeof x === "object" && Object.hasOwn(x, "k")) x = (x as Record<string, unknown>)["k"];
    return x;
  };

  for (const d of [513, 520, 600]) {
    it(`a state.delta with the member at depth ${d}: the folded state holds none, and keeps its sibling`, () => {
      const ev = { type: "state.delta", seq: 0, patch: nested(d) } as unknown as AgEvent;
      expect(ownProtoDepth(ev)).toBe(d); // non-vacuity: the pushed event holds it
      const r = new Reducer();
      r.push(ev);
      const state = r.result().state;
      expect(ownProtoDepth(state)).toBe(-1);
      expect(innermost(state)).toEqual({ s: 1 });
    });

    it(`an event structuredClone cannot copy, with the member at depth ${d}: folded less the member, the host's event unchanged`, () => {
      const ev = { type: "state.delta", seq: 0, patch: nested(d), hook: () => 1 } as unknown as AgEvent;
      const r = new Reducer();
      r.push(ev);
      const state = r.result().state;
      expect(ownProtoDepth(state)).toBe(-1);
      expect(innermost(state)).toEqual({ s: 1 });
      expect(ownProtoDepth(ev)).toBe(d);
    });
  }

  it("a value with a cycle is copied as a cycle, without the member, and the original is unchanged", () => {
    const node = JSON.parse('{"__proto__":{"polluted":true},"s":1}') as Record<string, unknown>;
    node["self"] = node;
    const v = { a: node, b: node, hook: () => 1 };
    const copy = withoutOwnProtoMember(v);
    expect(copy).not.toBe(v);
    expect(Object.hasOwn(copy.a, "__proto__")).toBe(false);
    expect(copy.a).toBe(copy.b);
    expect((copy.a as Record<string, unknown>)["self"]).toBe(copy.a);
    expect(copy.hook).toBe(v.hook);
    expect(Object.hasOwn(node, "__proto__")).toBe(true);
  });
});

describe("reduce — an empty JSON Patch applies no operation", () => {
  it("[] as the first state event does not resync and the state stays absent", () => {
    const out = reduce([{ type: "state.delta", seq: 0, patch: [] }]);
    expect(out.needsResync).toBe(false);
    expect("state" in out.result).toBe(false);
  });
  it("a memory.write [] against an unseeded record does not resync and seeds no record", () => {
    const out = reduce([{ type: "memory.write", seq: 0, scope: "user", key: "k", patch: [] }]);
    expect(out.needsResync).toBe(false);
    expect(out.result.memory).toEqual([]);
  });
  it("a non-empty patch against an absent working copy still resyncs (control)", () => {
    expect(reduce([{ type: "state.delta", seq: 0, patch: [{ op: "add", path: "/k", value: 1 }] }]).needsResync).toBe(true);
    expect(reduce([{ type: "memory.write", seq: 0, scope: "user", key: "k", patch: [{ op: "add", path: "/k", value: 1 }] }]).needsResync).toBe(true);
  });
  it("[] against a seeded state applies and keeps it (control)", () => {
    const out = reduce([
      { type: "state.delta", seq: 0, patch: { k: 1 } },
      { type: "state.delta", seq: 1, patch: [] },
    ]);
    expect(out.needsResync).toBe(false);
    expect(out.result.state).toEqual({ k: 1 });
  });
});

describe("tool.done adoption: a message with no turnId has no turn open to adoption, whatever the turns are named", () => {
  const fold = (evs: unknown[]): Reducer => {
    const r = new Reducer();
    for (const e of evs) r.push(AgEvent.parse(e));
    return r;
  };
  const leg = (turnId: string) => [
    { type: "turn.start", seq: 0, turnId, threadId: "T" },
    { type: "messages.snapshot", seq: 1, messages: [{ id: "M", role: "assistant", content: [] }] },
    { type: "tool.done", seq: 2, toolCallId: "c1", messageId: "M", outcome: "ok", content: [{ type: "text", text: "r" }] },
  ];

  it("a turn literally named unknown-turn does not make a turnId-less snapshot message attachable: the adoption parks and M stays empty", () => {
    const r = fold(leg("unknown-turn"));
    expect(r.needsResync).toBe(true);
    expect(r.result().messages.find((m) => m.id === "M")?.content).toEqual([]);
  });

  it("the same stream with an ordinarily named turn parks too (control)", () => {
    const r = fold(leg("T1"));
    expect(r.needsResync).toBe(true);
    expect(r.result().messages.find((m) => m.id === "M")?.content).toEqual([]);
  });

  it("a message that names its open turn is still attachable (control)", () => {
    const r = fold([
      { type: "turn.start", seq: 0, turnId: "unknown-turn", threadId: "T" },
      { type: "messages.snapshot", seq: 1, messages: [{ id: "M", role: "assistant", content: [], turnId: "unknown-turn", threadId: "T" }], turns: [{ turnId: "unknown-turn", threadId: "T" }] },
      { type: "tool.done", seq: 2, toolCallId: "c1", messageId: "M", outcome: "ok", content: [{ type: "text", text: "r" }] },
    ]);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages.find((m) => m.id === "M")?.content).toEqual([expect.objectContaining({ type: "tool-result", toolCallId: "c1" })]);
  });
});

describe("fold rules (rc.1): a repeated message id, a more:true after the final, a nested turn's thread, the sole open turn", () => {
  const fold = (evs: unknown[]): Reducer => {
    const r = new Reducer();
    for (const e of evs) r.push(AgEvent.parse(e));
    return r;
  };
  const ser = (r: Reducer) => JSON.stringify(r.result());
  const turnOf = (r: Reducer, id: string) => r.result().turns.find((t) => t.turnId === id);
  const open = (seq: number, turnId: string, threadId: string) => ({ type: "turn.start", seq, turnId, threadId });
  const msg = (seq: number, id: string, turnId: string, threadId: string) => ({ type: "message.start", seq, id, turnId, threadId, role: "assistant" });
  const text = (seq: number, id: string, messageId: string, turnId: string, s: string) => [
    { type: "text.start", seq, id, messageId, turnId },
    { type: "text.delta", seq: seq + 1, id, messageId, turnId, delta: s },
    { type: "text.end", seq: seq + 2, id, messageId, turnId },
  ];

  const seqd = (evs: Array<Record<string, unknown>>) => evs.map((e, i) => ({ seq: i, ...e }));
  const sub = (turnId: string, parentTurnId: string) => ({ type: "subagent.start", turnId, parentTurnId });
  const smsg = (id: string, turnId: string, threadId?: string) => ({ id, role: "assistant", content: [], turnId, ...(threadId !== undefined ? { threadId } : {}) });
  const snap = (messages: Array<Record<string, unknown>>, turns?: Array<Record<string, unknown>>) => ({ type: "messages.snapshot", messages, ...(turns !== undefined ? { turns } : {}) });
  const ms = (id: string, turnId: string, threadId: string) => ({ type: "message.start", id, role: "assistant", turnId, threadId });
  const placed = (r: Reducer) => r.result().turns.map((t) => `${t.turnId}@${t.threadId}${t.parentTurnId !== undefined ? `^${t.parentTurnId}` : ""}`);

  describe("a message.start naming an id the fold already holds parks, and the fold is unchanged", () => {
    const base = [open(0, "T", "R"), msg(1, "M", "T", "R"), ...text(2, "b1", "M", "T", "hello"), { type: "message.end", seq: 5, id: "M" }];

    it("a sealed id repeated in the invoke parks; the message keeps its content", () => {
      const before = fold(base);
      const r = fold([...base, msg(6, "M", "T", "R")]);
      expect(r.needsResync).toBe(true);
      expect(ser(r)).toBe(ser(before));
    });

    it("an open id repeated parks", () => {
      const r = fold([open(0, "T", "R"), msg(1, "M", "T", "R"), msg(2, "M", "T", "R")]);
      expect(r.needsResync).toBe(true);
      expect(r.result().messages).toHaveLength(1);
    });

    it("an id a folded messages.snapshot carried parks a live message.start", () => {
      const r = fold([
        { type: "messages.snapshot", seq: 0, messages: [{ id: "M", role: "assistant", content: [{ type: "text", text: "kept" }], turnId: "T", threadId: "R" }], turns: [{ turnId: "T", threadId: "R" }] },
        msg(1, "M", "T", "R"),
      ]);
      expect(r.needsResync).toBe(true);
      expect(r.result().messages[0]?.content).toEqual([expect.objectContaining({ text: "kept" })]);
    });

    it("an id a tool.done adopted parks a later message.start", () => {
      const r = fold([
        open(0, "T", "R"),
        { type: "tool.done", seq: 1, turnId: "T", toolCallId: "c1", messageId: "TM", outcome: "ok", content: [{ type: "text", text: "r" }] },
        msg(2, "TM", "T", "R"),
      ]);
      expect(r.needsResync).toBe(true);
      expect(r.result().messages.find((m) => m.id === "TM")?.role).toBe("tool");
    });

    it("a later invoke (seq restarting at 0) reusing a held id parks: the message set is fold-wide", () => {
      const r = fold([...base, { type: "turn.done", seq: 6, turnId: "T", outcome: { type: "success" }, finishReason: "stop" }, open(0, "T2", "R"), msg(1, "M", "T2", "R")]);
      expect(r.needsResync).toBe(true);
    });

    it("a folded message.remove releases the id", () => {
      const r = fold([...base, { type: "message.remove", seq: 6, id: "M" }, msg(7, "M", "T", "R")]);
      expect(r.needsResync).toBe(false);
      expect(r.result().messages.find((m) => m.id === "M")?.content).toEqual([]);
    });

    it("a snapshot that omits the id releases it", () => {
      const r = fold([...base, { type: "messages.snapshot", seq: 6, messages: [] }, msg(7, "M", "T", "R")]);
      expect(r.needsResync).toBe(false);
    });

    it("a parked repeat registers nothing: the turn it names is not seen opened", () => {
      const r = fold([
        ...base,
        { type: "turn.done", seq: 6, turnId: "T", outcome: { type: "success" }, finishReason: "stop" },
        msg(7, "M", "N", "R2"), // parks: M is held
        { type: "messages.snapshot", seq: 8, messages: [] }, // un-parks, keeps what was seen
        { type: "turn.error", seq: 9, message: "boom" }, // turnId-less: no open turn, so it parks
      ]);
      expect(r.needsResync).toBe(true);
      expect(turnOf(r, "N")).toBeUndefined();
    });

    it("a parked repeat sets no root thread: a later nested turn is held, where a fresh id would have placed it", () => {
      const r = fold(seqd([snap([smsg("M", "T")]), ms("M", "T", "R2"), snap([]), sub("N", "P")]));
      expect(r.needsResync).toBe(false);
      expect(placed(r)).toEqual([]);
      const fresh = fold(seqd([snap([smsg("M", "T")]), ms("M2", "T", "R2"), snap([]), sub("N", "P")]));
      expect(placed(fresh)).toEqual(["N@R2^P"]);
    });

    it("a parked repeat releases no held nested record", () => {
      const r = fold(seqd([sub("N", "P"), snap([smsg("M", "T")]), ms("M", "T", "R2"), snap([])]));
      expect(placed(r)).toEqual([]);
      const fresh = fold(seqd([sub("N", "P"), snap([smsg("M", "T")]), ms("M2", "T", "R2"), snap([])]));
      expect(placed(fresh)).toEqual(["N@R2^P"]);
    });
  });

  describe("a tool.done with more:true after the call's final result parks within its invoke", () => {
    const pre = [open(0, "T", "R"), msg(1, "A", "T", "R"), { type: "tool.start", seq: 2, turnId: "T", toolCallId: "c1", name: "t", messageId: "A", index: 0 }];
    const final = (seq: number) => ({ type: "tool.done", seq, turnId: "T", toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "final" }] });
    const prelim = (seq: number, s: string) => ({ type: "tool.done", seq, turnId: "T", toolCallId: "c1", outcome: "ok", more: true, content: [{ type: "text", text: s }] });
    const results = (r: Reducer) => r.result().messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");

    it("a more:true after the final parks; no second tool-result block is appended", () => {
      const before = fold([...pre, final(3)]);
      const r = fold([...pre, final(3), prelim(4, "late")]);
      expect(r.needsResync).toBe(true);
      expect(ser(r)).toBe(ser(before));
      expect(results(r)).toHaveLength(1);
    });

    it("more:true results before the final fold as one kept-open block", () => {
      const r = fold([...pre, prelim(3, "p1"), prelim(4, "p2"), final(5)]);
      expect(r.needsResync).toBe(false);
      expect(results(r)).toHaveLength(1);
    });

    it("a more:true after a final that closed a kept-open block parks", () => {
      const before = fold([...pre, prelim(3, "p1"), final(4)]);
      const r = fold([...pre, prelim(3, "p1"), final(4), prelim(5, "late")]);
      expect(r.needsResync).toBe(true);
      expect(ser(r)).toBe(ser(before));
    });

    it("a more:true for a call finalized in an EARLIER invoke takes the create path, as before (within-invoke only)", () => {
      const r = fold([...pre, final(3), { type: "message.end", seq: 4, id: "A" }, open(0, "T2", "R"), msg(1, "B", "T2", "R"), { type: "tool.done", seq: 2, turnId: "T2", toolCallId: "c1", outcome: "ok", more: true, content: [{ type: "text", text: "again" }] }]);
      expect(r.needsResync).toBe(false);
      expect(results(r)).toHaveLength(2);
    });

    // A final that lands on no open message adopts a tool message; a snapshot then re-seeds the fold.
    const resnap = [open(0, "T", "R"), { type: "tool.done", turnId: "T", toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "final" }] }, snap([], [{ turnId: "T", threadId: "R" }]), ms("B", "T", "R")];
    const tr = (r: Reducer) => r.result().messages.map((m) => `${m.id}:${m.content.map((b) => (b.type === "tool-result" ? `${b.content.map((c) => (c.type === "text" ? c.text : "")).join("")}${b.preliminary === true ? "*" : ""}` : b.type)).join(",")}`);

    it("a snapshot that drops the finalized call's result lets a more:true for it fold", () => {
      const r = fold(seqd([...resnap, { type: "tool.done", turnId: "T", toolCallId: "c1", outcome: "ok", more: true, content: [{ type: "text", text: "p" }] }]));
      expect(r.needsResync).toBe(false);
      expect(tr(r)).toEqual(["B:p*"]);
    });

    it("a snapshot that drops the finalized call's result lets a second final fold", () => {
      const r = fold(seqd([...resnap, { type: "tool.done", turnId: "T", toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "final2" }] }]));
      expect(r.needsResync).toBe(false);
      expect(tr(r)).toEqual(["B:final2"]);
    });
  });

  describe("a nested turn's thread is its parent's when known, else the fold's root thread; until one is known its record is held", () => {
    it("subagent.start{N} → turn.start{T0,R} → turn.done{N} gives N on R with its outcome", () => {
      const r = fold([
        { type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" },
        open(1, "T0", "R"),
        { type: "turn.done", seq: 2, turnId: "N", outcome: { type: "success" }, finishReason: "stop" },
      ]);
      expect(r.needsResync).toBe(false);
      expect(turnOf(r, "N")).toEqual(expect.objectContaining({ threadId: "R", parentTurnId: "label", outcome: { type: "success" }, finishReason: "stop" }));
    });

    it("a terminal folded while the record is held is kept, and lands once the thread becomes known", () => {
      const held = fold([{ type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" }, { type: "turn.done", seq: 1, turnId: "N", outcome: { type: "success" }, finishReason: "stop" }]);
      expect(held.needsResync).toBe(false);
      expect(turnOf(held, "N")).toBeUndefined(); // held: result() omits it
      const r = fold([
        { type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" },
        { type: "turn.done", seq: 1, turnId: "N", outcome: { type: "success" }, finishReason: "stop" },
        open(2, "T0", "R"),
      ]);
      expect(turnOf(r, "N")).toEqual(expect.objectContaining({ threadId: "R", outcome: { type: "success" }, finishReason: "stop" }));
    });

    it("a turns-carrying messages.snapshot that omits the held nested turn discards its record", () => {
      const r = fold([
        { type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" },
        { type: "turn.done", seq: 1, turnId: "N", outcome: { type: "success" }, finishReason: "stop" },
        { type: "messages.snapshot", seq: 2, messages: [], turns: [{ turnId: "T0", threadId: "R" }] },
        open(3, "T1", "R"),
        { type: "turn.done", seq: 4, turnId: "N", outcome: { type: "success" }, finishReason: "stop" }, // N is no longer seen opened
      ]);
      expect(turnOf(r, "N")).toBeUndefined();
    });

    it("a root thread a turns-less snapshot's messages carry releases a held nested record", () => {
      const r = fold([
        { type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" },
        { type: "messages.snapshot", seq: 1, messages: [{ id: "M", role: "assistant", content: [], turnId: "T", threadId: "R" }] },
      ]);
      expect(turnOf(r, "N")?.threadId).toBe("R");
    });

    it("a held nested turn its terminal closed is closed: a later message.start for it parks", () => {
      const r = fold([
        { type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" },
        { type: "turn.done", seq: 1, turnId: "N", outcome: { type: "success" }, finishReason: "stop" },
        msg(2, "M", "N", "R"),
      ]);
      expect(r.needsResync).toBe(true);
      expect(r.result().messages).toEqual([]);
    });

    it("the root thread is the first threadId the fold carried, not the first turn whose threadId differs from its turnId", () => {
      const r = fold([open(0, "A", "A"), open(1, "B", "Y"), { type: "subagent.start", seq: 2, turnId: "N", parentTurnId: "label" }]);
      expect(turnOf(r, "N")?.threadId).toBe("A");
    });

    it("a parent the fold saw opened only by a message.start gives its thread", () => {
      const r = fold([open(0, "T0", "R"), msg(1, "P", "Q", "S"), { type: "subagent.start", seq: 2, turnId: "N", parentTurnId: "Q" }]);
      expect(turnOf(r, "N")?.threadId).toBe("S");
    });

    it("with no thread known the record is held, not given the parent label as its thread", () => {
      const r = fold([{ type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" }]);
      expect(r.needsResync).toBe(false);
      expect(r.result().turns).toEqual([]);
    });

    it("a chain of held nested turns is released together once the root becomes known", () => {
      const r = fold([
        { type: "subagent.start", seq: 0, turnId: "N1", parentTurnId: "label" },
        { type: "subagent.start", seq: 1, turnId: "N2", parentTurnId: "N1" },
        msg(2, "M", "T0", "R"),
      ]);
      expect([turnOf(r, "N1")?.threadId, turnOf(r, "N2")?.threadId, turnOf(r, "N2")?.parentTurnId]).toEqual(["R", "R", "N1"]);
    });

    it("a held chain that arrived child first is released onto the root parent first", () => {
      const r = fold(seqd([sub("N2", "N1"), sub("N1", "label"), ms("M", "T0", "R")]));
      expect(placed(r)).toEqual(["N1@R^label", "N2@R^N1"]);
    });

    it("a repeated subagent.start for a held turn keeps the first parent, as a placed one does", () => {
      const r = fold(seqd([sub("N", "P1"), sub("N", "P2"), snap([smsg("a", "P1", "X"), smsg("b", "P2", "Y")])]));
      expect(r.needsResync).toBe(false);
      expect(placed(r)).toEqual(["N@X^P1"]);
      const live = fold(seqd([open(0, "P1", "X"), open(1, "P2", "Y"), sub("N", "P1"), sub("N", "P2")]));
      expect(placed(live).filter((t) => t.startsWith("N@"))).toEqual(["N@X^P1"]);
    });

    it("a turns-less snapshot gives a held nested turn its parent's thread, not the thread of a message naming the nested turn", () => {
      expect(placed(fold(seqd([sub("N", "P"), snap([smsg("p", "P", "X"), smsg("n", "N", "Z")])])))).toEqual(["N@X^P"]);
      expect(placed(fold(seqd([sub("N", "P"), snap([smsg("x", "T", "R"), smsg("n", "N", "Z")])])))).toEqual(["N@R^P"]);
    });

    it("a held chain takes its head's parent thread in either arrival order", () => {
      const tail = snap([smsg("x", "T", "R"), smsg("p", "P", "S")]);
      expect(placed(fold(seqd([sub("N2", "N1"), sub("N1", "P"), tail])))).toEqual(["N1@S^P", "N2@S^N1"]);
      expect(placed(fold(seqd([sub("N1", "P"), sub("N2", "N1"), tail])))).toEqual(["N1@S^P", "N2@S^N1"]);
      const own = snap([smsg("x", "T", "R"), smsg("p", "P", "S"), smsg("n1", "N1", "Z")]);
      expect(placed(fold(seqd([sub("N2", "N1"), sub("N1", "P"), own])))).toEqual(["N1@S^P", "N2@S^N1"]);
      expect(placed(fold(seqd([sub("N1", "P"), sub("N2", "N1"), own])))).toEqual(["N1@S^P", "N2@S^N1"]);
    });
  });
  describe("a message carries its turn's known thread, whatever thread its message.start names (§5.0 INV-OWNER)", () => {
    const msgOf = (r: Reducer, id: string) => r.result().messages.find((m) => m.id === id);
    it("a nested turn on th_top: a message.start naming th_sub creates the message on th_top, open for its blocks, and moves no record", () => {
      const r = fold([open(0, "t1", "th_top"), { ...sub("S", "t1"), seq: 1 }, msg(2, "m", "S", "th_sub"), ...text(3, "b", "m", "S", "hi")]);
      expect(r.needsResync).toBe(false);
      expect(msgOf(r, "m")?.threadId).toBe("th_top");
      expect(msgOf(r, "m")?.content).toEqual([expect.objectContaining({ type: "text", text: "hi" })]);
      expect(turnOf(r, "S")?.threadId).toBe("th_top");
      expect(turnOf(r, "t1")?.threadId).toBe("th_top");
    });
    it("a top-level turn on th1: a message.start naming th2 creates the message on th1", () => {
      const r = fold([open(0, "t1", "th1"), msg(1, "m", "t1", "th2")]);
      expect(r.needsResync).toBe(false);
      expect(msgOf(r, "m")?.threadId).toBe("th1");
      expect(turnOf(r, "t1")?.threadId).toBe("th1");
      // The turn's thread, not the fold's root thread.
      const second = fold([open(0, "t0", "R"), open(1, "t1", "th1"), msg(2, "m", "t1", "th2")]);
      expect(msgOf(second, "m")?.threadId).toBe("th1");
    });
    it("control: a turn never opened takes the message.start's thread, and its later terminal folds a record on it", () => {
      const r = fold([msg(0, "m", "t2", "thX"), { type: "turn.done", seq: 1, turnId: "t2", outcome: { type: "success" }, finishReason: "stop" }]);
      expect(r.needsResync).toBe(false);
      expect(msgOf(r, "m")?.threadId).toBe("thX");
      expect(turnOf(r, "t2")?.threadId).toBe("thX");
    });
    it("control: a held nested turn with no thread known takes the message.start's thread, and the message carries it", () => {
      const r = fold([{ ...sub("S", "label"), seq: 0 }, msg(1, "m", "S", "th_sub")]);
      expect(r.needsResync).toBe(false);
      expect(msgOf(r, "m")?.threadId).toBe("th_sub");
      expect(turnOf(r, "S")?.threadId).toBe("th_sub");
    });
  });

  describe("the sole open turn counts turns seen opened, not only records", () => {
    it("a turnId-less terminal after a message.start-only turn lands on a new record on that message's thread", () => {
      const r = fold([msg(0, "M", "T", "R"), { type: "turn.error", seq: 1, message: "boom" }]);
      expect(r.needsResync).toBe(false);
      expect(turnOf(r, "T")).toEqual(expect.objectContaining({ threadId: "R", outcome: expect.objectContaining({ type: "error", message: "boom" }) }));
    });

    it("a turnId-less terminal for a held nested turn lands on its held record", () => {
      const r = fold([
        { type: "subagent.start", seq: 0, turnId: "N", parentTurnId: "label" },
        { type: "turn.abort", seq: 1, reason: "cancelled" },
        open(2, "T0", "R"),
      ]);
      expect(r.needsResync).toBe(false);
      expect(turnOf(r, "N")).toEqual(expect.objectContaining({ threadId: "R", outcome: expect.objectContaining({ type: "aborted" }) }));
    });

    it("a top-level turn seen only through a snapshot message without a thread: a turnId-less terminal folds onto no record, sets no resync, and the turn stays open", () => {
      const r = fold([
        { type: "messages.snapshot", seq: 0, messages: [{ id: "M", role: "assistant", content: [], turnId: "X" }] },
        { type: "turn.error", seq: 1, message: "boom" },
        { type: "messages.snapshot", seq: 2, messages: [{ id: "M", role: "assistant", content: [], turnId: "X", threadId: "R" }] },
      ]);
      expect(r.needsResync).toBe(false);
      expect(r.result().turns).toEqual([]);
      // the named twin folds the same way
      const named = fold([
        { type: "messages.snapshot", seq: 0, messages: [{ id: "M", role: "assistant", content: [], turnId: "X" }] },
        { type: "turn.error", seq: 1, turnId: "X", message: "boom" },
        { type: "messages.snapshot", seq: 2, messages: [{ id: "M", role: "assistant", content: [], turnId: "X", threadId: "R" }] },
      ]);
      expect(named.needsResync).toBe(false);
      expect(named.result().turns).toEqual([]);
      // the terminal closed nothing: a later message.start for the turn opens
      const later = fold([
        { type: "messages.snapshot", seq: 0, messages: [{ id: "M", role: "assistant", content: [], turnId: "X" }] },
        { type: "turn.error", seq: 1, message: "boom" },
        msg(2, "M2", "X", "R"),
      ]);
      expect(later.needsResync).toBe(false);
      expect(later.result().messages.map((m) => m.id)).toEqual(["M", "M2"]);
    });

    it("with two turns opened by turn.start, a turnId-less terminal parks", () => {
      const r = fold([open(0, "A", "R"), open(1, "B", "R"), { type: "turn.error", seq: 2, message: "boom" }]);
      expect(r.needsResync).toBe(true);
    });

    it("turnId-less record events on a turn with no known thread count toward the held bound", () => {
      const sources = (turnId?: string) =>
        Array.from({ length: 1100 }, (_, i) => ({ type: "source", seq: 1 + i, ...(turnId !== undefined ? { turnId } : {}), sourceId: `s${i}`, source: { url: "https://example.com" } }));
      const pre = { type: "messages.snapshot", seq: 0, messages: [{ id: "M", role: "assistant", content: [], turnId: "X" }] };
      expect(fold([pre, ...sources(), open(1101, "X", "R")]).needsResync).toBe(true);
      expect(fold([pre, ...sources("X"), open(1101, "X", "R")]).needsResync).toBe(true);
    });

    it("with two turns open, one by a record and one seen only through a message.start, a turnId-less terminal parks", () => {
      const r = fold([open(0, "A", "R"), msg(1, "M", "B", "R"), { type: "turn.error", seq: 2, message: "boom" }]);
      expect(r.needsResync).toBe(true);
    });
  });
});

describe("the message that a block's start names", () => {
  const turn = (turnId: string) => ({ type: "turn.start", turnId, threadId: "h" });
  const message = (id: string, turnId = "t") => ({ type: "message.start", id, turnId, threadId: "h", role: "assistant" });
  const starts = (at: object): object[] => [
    { type: "text.start", id: "x", ...at },
    { type: "reasoning.start", id: "x", ...at },
    { type: "tool.start", toolCallId: "x", name: "f", ...at },
    { type: "content.block", block: { type: "data", name: "d", data: 1 }, ...at },
  ];
  const fold = (events: readonly object[]) => {
    const { result, resync } = reduce(events.map((e, seq) => ({ ...e, seq })) as AgEvent[]);
    return { waits: resync.messages, blocks: result.messages.map(({ id, content }) => `${id}:${content.length}`) };
  };
  it("gets it if it is open and of the event's turn, whatever the candidate and whichever message is the newest", () => {
    for (const start of starts({ messageId: "a", candidateIndex: 3 })) expect(fold([turn("t"), message("a"), message("b"), start])).toEqual({ waits: false, blocks: ["a:1", "b:0"] });
    // Also where a removal has made it the target again.
    for (const start of starts({ messageId: "a" })) expect(fold([turn("t"), message("a"), message("b"), { type: "message.remove", id: "b", turnId: "t" }, start])).toEqual({ waits: false, blocks: ["a:1"] });
  });
  it.each<[string, object[]]>([
    ["has ended", [turn("t"), message("a"), { type: "message.end", id: "a" }, message("b")]],
    ["ended without a start", [turn("t"), { type: "message.end", id: "a" }, message("b")]],
    ["is of another turn", [turn("u"), message("a", "u"), turn("t"), message("b")]],
    ["came with a snapshot", [{ type: "messages.snapshot", messages: [{ id: "a", role: "assistant", turnId: "t", content: [] }], turns: [{ turnId: "t", threadId: "h" }] }, message("b")]],
    ["was built by a result", [turn("t"), message("b"), { type: "tool.done", toolCallId: "c", messageId: "a", turnId: "t", content: [] }]],
  ])("nothing gets it if the named one %s", (_, before) => {
    const { blocks } = fold(before);
    for (const start of starts({ messageId: "a", turnId: "t" })) expect(fold([...before, start])).toEqual({ waits: true, blocks });
  });
  it("the newest open one gets it if nobody holds the name", () => {
    for (const start of starts({ messageId: "zz" })) expect(fold([turn("t"), message("a"), message("b"), start])).toEqual({ waits: false, blocks: ["a:0", "b:1"] });
  });
  it("a turn that closes leaves the messages of one whose id begins like its own", () => {
    for (const start of starts({ turnId: "t 1" })) expect(fold([turn("t"), turn("t 1"), message("a", "t 1"), { type: "turn.done", turnId: "t", outcome: { type: "success" }, finishReason: "stop" }, start])).toEqual({ waits: false, blocks: ["a:1"] });
  });
});
