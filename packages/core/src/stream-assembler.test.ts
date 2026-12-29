import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withoutOwnProtoMember } from "./copy-json.js";
import { StreamAssembler } from "./stream-assembler.js";
import { AgEvent, AgProviderMeta, type JsonValue } from "./agjson.js";
import { Reducer } from "./reduce.js";

// ── Existing T1 tests ──────────────────────────────────────────────────────────

it("synthesizes turn.start when a message opens before any turn (I1)", () => {
  const a = new StreamAssembler();
  a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
  expect(a.drain().map((e) => e.type)).toEqual(["turn.start", "message.start"]);
});
it("subagentStart seeds the turn so openMessage does NOT add a turn.start", () => {
  const a = new StreamAssembler();
  a.subagentStart("t2", "t1");
  a.openMessage({ id: "m1", role: "assistant", turnId: "t2", threadId: "th1" });
  expect(a.drain().map((e) => e.type)).toEqual(["subagent.start", "message.start"]); // NO turn.start
});
it("subagentDone restores the parent turn as the owner fallback", () => {
  const a = new StreamAssembler();
  a.openTurn("t1", "th1");
  a.subagentStart("t2", "t1");
  a.subagentDone("t2", "t1");
  a.emit({ type: "text.start", id: "x1" }); // after subagent close, owner = parent
  const textStart = a.drain().find((e) => e.type === "text.start");
  expect(textStart?.turnId).toBe("t1");
});
it("subagentDone restores the ENCLOSING turn via the stack, NOT a synthetic parentTurnId label", () => {
  const a = new StreamAssembler();
  a.openTurn("t1", "th1");
  // "SYNTHETIC_LABEL" is never opened as a real turn (mirrors claude's
  // `turn_${toolCallId}` Task-tool wire marker) — the owner fallback must NOT
  // resolve to it.
  a.subagentStart("t2", "SYNTHETIC_LABEL");
  a.subagentDone("t2", "SYNTHETIC_LABEL");
  a.emit({ type: "text.start", id: "x" });
  const textStart = a.drain().find((e) => e.type === "text.start");
  expect(textStart?.turnId).toBe("t1"); // NOT "SYNTHETIC_LABEL"
});
it("assigns turn-scoped monotonic seq across primitive calls (I5)", () => {
  const a = new StreamAssembler();
  a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
  a.closeMessage("m1");
  expect(a.drain().map((e) => e.seq)).toEqual([0, 1, 2]);
});
it("flush() emits message.end for a dangling open message (INV-FLUSH)", () => {
  const a = new StreamAssembler();
  a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
  a.drain();
  expect(a.flush().some((e) => e.type === "message.end")).toBe(true);
});

describe("INV-FLUSH turn closure", () => {
  it("flush() closes a dangling turn with turn.abort(stream-truncated), never success", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    const evs = a.flush();
    const msgEnd = evs.findIndex((e) => e.type === "message.end");
    const abort = evs.findIndex((e) => e.type === "turn.abort");
    expect(msgEnd).toBeGreaterThan(-1);
    expect(abort).toBeGreaterThan(msgEnd); // message closes first
    const abortEv = evs[abort];
    expect(abortEv?.type === "turn.abort" && abortEv.reason).toBe("stream-truncated");
    expect(evs.some((e) => e.type === "turn.done")).toBe(false);
  });

  it("flush() after a closed turn emits no turn events", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.closeTurnDone("t1", { outcome: { type: "success" }, finishReason: "stop" });
    expect(a.drain().length).toBeGreaterThan(0);
    expect(a.flush().filter((e) => e.type.startsWith("turn."))).toHaveLength(0);
  });

  it("a turn closed via raw emit(turn.abort) is not double-closed at flush", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.emit({ type: "turn.abort", reason: "interrupted" }); // turnId backfilled
    a.drain();
    expect(a.flush().filter((e) => e.type === "turn.abort")).toHaveLength(0);
  });

  it("merging turn.start (i): a late merging turn.start or subagent.start for a closed turn reopens nothing, so flush() emits no second terminal", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.openTurn("t2", "th1");
    a.closeTurnDone("t1", { outcome: { type: "success" }, finishReason: "stop" });
    a.closeTurnError("t2", { message: "boom" });
    a.subagentStart("s1", "t1");
    a.emit({ type: "turn.abort", turnId: "s1", reason: "interrupted" });
    a.emit({ type: "subagent.done", turnId: "s1", parentTurnId: "t1" });
    a.openTurn("t3", "th1"); // control: still open at flush
    // late merging starts for all three closed turns
    a.emit({ type: "turn.start", turnId: "t1", threadId: "th1" });
    a.emit({ type: "turn.start", turnId: "t2", threadId: "th1" });
    a.emit({ type: "subagent.start", turnId: "s1", parentTurnId: "t1" });
    const evs = [...a.drain(), ...a.flush()];
    const terminals = (id: string) => evs.filter((e) => (e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") && e.turnId === id).length;
    expect([terminals("t1"), terminals("t2"), terminals("s1"), terminals("t3")]).toEqual([1, 1, 1, 1]);
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
  });

  it("merging turn.start (i): rollback restores the closed set with the rest of the trackers", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    const cp = a.checkpoint();
    a.closeTurnDone("t1", { outcome: { type: "success" }, finishReason: "stop" });
    a.rollback(cp);
    // the close was rolled back, so t1 is open again and flush aborts it
    expect(a.flush().filter((e) => e.type === "turn.abort")).toHaveLength(1);
    const b = new StreamAssembler();
    b.openTurn("t1", "th1");
    b.closeTurnDone("t1", { outcome: { type: "success" }, finishReason: "stop" });
    const cp2 = b.checkpoint();
    b.emit({ type: "turn.start", turnId: "t1", threadId: "th1" });
    b.rollback(cp2);
    b.emit({ type: "turn.start", turnId: "t1", threadId: "th1" });
    expect(b.flush().filter((e) => e.type === "turn.abort")).toHaveLength(0);
  });

  it("merging turn.start (ii): openTurn with a trigger for a turn already seen emits a merging turn.start, and the trigger reaches the record", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" }); // synthesizes turn.start for t1
    a.openTurn("t1", "th1", { trigger: { kind: "resume", ref: "a1" } });
    a.openTurn("t1", "th1"); // no trigger: nothing new
    const evs = [...a.drain(), ...a.flush()];
    const starts = evs.filter((e) => e.type === "turn.start");
    expect(starts).toHaveLength(2);
    expect(starts[1]).toMatchObject({ turnId: "t1", trigger: { kind: "resume", ref: "a1" } });
    const r = new Reducer();
    for (const e of evs) r.push(e);
    expect(r.needsResync).toBe(false);
    expect(r.result().turns.find((t) => t.turnId === "t1")?.trigger).toEqual({ kind: "resume", ref: "a1" });
  });

  it("nested dangling turns close innermost-first", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.subagentStart("t2", "t1");
    a.drain();
    const aborts = a.flush().filter((e) => e.type === "turn.abort");
    expect(aborts.map((e) => (e.type === "turn.abort" ? e.turnId : undefined))).toEqual([
      "t2",
      "t1",
    ]);
  });
});

