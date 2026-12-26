/**
 * adk-pause.test.ts — the ADK pause/completion fixture set,
 * pinned against SPEC draft.4 §10 item 25 at google-adk STEP-1 scope.
 *
 * The fixtures under fixtures/adk-pause/ are built by the REAL @google/adk
 * engine with a stub model (adk-pause-fixtures.gen.test.ts). One Normalizer per
 * invoke (§8.0 Lifetime); the pause → resume pair is folded by ONE host Reducer.
 *
 * Step-1 classes (0.6.6):
 *  - PAUSE: the turn closes `turn.done {outcome:"paused", finishReason:"paused"}`
 *    with one ask per pending request, at the invocation's end: from push() on
 *    the host-completion event, else from flush() (SPEC §8.0 item 26).
 *  - ABORT_AT_FLUSH: a completed Workflow or a truncated stream closes
 *    `turn.abort` from flush(), NEVER success. (A completed Workflow flushing
 *    abort is step 1's disclosed known gap; the host-completion signal of
 *    §8.0 obligation 4 cures it in step 2.)
 *  - SUCCESS: a plain LlmAgent run closes success.
 * Every class: needsResync false, exactly one terminal per opened turn, and no
 * event targets a turn after its terminal.
 *
 * Step 2 (draft.4 §8.0 item 26 + host obligation 4) adds:
 *  - the answer-id rule: each ask's toolCallId is its adk_request_* call id;
 *  - credential → auth / confirmation → approval (wf-functionnode-credential
 *    is now a PAUSE);
 *  - the sentinel-fed close: with `createAdkNormalizer({ hostCompletion: true })`
 *    and `{type:"__host_complete__"}` after the natives, a completed run closes
 *    success from push(), and the two plain-plane parks fold clean.
 * Two success-close engine shapes (SUCCESS_CLOSE_SHAPES) go on after a success
 * close: without the opt-in what follows opens the next turn. They are a
 * success-close class, not a pause class.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgEvent, Reducer, type JsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { HOST_COMPLETE_MARKER, replayNatives, splitHostCompleteMarker } from "./replay.js";

const E2E = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(E2E, "fixtures", "adk-pause");
const CORPUS = join(E2E, "corpus");

type Tagged = { ev: AgEvent; from: "push" | "flush"; invoke: number };
const TERMINALS = new Set(["turn.done", "turn.error", "turn.abort"]);

const load = (name: string): JsonValue[] => JSON.parse(readFileSync(join(DIR, `${name}.native.json`), "utf8")) as JsonValue[];
/** The kept @google/adk 2.1.0 streams of runs that differ at 2.7.0 (fixtures/adk-pause-2.1.0). */
const KEPT_210_DIR = join(DIR, "..", "adk-pause-2.1.0");
const load210 = (name: string): JsonValue[] => JSON.parse(readFileSync(join(KEPT_210_DIR, `${name}.2.1.0.native.json`), "utf8")) as JsonValue[];
/** The pauses that 2.1.0 outlived and 2.7.0 does not: the pausing agent now stops at its pause. */
const KEPT_210: ReadonlySet<string> = new Set(["after-pause-usage-tail", "after-pause-sse-credential"]);
/** A pause the invocation outlives: the kept 2.1.0 stream where 2.7.0 no longer outlives it. */
const loadOutlived = (name: string): JsonValue[] => (KEPT_210.has(name) ? load210(name) : load(name));

const SENTINEL = { type: HOST_COMPLETE_MARKER } as JsonValue;

/** One Normalizer per invoke; every invoke folds into ONE Reducer. With
 *  `hostCompleted`, each invoke is driven with the step-2 opt-in and the
 *  sentinel is pushed after its natives (a normal return). */
