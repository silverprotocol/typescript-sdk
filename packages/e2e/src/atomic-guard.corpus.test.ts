/**
 * atomic-guard.corpus.test.ts — corpus-scale proofs for the per-native guard
 * (a native that makes push() throw leaves no partial output, 2026-09-24):
 * core withAtomicPush (for the claude / openai / adk facets) and
 * StreamAssembler checkpoint/rollback (used by vercel-ai).
 *
 * 1. Zero fires: replaying every committed native never produces the guard's
 *    `error {message: "normalizer error"}`.
 * 2. Differential: push(prefix, bad, rest) ≡ push(prefix, rest) + ONE error at
 *    bad's position, every later seq +1, over every committed native. "bad"
 *    drives a REAL frame (so it opens and emits) and then throws.
 * 3. Determinism (B): the differential runs with Date.now, Math.random,
 *    crypto.randomUUID and crypto.getRandomValues poisoned, so any future
 *    nondeterminism in a wrapped facet fails loudly.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ingestAgEvents, NORMALIZER_ERROR_MESSAGE, reduce, StreamAssembler, withAtomicPush, type AgEvent, type JsonValue, type Normalizer } from "@silverprotocol/core";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { createPiNormalizer } from "@silverprotocol/pi";
import { overPiRecords } from "./pi-record.js";
import { replayCassette, splitHostCompleteMarker } from "./replay.js";

const CORPUS = join(import.meta.dirname, "..", "corpus");
type Fw = "claude" | "openai" | "adk" | "vercel" | "pi";
function natives(fw: Fw): Array<[string, JsonValue[]]> {
  const out: Array<[string, JsonValue[]]> = [];
  for (const d of readdirSync(CORPUS)) {
    const f = join(CORPUS, d, `${fw}.native.json`);
    try {
      out.push([d, splitHostCompleteMarker(JSON.parse(readFileSync(f, "utf8")) as JsonValue[]).native]);
    } catch {
      /* no cassette for this framework */
    }
  }
  return out;
}
const FACTORY: Record<Exclude<Fw, "vercel">, () => Normalizer> = {
  claude: () => createClaudeNormalizer(),
  // A pinned invokeId, as the vercel legs pin theirs: the default stem is drawn
  // once at CONSTRUCTION (outside withAtomicPush's inner factory), and B
  // poisons randomness to prove no facet push draws any.
  openai: () => createOpenaiNormalizer({ invokeId: "openai" }),
  adk: () => createAdkNormalizer({ invokeId: "adk" }),
  pi: () => overPiRecords(createPiNormalizer({ invokeId: "pi" })),
};
const run = (n: Normalizer, xs: unknown[]): AgEvent[] => [...xs.flatMap((x) => n.push(x)), ...n.flush()];
/** How many events the prefix's pushes emit (no flush: its INV-FLUSH closes are not in the full stream). */
const pushedLen = (n: Normalizer, xs: unknown[]): number => xs.flatMap((x) => n.push(x)).length;
/** INV-OWNER's backfill after `events` (SPEC.md:766), as StreamAssembler
 *  resolves it: turn.start and message.start set it, subagent.start saves it and
 *  moves in, subagent.done restores the saved one (the parent), no close clears it. */
function backfilledOwner(events: AgEvent[]): string | undefined {
  let owner: string | undefined;
  const stack: (string | undefined)[] = [];
  for (const e of events) {
    const t = (e as { turnId?: string }).turnId;
    if ((e.type === "turn.start" || e.type === "message.start") && t !== undefined) owner = t;
    else if (e.type === "subagent.start") {
      stack.push(owner);
      owner = t;
    } else if (e.type === "subagent.done") owner = stack.length > 0 ? stack.pop() : (e as { parentTurnId?: string }).parentTurnId;
  }
  return owner;
}
/** The guard error both options emit carries that owner, when there is one. */
const guardErrorOwner = (prefix: AgEvent[]): Record<string, string> => {
  const t = backfilledOwner(prefix);
  return t === undefined ? {} : { turnId: t };
};
/** No park: the guarded stream passes ingest whole and folds without asking for a resync. */
function expectNoPark(got: AgEvent[], label: string): void {
  const ingested = ingestAgEvents(JSON.parse(JSON.stringify(got)) as JsonValue[]);
  expect(ingested.length, `${label}: ingest kept every event`).toBe(got.length);
  expect(reduce(ingested).needsResync, `${label}: reduce() parked`).toBe(false);
  expect(got.map((e) => e.seq), `${label}: seq contiguous`).toEqual(got.map((_, i) => i));
}
/** The stream without `bad`, with one error at the index its events would have had, later seqs +1. */
function expectedWithError(withoutBad: AgEvent[], at: number, extra: Record<string, string> = {}): unknown[] {
  return [
    ...withoutBad.slice(0, at),
    { type: "error", seq: at, message: NORMALIZER_ERROR_MESSAGE, code: "Error", ...extra },
    ...withoutBad.slice(at).map((e) => ({ ...e, seq: e.seq + 1 })),
  ];
}