// ── T2 tests: content/tool/reasoning primitives ───────────────────────────────

describe("de-cumulation", () => {
  it("de-cumulates textDelta: [Hel, Hello] cumulative → emits [Hel, lo]", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.textStart("s1", "m1");
    a.textDelta("s1", "m1", "Hel", { cumulative: true });
    a.textDelta("s1", "m1", "Hello", { cumulative: true });
    const evs = a.drain();
    const deltas = evs.filter((e) => e.type === "text.delta") as Array<{ delta: string }>;
    expect(deltas.map((e) => e.delta)).toEqual(["Hel", "lo"]);
  });

  it("non-cumulative textDelta: passes through verbatim", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.textStart("s2", "m1");
    a.textDelta("s2", "m1", "Hello world");
    const evs = a.drain();
    const deltas = evs.filter((e) => e.type === "text.delta") as Array<{ delta: string }>;
    expect(deltas.map((e) => e.delta)).toEqual(["Hello world"]);
  });

  it("de-cumulates reasoningDelta: cumulative slice", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.reasoningStart("r1", "m1");
    a.reasoningDelta("r1", "m1", "Think", { cumulative: true });
    a.reasoningDelta("r1", "m1", "Thinking", { cumulative: true });
    const evs = a.drain();
    const deltas = evs.filter((e) => e.type === "reasoning.delta") as Array<{ delta: string }>;
    expect(deltas.map((e) => e.delta)).toEqual(["Think", "ing"]);
  });

  it("reasoningDelta carries opts.providerMetadata verbatim and omits the key when absent", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.reasoningStart("r1", "m1");
    a.reasoningDelta("r1", "m1", "", { providerMetadata: AgProviderMeta.parse({ estimated_tokens: 50 }) });
    a.reasoningDelta("r1", "m1", "plain");
    const deltas = a.drain().filter((e) => e.type === "reasoning.delta") as Array<{
      delta: string;
      providerMetadata?: unknown;
    }>;
    expect(deltas).toHaveLength(2);
    expect(deltas[0]!.providerMetadata).toEqual({ estimated_tokens: 50 });
    expect("providerMetadata" in deltas[1]!).toBe(false);
  });

  it("de-cumulates toolArgsDelta: cumulative slice", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolStart({ toolCallId: "tc1", name: "my_tool", messageId: "m1" });
    a.toolArgsDelta("tc1", '{"a":', { cumulative: true });
    a.toolArgsDelta("tc1", '{"a":1}', { cumulative: true });
    const evs = a.drain();
    const deltas = evs.filter((e) => e.type === "tool.args.delta") as Array<{ delta: string }>;
    expect(deltas.map((e) => e.delta)).toEqual(['{"a":', "1}"]); // sliced from prior
  });

  it("de-cumulation buffers are per-id: two streams don't interfere", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.textStart("sA", "m1");
    a.textStart("sB", "m1");
    a.textDelta("sA", "m1", "AB", { cumulative: true });
    a.textDelta("sB", "m1", "XY", { cumulative: true });
    a.textDelta("sA", "m1", "ABCD", { cumulative: true });
    a.textDelta("sB", "m1", "XYZW", { cumulative: true });
    const evs = a.drain();
    const aDeltas = evs.filter((e) => e.type === "text.delta" && (e as { id: string }).id === "sA") as Array<{ delta: string }>;
    const bDeltas = evs.filter((e) => e.type === "text.delta" && (e as { id: string }).id === "sB") as Array<{ delta: string }>;
    expect(aDeltas.map((e) => e.delta)).toEqual(["AB", "CD"]);
    expect(bDeltas.map((e) => e.delta)).toEqual(["XY", "ZW"]);
  });
});