function foldWith(hostCompleted: boolean, ...invokes: JsonValue[][]): { r: Reducer; tagged: Tagged[] } {
  const r = new Reducer();
  const tagged: Tagged[] = [];
  invokes.forEach((natives, invoke) => {
    const n = createAdkNormalizer(hostCompleted ? { hostCompletion: true } : {});
    const feed = hostCompleted ? [...natives, SENTINEL] : natives;
    for (const f of feed) for (const ev of n.push(f)) tagged.push({ ev, from: "push", invoke });
    for (const ev of n.flush()) tagged.push({ ev, from: "flush", invoke });
  });
  for (const t of tagged) r.push(t.ev);
  return { r, tagged };
}
const fold = (...invokes: JsonValue[][]) => foldWith(false, ...invokes);

/** The ids of the reserved adk_request_* calls in a native stream (item 26's answer ids). */
function reservedCallIds(natives: JsonValue[]): string[] {
  const ids: string[] = [];
  for (const e of natives) {
    const parts = ((e as { content?: { parts?: unknown[] } }).content?.parts ?? []) as Array<{ functionCall?: { name?: string; id?: string } }>;
    for (const p of parts) {
      const name = p.functionCall?.name;
      if (typeof name === "string" && name.startsWith("adk_request_") && typeof p.functionCall?.id === "string") ids.push(p.functionCall.id);
    }
  }
  return [...new Set(ids)];
}

const terminals = (tagged: Tagged[]): Tagged[] => tagged.filter((t) => TERMINALS.has(t.ev.type));
const turnOf = (ev: AgEvent): string | undefined => (ev as { turnId?: string }).turnId;

/** Every opened turn has exactly one terminal, and no event targets a turn after it. */
function expectOneTerminalAndNothingAfter(tagged: Tagged[]): void {
  const opened = new Set(tagged.filter((t) => t.ev.type === "turn.start").map((t) => turnOf(t.ev)!));
  const closes = new Map<string, number>();
  for (const t of terminals(tagged)) closes.set(turnOf(t.ev)!, (closes.get(turnOf(t.ev)!) ?? 0) + 1);
  for (const id of opened) expect(closes.get(id), `turn ${id} terminals`).toBe(1);
  const closed = new Set<string>();
  for (const t of tagged) {
    const id = turnOf(t.ev);
    if (id !== undefined) expect(closed.has(id), `${t.ev.type} targets closed turn ${id}`).toBe(false);
    if (TERMINALS.has(t.ev.type) && id !== undefined) closed.add(id);
  }
}

type Outcome = { type?: string; asks?: unknown[] };
const outcomeOf = (ev: AgEvent): Outcome => ((ev as { outcome?: Outcome }).outcome ?? {});

const PAUSE = ["wf-pause", "plain-confirmation", "plain-credential", "plain-credential-authuri", "plain-request-input", "wf-functionnode-credential"] as const;
/** Completed runs: turn.abort at flush on the legacy path; success from push() with the sentinel. */
const COMPLETED = ["wf-complete", "wf-terminal-llm", "wf-functionnode-only"] as const;
/** Truncated streams: never success (a host never feeds the sentinel after an abnormal end). */
const TRUNCATED = ["truncated-after-classify", "truncated-after-spike-final"] as const;
const ABORT_AT_FLUSH = [...COMPLETED, ...TRUNCATED] as const;
const SUCCESS = ["nodetool-in-llmagent"] as const;
/** Success-close engine shapes: a success close precedes more of the
 *  invocation (a SequentialAgent root's next agent,
 *  after-agent callback content). Not a pause class. */
const SUCCESS_CLOSE_SHAPES = ["known-gap-sequential-root", "known-gap-after-agent-callback"] as const;
/** Pauses the invocation outlives: an ADK event follows the pause end in the
 *  same invocation and carries state and content (adk-pause-fixtures.gen.test.ts,
 *  GEN_ADK_PAUSE_FOLLOW). The usage-tail and SSE-credential shapes are
 *  2.1.0's (KEPT_210); the other four outlive the pause at 2.7.0 too. */
const AFTER_PAUSE = [
  "after-pause-usage-tail",
  "after-pause-callback",
  "after-pause-sequential",
  "after-pause-input-callback",
  // A confirmation in a non-last SequentialAgent sub-agent, and a credential
  // request under streamingMode "sse" through ADK's own streaming aggregator.
  "after-pause-sequential-confirmation",
  "after-pause-sse-credential",
] as const;