describe("the per-native guard over the committed corpus", () => {
  afterEach(() => vi.restoreAllMocks());

  it("fires ZERO times on replay of every committed native (all frameworks)", async () => {
    let cassettes = 0;
    for (const d of readdirSync(CORPUS)) {
      for (const f of readdirSync(join(CORPUS, d)).filter((x) => x.endsWith(".native.json"))) {
        const { agjson } = await replayCassette(join(CORPUS, d, f));
        cassettes++;
        const fired = agjson.filter((e) => (e as { message?: string }).message === NORMALIZER_ERROR_MESSAGE);
        expect(fired, `${d}/${f}`).toEqual([]);
      }
    }
    expect(cassettes).toBeGreaterThanOrEqual(50);
  });

  it("no committed native makes a facet re-call openTurn() on a seen turn while another turn owns (the one owner move withAtomicPush cannot replay)", async () => {
    // StreamAssembler.openTurn() sets #lastTurn even when the turn was already
    // seen and nothing is emitted, so B's replayed owner could differ from the
    // assembler's there (atomic-push.ts JSDoc). The assembler's own checkpoint()
    // exposes seenTurns and lastTurn, so the spy reads the state it acts on.
    const original = StreamAssembler.prototype.openTurn;
    let calls = 0;
    const silentMoves: string[] = [];
    let current = "";
    vi.spyOn(StreamAssembler.prototype, "openTurn").mockImplementation(function (this: StreamAssembler, turnId: string, ...rest: unknown[]) {
      calls++;
      const cp = this.checkpoint();
      if (cp.seenTurns.has(turnId) && cp.lastTurn !== turnId) silentMoves.push(`${current}: ${turnId} (owner was ${String(cp.lastTurn)})`);
      return (original as (...a: unknown[]) => void).call(this, turnId, ...rest);
    });
    // Positive control: the predicate fires on exactly the move it guards.
    current = "control";
    const probe = new StreamAssembler();
    probe.openTurn("T", "th");
    probe.subagentStart("S", "T");
    probe.openTurn("T", "th"); // seen, owner is S: a silent move to T
    expect(silentMoves).toEqual(["control: T (owner was S)"]);
    silentMoves.length = 0;
    calls = 0;
    for (const d of readdirSync(CORPUS)) {
      for (const f of readdirSync(join(CORPUS, d)).filter((x) => x.endsWith(".native.json"))) {
        current = `${d}/${f}`;
        await replayCassette(join(CORPUS, d, f));
      }
    }
    expect(calls).toBeGreaterThan(50);
    expect(silentMoves).toEqual([]);
  });

  for (const fw of ["claude", "openai", "adk", "pi"] as const) {
    it(`B, ${fw}: push(prefix, bad, rest) ≡ push(prefix, rest) + one error, +1 renumbered; clock and randomness poisoned`, () => {
      vi.spyOn(Date, "now").mockImplementation(() => { throw new Error("Date.now in a facet"); });
      vi.spyOn(Math, "random").mockImplementation(() => { throw new Error("Math.random in a facet"); });
      vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => { throw new Error("randomUUID in a facet"); });
      vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(() => { throw new Error("getRandomValues in a facet"); });
      const all = natives(fw);
      expect(all.length).toBeGreaterThan(0);
      let emittedBeforeThrow = 0;
      let emittingK = 0;
      let long = 0; // natives with enough frames for a middle one
      let owned = 0; // cases whose error names an owner turn
      for (const [name, frames] of all) {
        if (frames.length < 3) continue;
        long++;
        // bad = the first frame from the midpoint on that emits, so the throw discards real partial output.
        const probe = FACTORY[fw]();
        const emits = frames.map((x) => probe.push(x).length);
        const mid = Math.floor(frames.length / 2);
        const found = emits.findIndex((c, i) => i >= mid && c > 0);
        const k = found >= 0 ? found : mid;
        if (found >= 0) emittingK++;
        const without = [...frames.slice(0, k), ...frames.slice(k + 1)];
        const reference = run(FACTORY[fw](), without);
        const at = pushedLen(FACTORY[fw](), frames.slice(0, k));
        const BAD = { __bad: frames[k] };
        const wrapped = withAtomicPush(() => {
          const f = FACTORY[fw]();
          return {
            push: (n: unknown) => {
              if (n !== null && typeof n === "object" && "__bad" in n) {
                if (f.push((n as { __bad: unknown }).__bad).length > 0) emittedBeforeThrow++; // really drives the frame
                throw new Error(`SECRET_marker ${JSON.stringify(n).slice(0, 40)}`);
              }
              return f.push(n);
            },
            flush: () => f.flush(),
          };
        });
        const got = run(wrapped, [...frames.slice(0, k), BAD, ...frames.slice(k + 1)]);
        const owner = guardErrorOwner(reference.slice(0, at));
        if (owner["turnId"] !== undefined) owned++;
        expect(got, `${fw} ${name} k=${k}`).toEqual(expectedWithError(reference, at, owner));
        expectNoPark(got, `${fw} ${name}`);
        expect(JSON.stringify(got)).not.toContain("SECRET_");
      }
      expect(emittedBeforeThrow, fw).toBe(emittingK);
      expect(owned, `${fw}: errors with an owner turn`).toBeGreaterThan(emittingK / 2);
      expect(emittingK, fw).toBe(long);
    });
  }

  it("A, vercel: a throw after the first assembler call of a start-step ≡ the stream without it + one error", () => {
    const all = natives("vercel");
    expect(all.length).toBeGreaterThan(0);
    const methods = Object.getOwnPropertyNames(StreamAssembler.prototype).filter(
      (m) => !["constructor", "drain", "flush", "checkpoint", "rollback"].includes(m),
    ) as Array<keyof StreamAssembler>;
    for (const [name, frames] of all) {
      const k = frames.findIndex((f) => (f as { type?: string }).type === "start-step");
      expect(k, name).toBeGreaterThanOrEqual(0);
      const without = [...frames.slice(0, k), ...frames.slice(k + 1)];
      const reference = run(createVercelNormalizer({ invokeId: "vercel" }), without);
      const at = pushedLen(createVercelNormalizer({ invokeId: "vercel" }), frames.slice(0, k));
      const n = createVercelNormalizer({ invokeId: "vercel" });
      const got: AgEvent[] = [];
      for (const [i, f] of frames.entries()) {
        if (i !== k) {
          got.push(...n.push(f));
          continue;
        }
        let calls = 0;
        const spies = methods.map((m) => {
          const proto = StreamAssembler.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
          const original = proto[m as string]!;
          return vi.spyOn(proto, m as string).mockImplementation(function (this: StreamAssembler, ...args: unknown[]) {
            calls++;
            if (calls === 2) throw new Error("SECRET_marker after an open");
            return original.apply(this, args);
          });
        });
        got.push(...n.push({ ...(f as object), secret: "SECRET_native" }));
        spies.forEach((s) => s.mockRestore());
        expect(calls, `${name}: the throw came after an open`).toBeGreaterThanOrEqual(2);
      }
      got.push(...n.flush());
      expect(got, name).toEqual(expectedWithError(reference, at, guardErrorOwner(reference.slice(0, at))));
      expectNoPark(got, `vercel ${name}`);
      expect(JSON.stringify(got)).not.toContain("SECRET_");
    }
  });

  // The legs above wrap a facet from outside, so the facet's OWN guard never rebuilds there. Here
  // the fault is planted inside it: the assembler's drain(), which every facet's push ends with,
  // throws once. So the rebuild runs from what that facet's journal remembers.
  for (const fw of ["claude", "openai", "adk", "pi"] as const) {
    it(`${fw}: a fault at EVERY native of every recording ≡ the recording without that native + one error`, () => {
      const drain = StreamAssembler.prototype.drain;
      let armed = false;
      vi.spyOn(StreamAssembler.prototype, "drain").mockImplementation(function (this: StreamAssembler) {
        const out = drain.call(this);
        if (armed) {
          armed = false;
          throw new Error("SECRET_planted");
        }
        return out;
      });
      const make = fw === "claude" ? () => createClaudeNormalizer({ invokeId: "claude" }) : FACTORY[fw];
      let places = 0;
      for (const [name, frames] of natives(fw)) {
        for (let k = 0; k < frames.length; k++) {
          const reference = run(make(), [...frames.slice(0, k), ...frames.slice(k + 1)]);
          const n = make();
          const got: AgEvent[] = [];
          let at = 0;
          for (const [i, frame] of frames.entries()) {
            if (i === k) at = got.length;
            armed = i === k;
            got.push(...n.push(frame));
            expect(armed, `${fw} ${name} k=${k}: the fault fired`).toBe(false);
          }
          got.push(...n.flush());
          places++;
          expect((got[at] as { message?: string }).message, `${fw} ${name} k=${k}`).toBe(NORMALIZER_ERROR_MESSAGE);
          const rest = [...got.slice(0, at), ...got.slice(at + 1).map((e) => ({ ...e, seq: e.seq - 1 }))];
          if (JSON.stringify(rest) !== JSON.stringify(reference)) expect(rest, `${fw} ${name} k=${k}`).toEqual(reference);
        }
      }
      expect(places).toBeGreaterThan(100);
    }, 240_000);
  }
});