describe("turnId backfill", () => {
  it("content events backfill turnId from owning message (#msgTurn)", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.textStart("s1", "m1");
    const evs = a.drain();
    const textStart = evs.find((e) => e.type === "text.start");
    expect((textStart as { turnId?: string })?.turnId).toBe("t1");
  });

  it("orphan toolDone (no turnId, no messageId) backfills from #lastTurn", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    // toolDone with neither turnId (via fields) nor messageId
    a.toolDone({ toolCallId: "tc1", content: [] });
    const evs = a.drain();
    const done = evs.find((e) => e.type === "tool.done");
    expect((done as { turnId?: string })?.turnId).toBe("t1");
  });

  it("toolDone with explicit messageId backfills turnId via #msgTurn", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t42", threadId: "th1" });
    a.drain();
    a.toolDone({ toolCallId: "tc1", content: [], messageId: "m1" });
    const evs = a.drain();
    const done = evs.find((e) => e.type === "tool.done");
    expect((done as { turnId?: string })?.turnId).toBe("t42");
  });

  it("toolDone explicit turnId field wins over message turnId and #lastTurn", () => {
    // #resolveTurnId tier-1: explicit field → message's turnId → #lastTurn.
    // After openMessage sets #lastTurn="t1" and #msgTurn["m1"]="t1",
    // passing turnId:"override-t" in the fields must take priority over both.
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolDone({ toolCallId: "tc1", content: [], messageId: "m1", turnId: "override-t" });
    const evs = a.drain();
    const done = evs.find((e) => e.type === "tool.done");
    expect((done as { turnId?: string })?.turnId).toBe("override-t");
  });

  it("textDelta backfills turnId from messageId chain", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t99", threadId: "th1" });
    a.drain();
    a.textStart("s1", "m1");
    a.textDelta("s1", "m1", "hi");
    const evs = a.drain();
    for (const ev of evs) {
      if (ev.type === "text.start" || ev.type === "text.delta") {
        expect((ev as { turnId?: string }).turnId).toBe("t99");
      }
    }
  });
});

describe("textStart / textDelta / textEnd shape", () => {
  it("textStart emits text.start with correct fields", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.textStart("s1", "m1", { role: "assistant" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "text.start");
    expect(ev).toMatchObject({ type: "text.start", id: "s1", messageId: "m1", role: "assistant" });
  });

  it("textEnd emits text.end with correct fields", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.textEnd("s1", "m1");
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "text.end");
    expect(ev).toMatchObject({ type: "text.end", id: "s1", messageId: "m1" });
  });

  it("seq increments monotonically for textStart/textDelta/textEnd", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    const seq0 = a.drain().length; // seq drained but we reset — open fresh
    const a2 = new StreamAssembler();
    a2.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a2.textStart("s1", "m1");
    a2.textDelta("s1", "m1", "hi");
    a2.textEnd("s1", "m1");
    const evs = a2.drain();
    const seqs = evs.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b)); // strictly increasing
    expect(new Set(seqs).size).toBe(seqs.length); // no duplicates
  });

  it("textStart/textEnd carry providerMetadata when supplied (#118)", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    const pm = AgProviderMeta.parse({ google: { thoughtSignature: "sig" } });
    a.textStart("x1", "m1", { providerMetadata: pm });
    a.textEnd("x1", "m1", { providerMetadata: pm });
    const evs = a.drain();
    // Cast: `providerMetadata` is not a base-envelope field carried by every AgEvent
    // arm (unlike turnId/messageId), so it needs narrowing for property access —
    // same established pattern as the other cross-arm assertions in this file.
    expect((evs.find((e) => e.type === "text.start") as { providerMetadata?: AgProviderMeta } | undefined)?.providerMetadata).toEqual(pm);
    expect((evs.find((e) => e.type === "text.end") as { providerMetadata?: AgProviderMeta } | undefined)?.providerMetadata).toEqual(pm);
  });
});

describe("reasoningStart / reasoningDelta / reasoningEnd / reasoningOpaque shape", () => {
  it("reasoningStart emits reasoning.start with id + messageId + optional mode", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.reasoningStart("r1", "m1", { mode: "summarized" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "reasoning.start");
    expect(ev).toMatchObject({ type: "reasoning.start", id: "r1", messageId: "m1", mode: "summarized" });
  });

  it("reasoningEnd emits reasoning.end with optional provider", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.reasoningEnd("r1", "m1", { provider: "anthropic" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "reasoning.end");
    expect(ev).toMatchObject({ type: "reasoning.end", id: "r1", messageId: "m1", provider: "anthropic" });
  });

  it("reasoningOpaque emits reasoning.opaque with kind + value", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.reasoningOpaque("r1", "m1", { kind: "signature", value: "abc123" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "reasoning.opaque");
    expect(ev).toMatchObject({ type: "reasoning.opaque", id: "r1", messageId: "m1", kind: "signature", value: "abc123" });
  });
});