describe("ADK pause / completion closure (§10 item 25, step-1 scope)", () => {
  it("the fixture set is complete (non-vacuity)", () => {
    const have = readdirSync(DIR).filter((f) => f.endsWith(".native.json")).map((f) => f.replace(".native.json", "")).sort();
    const want = [...PAUSE, ...ABORT_AT_FLUSH, ...SUCCESS, ...SUCCESS_CLOSE_SHAPES, ...AFTER_PAUSE, "wf-pause-resume.invoke1", "wf-pause-resume.invoke2"].sort();
    expect(have).toEqual(want);
  });

  for (const name of PAUSE) {
    it(`${name}: closes paused at the invocation's end (flush() without the opt-in), one ask per pending request, no park`, () => {
      const { r, tagged } = fold(load(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const [term] = terminals(tagged);
      expect(term?.ev.type).toBe("turn.done");
      expect(term?.from).toBe("flush");
      expect(outcomeOf(term!.ev).type).toBe("paused");
      expect((term!.ev as { finishReason?: string }).finishReason).toBe("paused");
      expect(outcomeOf(term!.ev).asks).toHaveLength(1);
      expect(tagged.filter((t) => t.ev.type === "hitl.ask")).toHaveLength(1);
      // item 26 answer-id rule: the ask is keyed by the reserved call's id.
      const natives = load(name);
      const ids = reservedCallIds(natives);
      expect(ids).toHaveLength(1);
      expect((outcomeOf(term!.ev).asks?.[0] as { toolCallId?: string }).toolCallId).toBe(ids[0]);
      // With the sentinel fed the pause closes paused from push() on it, exactly once.
      const hc = foldWith(true, natives);
      expect(hc.r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(hc.tagged);
      expect(outcomeOf(terminals(hc.tagged)[0]!.ev).type).toBe("paused");
    });
  }

  for (const name of COMPLETED) {
    it(`${name}: with the host-completion sentinel fed, closes success from push() (step 2, obligation 4)`, () => {
      const { r, tagged } = foldWith(true, load(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const [term] = terminals(tagged);
      expect(term?.ev.type).toBe("turn.done");
      expect(term?.from).toBe("push");
      expect(outcomeOf(term!.ev).type).toBe("success");
    });
  }

  for (const name of ABORT_AT_FLUSH) {
    it(`${name}: closes turn.abort from flush(), never success, no park`, () => {
      const { r, tagged } = fold(load(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const [term] = terminals(tagged);
      expect(term?.ev.type).toBe("turn.abort");
      expect(term?.from).toBe("flush");
      expect(tagged.some((t) => t.ev.type === "turn.done" && outcomeOf(t.ev).type === "success")).toBe(false);
    });
  }

  for (const name of SUCCESS) {
    it(`${name}: a plain LlmAgent run (nodeInfo from a NodeTool inside it) closes success, no park`, () => {
      const { r, tagged } = fold(load(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const [term] = terminals(tagged);
      expect(term?.ev.type).toBe("turn.done");
      expect(outcomeOf(term!.ev).type).toBe("success");
    });
  }

  it("wf-pause-resume: the pause and its resume (two invokes, two Normalizers) fold in ONE Reducer without parking", () => {
    const { r, tagged } = fold(load("wf-pause-resume.invoke1"), load("wf-pause-resume.invoke2"));
    expect(r.needsResync).toBe(false);
    expectOneTerminalAndNothingAfter(tagged);
    const terms = terminals(tagged);
    expect(terms.map((t) => [t.invoke, t.ev.type, t.from])).toEqual([
      [0, "turn.done", "flush"],
      [1, "turn.abort", "flush"],
    ]);
    expect(outcomeOf(terms[0]!.ev).type).toBe("paused");
    expect(r.result().turns).toHaveLength(2);
  });

  for (const name of SUCCESS_CLOSE_SHAPES) {
    it(`success-close shape without the opt-in: ${name} closes success from push(), and the content after the close opens the next turn`, () => {
      const { r, tagged } = fold(load(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const terms = terminals(tagged);
      expect(terms).toHaveLength(2);
      expect([terms[0]?.ev.type, terms[0]?.from]).toEqual(["turn.done", "push"]);
      expect(outcomeOf(terms[0]!.ev).type).toBe("success");
      expect((terms[1]!.ev as { turnId?: string }).turnId).toBe(`${(terms[0]!.ev as { turnId?: string }).turnId}_g1`);
      // The next turn closes by its own final response, else as a truncation.
      if (terms[1]?.from === "push") expect(outcomeOf(terms[1].ev).type).toBe("success");
      else expect(terms[1]?.ev.type).toBe("turn.abort");
    });

    it(`${name}: success-close shape — with the sentinel fed it folds clean and closes success from push()`, () => {
      const { r, tagged } = foldWith(true, load(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const [term] = terminals(tagged);
      expect(term?.from).toBe("push");
      expect(outcomeOf(term!.ev).type).toBe("success");
    });
  }
});

describe("pauses the invocation outlives (§8.0 item 26: the paused close at the invocation's end)", () => {
  it("after-pause-usage-tail at 2.1.0, without the opt-in: the paused close carries the invocation's usage, both usage-only reports (natives #3 and #5)", () => {
    const { r, tagged } = fold(load210("after-pause-usage-tail"));
    expect(r.needsResync).toBe(false);
    const [term] = terminals(tagged);
    expect(term?.from).toBe("flush");
    expect((term!.ev as { usage?: unknown }).usage).toMatchObject({ inputTokens: 24, outputTokens: 6, totalTokens: 30 });
  });

  it("at 2.7.0 the agent stops at its pause: after-pause-usage-tail and after-pause-sse-credential hold no later text, and close paused once, last, from flush() without the opt-in and on the sentinel with it", () => {
    for (const name of KEPT_210)
      for (const hostCompleted of [false, true]) {
        const natives = load(name);
        expect(natives.length, name).toBeLessThan(load210(name).length);
        const { r, tagged } = foldWith(hostCompleted, natives);
        expect(r.needsResync, name).toBe(false);
        expectOneTerminalAndNothingAfter(tagged);
        const terms = terminals(tagged);
        expect(terms, name).toHaveLength(1);
        expect(terms[0]!.from, name).toBe(hostCompleted ? "push" : "flush");
        expect(tagged[tagged.length - 1], name).toBe(terms[0]);
        expect(outcomeOf(terms[0]!.ev).type, name).toBe("paused");
        expect(outcomeOf(terms[0]!.ev).asks, name).toHaveLength(1);
        expect(tagged.some((t) => t.ev.type === "text.delta"), name).toBe(false);
        const reported = natives.reduce<number>((sum, n) => sum + ((n as { usageMetadata?: { totalTokenCount?: number } }).usageMetadata?.totalTokenCount ?? 0), 0);
        expect(reported, name).toBeGreaterThan(0);
        expect((terms[0]!.ev as { usage?: unknown }).usage, name).toMatchObject({ totalTokens: reported });
      }
  });

  /** ADK's random values, masked: ids, timestamps, and UUID-shaped strings at any depth, in keys too. */
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  const masked = (v: JsonValue | undefined, key?: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => masked(x));
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(UUID, "<uuid>"), masked(x, k)]));
    if (key === "id" || key === "invocationId" || key === "timestamp") return "<random>";
    return typeof v === "string" ? v.replace(UUID, "<uuid>") : v;
  };

  it("fixtures/adk-pause-2.1.0 holds the bytes its HASHES.txt pins, each different from the 2.7.0 run beyond ADK's random values; the kept plain-credential run folds as the 2.7.0 one does", () => {
    const pins = readFileSync(join(KEPT_210_DIR, "HASHES.txt"), "utf8").split("\n").filter((l) => l !== "" && !l.startsWith("#")).map((l) => l.split(" "));
    expect(pins.map((p) => p[1])).toEqual(readdirSync(KEPT_210_DIR).filter((f) => f.endsWith(".native.json")).sort());
    for (const [hash, file] of pins) {
      const bytes = readFileSync(join(KEPT_210_DIR, file!));
      const name = file!.replace(".2.1.0.native.json", "");
      expect(createHash("sha256").update(bytes).digest("hex").slice(0, 16), file).toBe(hash);
      expect(JSON.stringify(masked(load210(name))) === JSON.stringify(masked(load(name))), file).toBe(false);
    }
    const types = (n: JsonValue[]) => fold(n).tagged.map((t) => t.ev.type);
    expect(types(load210("plain-credential"))).toEqual(types(load("plain-credential")));
  });

  for (const name of AFTER_PAUSE) {
    const at = KEPT_210.has(name) ? " (the 2.1.0 stream)" : "";
    it(`${name}${at}: without the opt-in, the paused close comes from flush() — one paused terminal, the stream's last event, no park`, () => {
      const { r, tagged } = fold(loadOutlived(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const terms = terminals(tagged);
      expect(terms).toHaveLength(1);
      expect(terms[0]!.from).toBe("flush");
      expect(tagged[tagged.length - 1]).toBe(terms[0]);
      expect(outcomeOf(terms[0]!.ev).type).toBe("paused");
    });

    it(`${name}${at}: with the sentinel fed, the paused close waits for it — one paused terminal, the stream's last event, no park`, () => {
      const { r, tagged } = foldWith(true, loadOutlived(name));
      expect(r.needsResync).toBe(false);
      expectOneTerminalAndNothingAfter(tagged);
      const terms = terminals(tagged);
      expect(terms).toHaveLength(1);
      expect(terms[0]!.from).toBe("push");
      expect(tagged[tagged.length - 1]).toBe(terms[0]);
      expect(outcomeOf(terms[0]!.ev).type).toBe("paused");
      expect((terms[0]!.ev as { finishReason?: string }).finishReason).toBe("paused");
      expect(outcomeOf(terms[0]!.ev).asks).toHaveLength(1);
      // The invocation's later content lands inside the paused turn.
      const closeAt = tagged.indexOf(terms[0]!);
      expect(tagged.slice(0, closeAt).some((t) => t.ev.type === "text.delta")).toBe(true);
    });
  }
});

describe("replay: the recorded host-completion marker (draft.4 §8.0 host obligation 4)", () => {
  const marker = { type: HOST_COMPLETE_MARKER } as JsonValue;

  it("only a trailing marker line counts: it is split off and reported; a mid-stream one is left alone", () => {
    const events = load("wf-complete");
    expect(splitHostCompleteMarker([...events, marker])).toEqual({ native: events, hostCompleted: true });
    expect(splitHostCompleteMarker(events)).toEqual({ native: events, hostCompleted: false });
    const mid = [events[0]!, marker, ...events.slice(1)];
    expect(splitHostCompleteMarker(mid)).toEqual({ native: mid, hostCompleted: false });
    const extraKey = [...events, { type: HOST_COMPLETE_MARKER, at: 1 } as JsonValue];
    expect(splitHostCompleteMarker(extraKey).hostCompleted).toBe(false);
  });

  const adkGoldens = readdirSync(CORPUS).filter((d) => {
    try {
      readFileSync(join(CORPUS, d, "adk.native.json"));
      return true;
    } catch {
      return false;
    }
  });

  // Goldens whose run has NO in-band terminal, where the marker is what closes
  // it (the live workflow captures): without it a completed Workflow
  // flushes turn.abort; with it the facet closes success from push(). Every
  // other ADK golden ends on an in-band close, which the marker leaves as is.
  const MARKER_CLOSES = new Set(["workflow-complete-gemini38"]);
  // Streamed runs of @google/adk 2.6.0 that send an empty final response after a
  // tool's response. In the first the model's answer follows it: without the
  // marker that is the next turn, with it the run is one turn. In the second
  // (an agent with an outputKey) ADK ends the run there. In both a split model
  // call counts once only with the marker's opt-in.
  const SPLIT_CALL = ["sse-text-tool-gemini38", "sse-text-tool-outputkey-gemini38"];

  // The bare natives of a golden: a cassette captured since the live workflow
  // captures records the marker itself (capture-cli sets hostCompletion for adk).
  const bareNatives = (d: string): { native: JsonValue[]; recorded: boolean } => {
    const split = splitHostCompleteMarker(
      JSON.parse(readFileSync(join(CORPUS, d, "adk.native.json"), "utf8")) as JsonValue[],
    );
    return { native: split.native, recorded: split.hostCompleted };
  };

  it(`the ADK goldens with an in-band close (${adkGoldens.length - MARKER_CLOSES.size - SPLIT_CALL.length} of ${adkGoldens.length}) replay byte-identically with and without a trailing marker (it drives the hostCompletion opt-in; the golden close is the same event at the same seq)`, async () => {
    expect(adkGoldens.length).toBeGreaterThan(0);
    for (const d of adkGoldens.filter((g) => !MARKER_CLOSES.has(g) && !SPLIT_CALL.includes(g))) {
      const { native } = bareNatives(d);
      const plain = await replayNatives(native, "adk");
      const marked = await replayNatives([...native, marker], "adk");
      expect(marked.hostCompleted, d).toBe(true);
      expect(plain.hostCompleted, d).toBe(false);
      expect(JSON.stringify(marked.agjson), d).toBe(JSON.stringify(plain.agjson));
      expect(marked.report, d).toEqual(plain.report);
    }
  });

  it("a live streamed run that goes on after an empty final response is two turns without the marker and one with it, and each fold holds the answer", async () => {
    const ends = (agjson: JsonValue[]) =>
      agjson
        .map((e) => e as { type: string; turnId?: string; outcome?: { type: string }; usage?: { inputTokens?: number } })
        .filter((e) => /^turn\.(done|error|abort)$/.test(e.type))
        .map((e) => ({ turn: e.turnId, end: `${e.type}:${e.outcome?.type}`, input: e.usage?.inputTokens }));
    const read = (agjson: JsonValue[]) => {
      const r = new Reducer();
      for (const e of agjson) r.push(AgEvent.parse(e));
      return { resync: r.needsResync, texts: r.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))).join("") };
    };
    for (const d of SPLIT_CALL) {
      expect(adkGoldens, d).toContain(d);
      const { native } = bareNatives(d);
      const plain = await replayNatives(native, "adk");
      const marked = await replayNatives([...native, marker], "adk");
      const [one, ...none] = ends(marked.agjson);
      expect(none, d).toEqual([]);
      expect(one?.end, d).toBe("turn.done:success");
      const turns = ends(plain.agjson);
      const answered = d === "sse-text-tool-gemini38";
      expect(turns.map((t) => [t.turn, t.end]), d).toEqual([[one?.turn, "turn.done:success"], ...(answered ? [[`${one?.turn}_g1`, "turn.done:success"]] : [])]);
      expect(read(plain.agjson), d).toEqual(read(marked.agjson));
      expect(read(plain.agjson).resync, d).toBe(false);
      // The same tokens, but for the call that ADK's three events repeat.
      expect(turns.reduce((sum, t) => sum + (t.input ?? 0), 0), d).toBeGreaterThan(one?.input ?? 0);
    }
  });

  it("a completed live Workflow closes success only with the marker (without it, the INV-FLUSH abort); its golden records the marker", async () => {
    for (const d of MARKER_CLOSES) {
      expect(adkGoldens, d).toContain(d);
      const { native, recorded } = bareNatives(d);
      expect(recorded, d).toBe(true);
      const plain = await replayNatives(native, "adk");
      const marked = await replayNatives([...native, marker], "adk");
      const closes = (agjson: JsonValue[]) =>
        agjson
          .map((e) => e as { type: string; outcome?: { type: string } })
          .filter((e) => e.type === "turn.done" || e.type === "turn.abort")
          .map((e) => (e.type === "turn.done" ? `done:${e.outcome?.type}` : "abort"));
      expect(closes(plain.agjson), d).toEqual(["abort"]);
      expect(closes(marked.agjson), d).toEqual(["done:success"]);
      // The census sees the difference too: the abort has no home for the
      // model's native finishReason "STOP"; the marker's success close maps it.
      expect(marked.report, d).toEqual({ drops: [], newFields: [] });
      expect([...new Set(plain.report.drops.map((x) => `${x.norm}=${String(x.value)}`))], d).toEqual([
        "[*].finishReason=STOP",
      ]);
      const golden = JSON.parse(readFileSync(join(CORPUS, d, "adk.agjson.json"), "utf8")) as JsonValue[];
      expect(JSON.stringify(marked.agjson), d).toBe(JSON.stringify(golden));
    }
  });
});

/** §10 item 47, the ADK pairs: live runs paused on a tool call and resumed by a
 *  second runAsync on the same session (fixtures/adk-resume/, FIXTURES.md). One
 *  Normalizer per invoke, one threadId, one Reducer over both invokes. The
 *  resume's result is a cross-invoke tool result (§5.0 INV-XINV): no tool.start
 *  in the resuming invoke, one final tool.done on the messageId
 *  "<turnId>:<toolCallId>:result", landing in its own role:"tool" message. The
 *  credential run's tool also returned an interim result in the pausing invoke,
 *  so that pair's fold holds two tool-result blocks for the id, one per turn. */
const RESUME_DIR = join(E2E, "fixtures", "adk-resume");
const RESUME_PAIRS = [
  { name: "credential-resume", tool: "read_mail", results: 2 },
  { name: "confirmation-resume", tool: "delete_file", results: 1 },
] as const;
type Ev = AgEvent & { [k: string]: unknown };

function normalizeInvoke(natives: JsonValue[]): Ev[] {
  const n = createAdkNormalizer({ threadId: "th-resume" });
  const out: Ev[] = [];
  for (const f of natives) out.push(...(n.push(f) as Ev[]));
  out.push(...(n.flush() as Ev[]));
  return out;
}
function reduceAll(evs: Ev[]): Reducer {
  const r = new Reducer();
  for (const e of evs) r.push(e);
  return r;
}
/** The id of the run's own tool call (not a reserved adk_request_* call). */
function toolCallIdOf(natives: JsonValue[], tool: string): string {
  const ids: string[] = [];
  for (const e of natives) {
    const parts = ((e as { content?: { parts?: unknown[] } }).content?.parts ?? []) as Array<{ functionCall?: { name?: string; id?: string } }>;
    for (const p of parts) if (p.functionCall?.name === tool && typeof p.functionCall.id === "string") ids.push(p.functionCall.id);
  }
  expect(ids).toHaveLength(1);
  return ids[0]!;
}

describe("§10 item 47 (ADK): a cross-invoke tool result over the live resume pairs", () => {
  it("the resume fixture set is complete (non-vacuity)", () => {
    const have = readdirSync(RESUME_DIR).filter((f) => f.endsWith(".native.json")).sort();
    const want = RESUME_PAIRS.flatMap((p) => [`${p.name}.invoke1.native.json`, `${p.name}.invoke2.native.json`]).sort();
    expect(have).toEqual(want);
  });

  it("item 47 (ADK): a credential- or confirmation-paused run and its resume fold one call and its results across two invokes; the resume's result lands in its own tool-role message on messageId <turnId>:<toolCallId>:result", () => {
    for (const p of RESUME_PAIRS) {
      const load1 = JSON.parse(readFileSync(join(RESUME_DIR, `${p.name}.invoke1.native.json`), "utf8")) as JsonValue[];
      const load2 = JSON.parse(readFileSync(join(RESUME_DIR, `${p.name}.invoke2.native.json`), "utf8")) as JsonValue[];
      const id = toolCallIdOf(load1, p.tool);
      // push() does not throw; every emitted event parses.
      const first = normalizeInvoke(load1);
      const resume = normalizeInvoke(load2);
      for (const e of [...first, ...resume]) expect(() => AgEvent.parse(e), `${p.name} ${e.type}`).not.toThrow();

      const r1 = reduceAll(first);
      const r2 = reduceAll(resume);
      const rPair = reduceAll([...first, ...resume]);
      expect([r1.needsResync, r2.needsResync, rPair.needsResync], p.name).toEqual([false, false, false]);

      // The resuming invoke: no tool.start for the call, exactly one final tool.done,
      // in a turn this invoke opened, on its own new message.
      expect(resume.filter((e) => e.type === "tool.start" && e["toolCallId"] === id), p.name).toHaveLength(0);
      const finals = resume.filter((e) => e.type === "tool.done" && e["toolCallId"] === id && e["more"] !== true);
      expect(finals, p.name).toHaveLength(1);
      const done = finals[0]!;
      const turnId = done["turnId"] as string;
      const starts = (evs: Ev[]) => new Set(evs.filter((e) => e.type === "turn.start").map((e) => e["turnId"] as string));
      expect(starts(resume).has(turnId), p.name).toBe(true);
      expect(starts(first).has(turnId), p.name).toBe(false);
      expect(done["messageId"], p.name).toBe(`${turnId}:${id}:result`);
      const firstMessages = new Set(first.filter((e) => e.type === "message.start").map((e) => e["id"] as string));
      expect(firstMessages.has(done["messageId"] as string), p.name).toBe(false);

      // The resume folded alone: exactly one tool message, on that messageId, holding one result for the call.
      const toolMsgs = r2.result().messages.filter((m) => m.role === "tool");
      expect(toolMsgs, p.name).toHaveLength(1);
      expect(toolMsgs[0]!.id, p.name).toBe(done["messageId"]);
      expect(toolMsgs[0]!.content.filter((b) => b.type === "tool-result" && (b as { toolCallId?: string }).toolCallId === id), p.name).toHaveLength(1);

      // The pausing invoke: its last terminal is the paused close.
      const pausing = first.filter((e) => TERMINALS.has(e.type));
      expect(pausing, p.name).toHaveLength(1);
      expect(pausing[0]!.type, p.name).toBe("turn.done");
      expect(outcomeOf(pausing[0]!).type, p.name).toBe("paused");
      const pausingTurn = pausing[0]!["turnId"] as string;

      // The pair fold: one tool-call, and one result per invoke that returned one, in different turns.
      const res = rPair.result();
      const blocks = (type: string) => res.messages.flatMap((m) => m.content.filter((b) => b.type === type && (b as { toolCallId?: string }).toolCallId === id).map(() => ({ turnId: m.turnId, messageId: m.id, role: m.role })));
      const calls = blocks("tool-call");
      const results = blocks("tool-result");
      expect(calls, p.name).toHaveLength(1);
      expect(calls[0]!.turnId, p.name).toBe(pausingTurn);
      expect(results, p.name).toHaveLength(p.results);
      const resumed = results.filter((b) => b.messageId === done["messageId"]);
      expect(resumed, p.name).toHaveLength(1);
      expect(resumed[0], p.name).toEqual({ turnId, messageId: done["messageId"], role: "tool" });
      expect(resumed[0]!.turnId, p.name).not.toBe(calls[0]!.turnId);

      const pausingDones = first.filter((e) => e.type === "tool.done" && e["toolCallId"] === id);
      if (p.results === 2) {
        // The credential run's interim result: exactly one final tool.done in the pausing
        // turn, kept beside the call in that turn's assistant message (its messageId unpinned).
        expect(pausingDones, p.name).toHaveLength(1);
        expect(pausingDones[0]!["more"], p.name).not.toBe(true);
        expect(pausingDones[0]!["turnId"], p.name).toBe(pausingTurn);
        const placeholder = results.filter((b) => b.messageId !== done["messageId"]);
        expect(placeholder, p.name).toHaveLength(1);
        expect(placeholder[0], p.name).toEqual({ turnId: pausingTurn, messageId: calls[0]!.messageId, role: "assistant" });
      } else {
        expect(pausingDones, p.name).toHaveLength(0);
      }

      // The resume leaves the pausing invoke's turn record as it was.
      expect(res.turns.find((t) => t.turnId === pausingTurn), p.name).toEqual(r1.result().turns.find((t) => t.turnId === pausingTurn));
    }
  });
});