describe("toolStart / toolArgsDelta / toolArgsAssembled / toolDone shape", () => {
  it("toolStart emits tool.start with required fields", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolStart({ toolCallId: "tc1", name: "search", messageId: "m1" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "tool.start");
    expect(ev).toMatchObject({ type: "tool.start", toolCallId: "tc1", name: "search", messageId: "m1" });
  });

  it("toolStart backfills turnId from messageId", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t77", threadId: "th1" });
    a.drain();
    a.toolStart({ toolCallId: "tc1", name: "search", messageId: "m1" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "tool.start");
    expect((ev as { turnId?: string })?.turnId).toBe("t77");
  });

  it("toolArgsDelta emits tool.args.delta with correct delta", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolArgsDelta("tc1", '{"q":');
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "tool.args.delta");
    expect(ev).toMatchObject({ type: "tool.args.delta", toolCallId: "tc1", delta: '{"q":' });
  });

  it("toolArgsAssembled emits tool.args.assembled with input", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolArgsAssembled("tc1", { q: "hello" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "tool.args.assembled");
    expect(ev).toMatchObject({ type: "tool.args.assembled", toolCallId: "tc1", input: { q: "hello" } });
  });

  it("toolArgsAssembled accepts optional signature", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolArgsAssembled("tc1", { q: 1 }, { signature: "sig123" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "tool.args.assembled");
    expect(ev).toMatchObject({ signature: "sig123" });
  });

  it("toolArgsAssembled carries an optional providerMetadata after signature, and omits the key when absent", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.toolStart({ toolCallId: "tc1", name: "t" });
    a.drain();
    const pm = { anthropic: { wire_input: { q: "raw" } } } as unknown as AgProviderMeta;
    a.toolArgsAssembled("tc1", { q: 1 }, { signature: "sig", providerMetadata: pm });
    const withPm = a.drain().find((e) => e.type === "tool.args.assembled");
    expect(Object.keys(withPm as object)).toEqual(["type", "seq", "toolCallId", "input", "signature", "providerMetadata"]);
    expect(withPm).toMatchObject({ providerMetadata: pm });
    a.toolArgsAssembled("tc1", { q: 2 });
    a.toolArgsAssembled("tc1", { q: 3 }, { signature: "s2" });
    const [bare, sigOnly] = a.drain().filter((e) => e.type === "tool.args.assembled");
    expect(Object.keys(bare as object)).toEqual(["type", "seq", "toolCallId", "input"]);
    expect("providerMetadata" in (sigOnly as object)).toBe(false);
  });

  it("toolArgsAssembled's providerMetadata folds onto the tool-call block", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.toolStart({ toolCallId: "tc1", name: "t" });
    a.toolArgsAssembled("tc1", { q: 1 }, { providerMetadata: { anthropic: { wire_input: { q: "raw" } } } as unknown as AgProviderMeta });
    const r = new Reducer();
    for (const ev of a.drain()) r.push(ev);
    const out = { result: r.result(), needsResync: r.needsResync };
    expect(out.needsResync).toBe(false);
    expect(out.result.messages[0]?.content.find((b) => b.type === "tool-call")).toMatchObject({
      toolCallId: "tc1",
      input: { q: 1 },
      providerMetadata: { anthropic: { wire_input: { q: "raw" } } },
    });
  });

  it("toolDone emits tool.done with content array", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolDone({
      toolCallId: "tc1",
      content: [{ type: "text", text: "result" }],
      messageId: "m1",
    });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "tool.done");
    expect(ev).toMatchObject({ type: "tool.done", toolCallId: "tc1", content: [{ type: "text", text: "result" }] });
  });

  it("toolDone with structuredContent includes it", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.toolDone({ toolCallId: "tc1", content: [], messageId: "m1", structuredContent: { answer: 42 } });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "tool.done");
    expect(ev).toMatchObject({ structuredContent: { answer: 42 } });
  });
});

describe("contentBlock / providerRaw / emitExt shape", () => {
  it("contentBlock emits content.block with block and optional transient", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.contentBlock("m1", { type: "text", text: "hello" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "content.block");
    expect(ev).toMatchObject({ type: "content.block", block: { type: "text", text: "hello" }, messageId: "m1" });
  });

  it("contentBlock with transient:true passes through", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.contentBlock("m1", { type: "text", text: "temp" }, { transient: true });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "content.block");
    expect(ev).toMatchObject({ transient: true });
  });

  it("contentBlock with messageId=undefined still emits turnId from #lastTurn", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.contentBlock(undefined, { type: "text", text: "hi" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "content.block");
    expect((ev as { turnId?: string })?.turnId).toBe("t1");
  });

  it("providerRaw emits content.block with provider-raw block", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.providerRaw("m1", "anthropic", { raw_key: "val" });
    const evs = a.drain();
    const ev = evs.find((e) => e.type === "content.block");
    expect(ev).toMatchObject({ type: "content.block", block: { type: "provider-raw", vendor: "anthropic", raw: { raw_key: "val" } } });
  });

  it("emitExt emits an ext.<vendor>.<key> event", () => {
    const a = new StreamAssembler();
    a.emitExt("myvendor", "my_event", { foo: "bar" });
    const evs = a.drain();
    expect(evs).toHaveLength(1);
    expect(evs[0]?.type).toBe("ext.myvendor.my_event");
    expect((evs[0] as { foo?: string })?.foo).toBe("bar");
  });
});

describe("emitExt losslessness", () => {
  it("wraps a non-object payload under `value` instead of dropping it", () => {
    const a = new StreamAssembler();
    a.emitExt("acme", "ping", "hello");
    const ev = a.drain()[0];
    expect(ev).toMatchObject({ type: "ext.acme.ping", value: "hello" });
  });

  it("relocates reserved-key collisions under `shadowed` instead of deleting them", () => {
    const a = new StreamAssembler();
    a.emitExt("acme", "ping", { seq: 999, id: "x", safe: 1 });
    const ev = a.drain()[0];
    expect(ev).toBeDefined();
    expect(ev?.seq).not.toBe(999); // envelope not clobbered (ratified assertion preserved)
    expect(ev).toMatchObject({ safe: 1, shadowed: { seq: 999, id: "x" } });
  });

  it("payload's own `value` key wins; wrapper key skipped when present", () => {
    const a = new StreamAssembler();
    a.emitExt("acme", "test", { value: 1, other: "data" });
    const ev = a.drain()[0];
    expect(ev).toMatchObject({ type: "ext.acme.test", value: 1, other: "data" });
    expect(ev).not.toHaveProperty("shadowed");
  });

  it("a payload's own shadowed key survives relocation (nested, never clobbered)", () => {
    const a = new StreamAssembler();
    a.emitExt("acme", "double", { shadowed: 5, seq: 1 });
    const ev = a.drain()[0];
    expect(ev).toMatchObject({ shadowed: { seq: 1, shadowed: 5 } });
  });

  it("wraps an array payload under `value` instead of dropping it", () => {
    const a = new StreamAssembler();
    a.emitExt("acme", "arr", [1, 2, 3]);
    const ev = a.drain()[0];
    expect(ev).toMatchObject({ value: [1, 2, 3] });
  });
});

describe("emitExt reserved-key guard", () => {
  it("relocates reserved envelope keys from an object payload under `shadowed`, keeps vendor keys", () => {
    const a = new StreamAssembler();
    a.emitExt("openai", "unparsed", {
      seq: 999,
      type: "spoofed",
      turnId: "evil",
      responseId: "resp_1",
      payload: { ok: true },
    });
    const evs = a.drain();
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ type: "ext.openai.unparsed", responseId: "resp_1", shadowed: { seq: 999, type: "spoofed", turnId: "evil" } }); // type engine-owned (not "spoofed"); vendor key kept; reserved keys relocated
    expect(evs[0]?.seq).not.toBe(999); // engine-assigned
    expect((evs[0] as { shadowed?: { type?: string } })?.shadowed?.type).toBe("spoofed"); // spoofed type preserved under shadowed
  });
});

describe("StreamAssembler.emit — base primitive for standalone events", () => {
  it("stamps a monotonic seq on a seqless standalone event", () => {
    const a = new StreamAssembler();
    a.emit({ type: "state.delta", patch: { foo: 1 } });
    const evs = a.drain();
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ type: "state.delta", seq: 0, patch: { foo: 1 } });
  });

  it("keeps seq monotonic across emit() and lifecycle methods interleaved", () => {
    const a = new StreamAssembler();
    a.openTurn("turn_1", "thread_1"); // turn.start — seq 0
    a.emit({ type: "turn.abort", reason: "interrupted" }); // seq 1
    a.emit({ type: "handoff", kind: "transfer", toAgentName: "other" }); // seq 2
    const evs = a.drain();
    expect(evs.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(evs.map((e) => e.type)).toEqual(["turn.start", "turn.abort", "handoff"]);
  });

  it("accepts every standalone ADK event type (compile + runtime)", () => {
    const a = new StreamAssembler();
    a.emit({ type: "source", sourceId: "s0", source: { url: "https://x" } });
    a.emit({ type: "display.required", provider: "google", html: "<x/>" });
    a.emit({ type: "handoff", kind: "escalate" });
    a.emit({ type: "hitl.ask", askId: "a0", kind: "approval", toolCallId: "t0" });
    a.emit({ type: "state.delta", patch: {} });
    a.emit({ type: "prompt.blocked", reason: "safety" });
    a.emit({ type: "turn.abort", reason: "interrupted" });
    expect(a.drain()).toHaveLength(7);
  });

  it("emit() backfills turnId from the owner chain (INV-OWNER)", () => {
    const a = new StreamAssembler();
    a.openTurn("t1", "th1");
    a.emit({ type: "text.start", id: "x1" }); // raw emit, no owner ids
    const evs = a.drain();
    const textStart = evs.find((e) => e.type === "text.start");
    expect(textStart?.turnId).toBe("t1");
  });
});

describe("draft.4 phase option on the text/reasoning start and end sugar", () => {
  it("emits phase only when given, on all four primitives", () => {
    const a = new StreamAssembler();
    a.openMessage({ id: "m1", role: "assistant", turnId: "t1", threadId: "th1" });
    a.drain();
    a.textStart("x1", "m1", { phase: "interim" });
    a.textEnd("x1", "m1", { phase: "x-other" });
    a.reasoningStart("r1", "m1", { phase: "interim" });
    a.reasoningEnd("r1", "m1", { phase: "x-other" });
    a.textStart("x2", "m1");
    a.textEnd("x2", "m1");
    a.reasoningStart("r2", "m1");
    a.reasoningEnd("r2", "m1");
    const out = a.drain() as Array<{ type: string; id: string; phase?: string }>;
    expect(out.map((e) => [e.type, e.id, e.phase])).toEqual([
      ["text.start", "x1", "interim"],
      ["text.end", "x1", "x-other"],
      ["reasoning.start", "r1", "interim"],
      ["reasoning.end", "r1", "x-other"],
      ["text.start", "x2", undefined],
      ["text.end", "x2", undefined],
      ["reasoning.start", "r2", undefined],
      ["reasoning.end", "r2", undefined],
    ]);
    for (const e of out.slice(4)) expect("phase" in e).toBe(false); // absent ⇒ no key (draft.3 byte-identity)
  });
});

describe("StreamAssembler.checkpoint / rollback (option A, used by vercel-ai)", () => {
  const fold = (evs: AgEvent[]) => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  };
  it("rolling back discards every event since the checkpoint; the next event reuses the checkpointed seq", () => {
    const a = new StreamAssembler();
    a.openTurn("T", "th");
    a.openMessage({ id: "M1", role: "assistant", turnId: "T", threadId: "th" });
    const before = a.drain();
    const cp = a.checkpoint();
    a.openMessage({ id: "M2", role: "assistant", turnId: "T", threadId: "th" });
    a.textStart("B", "M2");
    a.rollback(cp);
    expect(a.drain()).toEqual([]);
    a.closeMessage("M1");
    a.closeTurnDone("T", { outcome: { type: "success" }, finishReason: "stop" });
    const after = [...before, ...a.drain(), ...a.flush()];
    expect(after.map((e) => e.seq)).toEqual(after.map((_e, i) => i));
    expect(JSON.stringify(after)).not.toContain('"M2"');
    const r = fold(after);
    expect(r.needsResync).toBe(false);
    // M2 was rolled back, so INV-FLUSH has nothing left open to close.
    expect(after.filter((e) => e.type === "message.end").map((e) => (e as { id: string }).id)).toEqual(["M1"]);
  });

  it("checkpoint() and rollback() cover every data field the assembler declares (a new field cannot silently escape a rollback)", () => {
    // Source reflection (a review nit): a data field added later without a
    // checkpoint()/rollback() line would make rollback partial with no other
    // test failing. Methods (`#name(`) are not state.
    const file = readFileSync(join(import.meta.dirname, "stream-assembler.ts"), "utf8");
    const src = file.slice(file.indexOf("\nexport class StreamAssembler "));
    const fields = [...src.matchAll(/^  #(\w+)\s*[:=]/gm)].map((m) => m[1]!);
    expect(fields).toEqual(["seq", "seenTurns", "openTurns", "closedTurns", "nestedTurns", "closedTopLevel", "openMessages", "msgTurn", "lastTurn", "cumulative", "endedCumulative", "callTurn", "tooLate", "unsent", "buffer"]);
    const body = (signature: string): string => {
      const i = src.indexOf(signature);
      expect(i, signature).toBeGreaterThan(0);
      return src.slice(i, src.indexOf("\n  }\n", i));
    };
    const cp = body("  checkpoint(): AssemblerCheckpoint {");
    const rb = body("  rollback(cp: AssemblerCheckpoint): void {");
    for (const f of fields) {
      expect(cp, `checkpoint() reads #${f}`).toContain(`this.#${f}`);
      expect(rb, `rollback() restores #${f}`).toMatch(new RegExp(`this\\.#${f}\\s*=`));
    }
  });

  it("the checkpoint is reusable and does not alias live state", () => {
    const a = new StreamAssembler();
    a.openTurn("T", "th");
    a.drain();
    const cp = a.checkpoint();
    a.openMessage({ id: "M1", role: "assistant", turnId: "T", threadId: "th" });
    a.rollback(cp);
    a.openMessage({ id: "M9", role: "assistant", turnId: "T", threadId: "th" });
    a.rollback(cp);
    expect(a.drain()).toEqual([]);
    expect(a.flush().map((e) => e.type)).toEqual(["turn.abort"]);
  });
});

describe("an emitted event holds no own __proto__ member at any depth (§13.7)", () => {
  const owns = (v: unknown): string[] => {
    if (v === null || typeof v !== "object") return [];
    const out = Object.hasOwn(v, "__proto__") ? ["__proto__"] : [];
    for (const k of Object.keys(v)) out.push(...owns((v as Record<string, unknown>)[k]).map((p) => `${k}.${p}`));
    return out;
  };
  const parsed = <T>(text: string): T => JSON.parse(text) as T;

  it("emitExt omits a top-level and a nested payload member, carries the siblings, and leaves the payload untouched", () => {
    const a = new StreamAssembler();
    const payload = parsed<JsonValue>('{"__proto__":{"polluted":true},"safe":1,"deep":{"__proto__":2,"k":[{"__proto__":3,"j":4}]}}');
    const before = JSON.stringify(payload);
    a.emitExt("acme", "ping", payload);
    const [ev] = a.drain();
    expect(owns(ev)).toEqual([]);
    expect(ev).toMatchObject({ type: "ext.acme.ping", safe: 1, deep: { k: [{ j: 4 }] } });
    expect(JSON.stringify(payload)).toBe(before);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("emitExt omits the member from a non-object payload wrapped under value", () => {
    const a = new StreamAssembler();
    a.emitExt("acme", "list", parsed<JsonValue>('[{"__proto__":1,"x":2}]'));
    const [ev] = a.drain();
    expect(owns(ev)).toEqual([]);
    expect((ev as { value?: unknown }).value).toEqual([{ x: 2 }]);
  });

  it("emit() and a lifecycle primitive omit it, and the caller's values are not mutated", () => {
    const a = new StreamAssembler();
    const patch = parsed<{ [k: string]: JsonValue }>('{"__proto__":{"p":1},"cfg":{"__proto__":0,"a":1}}');
    const input = parsed<JsonValue>('{"q":"x","opts":{"__proto__":{"p":1},"n":2}}');
    const pBefore = JSON.stringify(patch);
    const iBefore = JSON.stringify(input);
    a.emit({ type: "state.delta", patch });
    a.toolArgsAssembled("c1", input);
    const evs = a.drain();
    expect(evs.flatMap(owns)).toEqual([]);
    expect((evs[0] as { patch?: unknown }).patch).toEqual({ cfg: { a: 1 } });
    expect((evs[1] as { input?: unknown }).input).toEqual({ q: "x", opts: { n: 2 } });
    expect(JSON.stringify(patch)).toBe(pBefore);
    expect(JSON.stringify(input)).toBe(iBefore);
  });

  it("an event without the member is buffered as built, sharing the caller's nodes as before (control)", () => {
    const a = new StreamAssembler();
    const input = { q: "x", opts: { n: 2 } };
    a.toolArgsAssembled("c1", input);
    const [ev] = a.drain();
    expect((ev as { input?: unknown }).input).toBe(input);
  });

  it("a class instance beside the member rides by reference, and a null-prototype node is rebuilt ordinary", () => {
    class Box {
      constructor(public readonly n: number) {}
    }
    const box = new Box(1);
    const bare = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(bare, "__proto__", { value: 1, enumerable: true, writable: true, configurable: true });
    bare["k"] = 2;
    const a = new StreamAssembler();
    a.emitExt("acme", "mix", { box, bare } as unknown as JsonValue);
    const [ev] = a.drain();
    expect((ev as unknown as { box: unknown }).box).toBe(box);
    const outBare = (ev as unknown as { bare: object }).bare;
    expect(Object.getPrototypeOf(outBare)).toBe(Object.prototype);
    expect(outBare).toEqual({ k: 2 });
    expect(Object.hasOwn(bare, "__proto__")).toBe(true);
  });

  it("the assembled stream folds to the same result as the unplanted stream", () => {
    const run = (withMember: boolean): unknown => {
      const a = new StreamAssembler();
      const extra = withMember ? ',"__proto__":{"p":1}' : "";
      a.openTurn("t1", "th");
      a.toolArgsAssembled("c1", parsed<JsonValue>(`{"q":"x"${extra},"o":{"n":1${extra}}}`));
      a.emit({ type: "state.delta", patch: parsed(`{"k":{"v":1${extra}}${extra}}`) });
      const r = new Reducer();
      for (const e of a.drain()) r.push(e);
      for (const e of a.flush()) r.push(e);
      return r.result();
    };
    expect(JSON.stringify(run(true))).toBe(JSON.stringify(run(false)));
  });
});

describe("the emit path's own __proto__ scan decides as the remembering walk does (planted differential)", () => {
  // The walk the scan replaced, kept here as the reference: it remembers every
  // node it visits and descends only arrays and plain or null-prototype objects.
  const plain = (v: object): boolean => Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null;
  const referenceHasMember = (v: unknown): boolean => {
    const seen = new WeakSet<object>();
    const stack: unknown[] = [v];
    while (stack.length > 0) {
      const x = stack.pop();
      if (x === null || typeof x !== "object" || seen.has(x) || !plain(x)) continue;
      seen.add(x);
      if (Array.isArray(x)) {
        for (let i = 0; i < x.length; i++) stack.push(x[i]);
        continue;
      }
      if (Object.hasOwn(x, "__proto__")) return true;
      for (const k in x) if (Object.hasOwn(x, k)) stack.push((x as Record<string, unknown>)[k]);
    }
    return false;
  };
  const member = (o: Record<string, unknown>): Record<string, unknown> => {
    Object.defineProperty(o, "__proto__", { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
    return o;
  };
  const nestObjects = (depth: number, leaf: unknown): unknown => {
    let v = leaf;
    for (let i = 0; i < depth; i++) v = { k: v };
    return v;
  };
  const nestArrays = (depth: number, leaf: unknown): unknown => {
    let v = leaf;
    for (let i = 0; i < depth; i++) v = [v];
    return v;
  };
  class Box {
    constructor(public readonly inner: unknown) {}
  }

  const cases: Array<[string, () => unknown]> = [];
  for (const d of [0, 1, 2, 5, 50, 1000, 5000]) {
    cases.push([`a member under ${d} nested objects`, () => nestObjects(d, member({ x: 1 }))]);
    cases.push([`a member under ${d} nested arrays`, () => nestArrays(d, member({ x: 1 }))]);
    cases.push([`no member under ${d} nested objects (control)`, () => nestObjects(d, { x: 1 })]);
  }
  cases.push(["a member on a null-prototype object", () => ({ a: member(Object.create(null) as Record<string, unknown>) })]);
  cases.push(["a member inside a class instance (not descended)", () => ({ box: new Box(member({ x: 1 })) })]);
  cases.push(["the string __proto__ as a value and a nested value, no member", () => ({ name: "__proto__", list: ["__proto__", { v: "__proto__" }] })]);
  cases.push(["a cycle with no member", () => {
    const o: Record<string, unknown> = { a: 1 };
    o["self"] = o;
    return { o };
  }]);
  cases.push(["a cycle whose member sits beside it", () => {
    const o: Record<string, unknown> = { a: 1 };
    o["self"] = o;
    return { o, m: member({}) };
  }]);
  cases.push(["one node shared 60000 times, no member", () => {
    const s = { a: 1 };
    return { list: Array.from({ length: 60_000 }, () => s) };
  }]);
  cases.push(["one node shared 60000 times, holding the member", () => {
    const s = member({ a: 1 });
    return { list: Array.from({ length: 60_000 }, () => s) };
  }]);
  cases.push(["60000 distinct nodes, the member in the node visited last", () => {
    const list: unknown[] = Array.from({ length: 60_000 }, (_, i) => ({ i }));
    list[0] = member({ i: 0 });
    return { list };
  }]);
  cases.push(["60000 distinct nodes, no member", () => ({ list: Array.from({ length: 60_000 }, (_, i) => ({ i })) })]);

  for (const [name, make] of cases) {
    it(`${name}: shared or rebuilt exactly as the reference walk decides, and the emitted event holds no own member`, () => {
      const input = make();
      const expected = referenceHasMember(input);
      const out = withoutOwnProtoMember({ input }).input;
      expect(out === input).toBe(!expected);
      if (expected) expect(referenceHasMember(out)).toBe(false);
    });
  }

  it("an emitted event is what the scan gives", () => {
    for (const input of [nestObjects(3, member({ x: 1 })), nestObjects(3, { x: 1 })]) {
      const a = new StreamAssembler();
      a.toolArgsAssembled("c1", input as JsonValue);
      const [ev] = a.drain();
      const out = (ev as { input?: unknown }).input;
      expect(out === input).toBe(!referenceHasMember(input));
      expect(referenceHasMember(out)).toBe(false);
    }
  });

  it("the cases cover both answers, and the budget cases run past the fast pass's node budget", () => {
    const answers = new Set(cases.map(([, make]) => referenceHasMember(make())));
    expect(answers).toEqual(new Set([true, false]));
  });
});

describe("subagentStart", () => {
  it("names the helper when it is known, and is as before when not", () => {
    const a = new StreamAssembler();
    a.openTurn("t", "h");
    a.subagentStart("n1", "t", { agentName: "Reader", agentId: "a1" });
    a.subagentStart("n2", "n1");
    expect(a.drain().slice(1)).toEqual([{ type: "subagent.start", seq: 1, turnId: "n1", parentTurnId: "t", agentId: "a1", agentName: "Reader" }, { type: "subagent.start", seq: 2, turnId: "n2", parentTurnId: "n1" }]);
  });
});

describe("the owner of an event that names none", () => {
  type Step = (a: StreamAssembler) => void;
  const open = (id: string): Step => (a) => a.openTurn(id, "th");
  const close = (id: string): Step => (a) => a.closeTurnDone(id, { finishReason: "stop", outcome: { type: "success" } });
  const helper = (id: string, parent = "T"): Step => (a) => a.subagentStart(id, parent);
  const done = (id: string, parent = "T"): Step => (a) => (close(id)(a), a.subagentDone(id, parent));
  const say = (turnId: string): Step => (a) => a.openMessage({ id: `m-${turnId}-${Math.random()}`, role: "assistant", turnId, threadId: "th" });
  const owner = (...steps: Step[]): string | undefined => {
    const a = new StreamAssembler();
    for (const step of steps) step(a);
    a.emit({ type: "handoff" });
    return (a.drain().at(-1) as { turnId?: string }).turnId;
  };
  it.each<[string, Step[], string | undefined]>([
    ["no turn yet", [], undefined],
    ["while a helper runs", [open("T"), helper("S")], "S"],
    ["after it, the parent", [open("T"), helper("S"), done("S")], "T"],
    ["of two helpers the first one ends", [open("T"), helper("A"), helper("B"), done("A")], "B"],
    ["then the second", [open("T"), helper("A"), helper("B"), done("A"), done("B")], "T"],
    ["the parent closed while the helper ran, and a new turn opened", [open("T"), helper("S"), close("T"), open("U"), done("S")], "U"],
    ["the helper started after its parent had closed, beside a new turn", [open("T"), close("T"), open("U"), helper("S"), done("S")], "U"],
    ["a new turn opened while the helper ran", [open("T"), helper("S"), open("U"), done("S")], "U"],
    ["a message for the parent changes nothing", [open("T"), helper("S"), say("T")], "S"],
    ["nor does a start of a turn that is open", [open("T"), open("U"), open("T")], "U"],
    ["no turn is open any more: the last one that was", [open("T"), close("T")], "T"],
    ["also after a helper that outlived its parent", [open("T"), helper("S"), close("T"), done("S")], "S"],
    ["a closed turn is not opened again by a start", [open("T"), close("T"), open("U"), close("U"), open("T")], "U"],
  ])("%s", (_, steps, expected) => {
    expect(owner(...steps)).toBe(expected);
  });
});
