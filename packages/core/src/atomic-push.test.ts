import { afterEach, describe, expect, it, vi } from "vitest";
import { toJsonValueSafe } from "./wire.js";
import { REQUEST_FAILED } from "./failure.js";
import { AgEvent } from "./agjson.js";
import { Reducer } from "./reduce.js";
import { StreamAssembler, type Normalizer } from "./stream-assembler.js";
import { withAtomicPush, NORMALIZER_ERROR_MESSAGE, normalizerErrorCode } from "./atomic-push.js";

/** A small deterministic facet over StreamAssembler, with injectable throws. */
type Toy = { t: string; [k: string]: unknown };
function createToy(opts: { throwOnFlush?: boolean } = {}): Normalizer {
  const a = new StreamAssembler();
  return {
    push(native: unknown): AgEvent[] {
      const n = native as Toy;
      switch (n.t) {
        case "turn":
          a.openTurn(n["id"] as string, "th");
          break;
        case "msg":
          a.openMessage({ id: n["id"] as string, role: "assistant", turnId: n["turn"] as string, threadId: "th" });
          break;
        case "text":
          a.textStart(n["id"] as string, n["msg"] as string);
          a.textDelta(n["id"] as string, n["msg"] as string, n["s"] as string);
          a.textEnd(n["id"] as string, n["msg"] as string);
          break;
        case "sub":
          a.subagentStart(n["id"] as string, n["parent"] as string);
          break;
        case "subdone":
          a.subagentDone(n["id"] as string, n["parent"] as string);
          break;
        case "boom": // throws before emitting anything
          throw new RangeError("SECRET_boom");
        case "assembler-guard-error": // option A's guard error, emitted through the assembler (default backfill)
          a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "RangeError" });
          break;
        case "boom-after-open": // opens a message, then throws: the batch must vanish
          a.openMessage({ id: n["id"] as string, role: "assistant", turnId: n["turn"] as string, threadId: "th" });
          a.textStart(`${n["id"] as string}:b`, n["id"] as string);
          throw new Error(`SECRET_error_marker ${JSON.stringify(n)}`);
        case "end":
          a.closeMessage(n["msg"] as string);
          break;
        case "done":
          a.closeTurnDone(n["turn"] as string, { outcome: { type: "success" }, finishReason: "stop" });
          break;
        default:
          break;
      }
      return a.drain();
    },
    flush(): AgEvent[] {
      if (opts.throwOnFlush) throw new TypeError("SECRET_flush_marker");
      return a.flush();
    },
  };
}
const run = (n: Normalizer, natives: unknown[]): AgEvent[] => [...natives.flatMap((x) => n.push(x)), ...n.flush()];
const fold = (evs: AgEvent[]) => {
  const r = new Reducer();
  for (const e of evs) r.push(e);
  return r;
};
const seqs = (evs: AgEvent[]) => evs.map((e) => e.seq);
const contiguous = (evs: AgEvent[]) => seqs(evs).every((s, i) => s === i);

const PREFIX: Toy[] = [
  { t: "turn", id: "T" },
  { t: "msg", id: "M1", turn: "T" },
  { t: "text", id: "X1", msg: "M1", s: "hello" },
];
const BAD: Toy = { t: "boom-after-open", id: "M2", turn: "T", secret: "SECRET_native_marker" };
const REST: Toy[] = [
  { t: "text", id: "X2", msg: "M1", s: "world" },
  { t: "end", msg: "M1" },
  { t: "done", turn: "T" },
];

/** The differential expectation: the stream WITHOUT `bad`, with ONE error at its
 *  position and every later seq shifted by +1. */
function expected(atIndexOfBad: number, withoutBad: AgEvent[], code: string, turnId?: string): AgEvent[] {
  const errorSeq = atIndexOfBad;
  return [
    ...withoutBad.slice(0, atIndexOfBad),
    { type: "error", seq: errorSeq, ...(turnId !== undefined ? { turnId } : {}), message: NORMALIZER_ERROR_MESSAGE, code },
    ...withoutBad.slice(atIndexOfBad).map((e) => ({ ...e, seq: e.seq + 1 })),
  ];
}

describe("withAtomicPush (per-native atomicity; the 2026-09-24 guard ruling, option B)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("differential: push(prefix, bad, rest) ≡ push(prefix, rest) + one error at bad's position; the +1 renumbering is explicit", () => {
    const reference = run(createToy(), [...PREFIX, ...REST]);
    const refPrefixLen = run(createToy(), PREFIX).filter((e) => e.type !== "turn.abort" && e.type !== "message.end").length;
    const got = run(withAtomicPush(() => createToy()), [...PREFIX, BAD, ...REST]);
    expect(got).toEqual(expected(refPrefixLen, reference, "Error", "T")); // thrown inside the open turn T
    expect(contiguous(got)).toBe(true);
    // The half-opened M2 never reaches the wire.
    expect(JSON.stringify(got)).not.toContain('"M2"');
  });

  it("the throw after an open leaves no park, INV-MSG and INV-BLOCK hold", () => {
    const got = run(withAtomicPush(() => createToy()), [...PREFIX, BAD, ...REST]);
    const r = fold(got);
    expect(r.needsResync).toBe(false);
    const res = r.result();
    expect(res.messages.map((m) => m.id)).toEqual(["M1"]);
    expect(res.messages[0]?.content.map((b) => (b as { text?: string }).text)).toEqual(["hello", "world"]);
    expect(res.turns.map((t) => t.turnId)).toEqual(["T"]);
  });

  it("the error's owner is INV-OWNER's backfill (SPEC.md:766): none before any turn, the last-opened turn, the PARENT restored when a subagent closes, the closed turn after the terminal", () => {
    const errors = (natives: Toy[]) =>
      run(withAtomicPush(() => createToy()), natives)
        .filter((e) => e.type === "error")
        .map((e) => (e as { turnId?: string }).turnId ?? "(none)");
    const BOOM: Toy = { t: "boom" };
    expect(
      errors([
        BOOM, // before any turn
        { t: "turn", id: "T" },
        BOOM, // T
        { t: "sub", id: "S", parent: "T" },
        BOOM, // the subagent S, last opened
        { t: "subdone", id: "S", parent: "T" },
        BOOM, // S closed: the parent T is restored
        { t: "done", turn: "T" },
        BOOM, // after the last turn closed: still T
      ]),
    ).toEqual(["(none)", "T", "S", "T", "T"]);
  });

  it("A ≡ B byte-for-byte after EVERY prefix of a nesting script: before, inside, across a subagent close and after the terminal", () => {
    const script: Toy[] = [
      { t: "turn", id: "T" },
      { t: "msg", id: "M1", turn: "T" },
      { t: "sub", id: "S", parent: "T" },
      { t: "msg", id: "M2", turn: "S" },
      { t: "end", msg: "M2" },
      { t: "msg", id: "M3", turn: "T" }, // a parent-turn message while S is open: S stays the one opened last
      { t: "end", msg: "M3" },
      { t: "subdone", id: "S", parent: "T" },
      { t: "end", msg: "M1" },
      { t: "done", turn: "T" },
      { t: "turn", id: "U" },
      { t: "done", turn: "U" },
    ];
    const owners: string[] = [];
    for (let k = 0; k <= script.length; k++) {
      const prefix = script.slice(0, k);
      const viaAssembler = createToy();
      const a = [...prefix, { t: "assembler-guard-error" }].flatMap((n) => viaAssembler.push(n)).find((e) => e.type === "error");
      const wrapped = withAtomicPush(() => createToy());
      const b = [...prefix, { t: "boom" }].flatMap((n) => wrapped.push(n)).find((e) => e.type === "error");
      expect(JSON.stringify(b), `after ${k} natives`).toBe(JSON.stringify(a));
      owners.push((b as { turnId?: string }).turnId ?? "(none)");
    }
    expect(owners).toEqual(["(none)", "T", "T", "S", "S", "S", "S", "S", "T", "T", "T", "U", "U"]);
  });

  it("the error serializes byte-for-byte like an assembler-emitted guard error (vercel-ai's; google-adk's in 0.6.x)", () => {
    const a = new StreamAssembler();
    a.openTurn("T", "th");
    a.emit({ type: "error", message: NORMALIZER_ERROR_MESSAGE, code: "RangeError" });
    const viaAssembler = a.drain().find((e) => e.type === "error")!;
    const got = run(withAtomicPush(() => createToy()), [{ t: "turn", id: "T" }, { t: "boom" }]);
    const viaWrapper = got.find((e) => e.type === "error")!;
    expect(JSON.stringify(viaWrapper)).toBe(JSON.stringify(viaAssembler));
    expect(Object.keys(viaWrapper)).toEqual(["type", "message", "code", "turnId", "seq"]);
  });

  it("neither the error's message nor the native reaches the wire: only the constructor name", () => {
    const got = run(withAtomicPush(() => createToy()), [...PREFIX, BAD, ...REST]);
    expect(JSON.stringify(got)).not.toContain("SECRET_");
    expect(got.filter((e) => e.type === "error")).toEqual([
      expect.objectContaining({ message: NORMALIZER_ERROR_MESSAGE, code: "Error" }),
    ]);
  });

  it("two throws: seq stays ascending and gap-free and never repeats (+1 per error)", () => {
    const bad2: Toy = { ...BAD, id: "M3" };
    const got = run(withAtomicPush(() => createToy()), [...PREFIX, BAD, { t: "text", id: "X2", msg: "M1", s: "a" }, bad2, ...REST.slice(1)]);
    expect(contiguous(got)).toBe(true);
    expect(got.filter((e) => e.type === "error")).toHaveLength(2);
    expect(fold(got).needsResync).toBe(false);
  });

  it("no throw: the inner's events come back unchanged (same references)", () => {
    const inner = createToy();
    const pushes: AgEvent[][] = [];
    const wrapped = withAtomicPush(() => ({
      push: (n) => {
        const out = inner.push(n);
        pushes.push(out);
        return out;
      },
      flush: () => inner.flush(),
    }));
    for (const [i, n] of [...PREFIX, ...REST].entries()) {
      const out = wrapped.push(n);
      out.forEach((e, j) => expect(e).toBe(pushes[i]?.[j]));
    }
  });

  it("flush() that throws: error, then the wrapper closes what the consumer saw open (INV-FLUSH), no throw", () => {
    const got = run(withAtomicPush(() => createToy({ throwOnFlush: true })), PREFIX);
    expect(got.map((e) => e.type).slice(-3)).toEqual(["error", "message.end", "turn.abort"]);
    expect(JSON.stringify(got)).not.toContain("SECRET_");
    expect(got.find((e) => e.type === "error")).toMatchObject({ code: "TypeError", turnId: "T" });
    expect(contiguous(got)).toBe(true);
    expect(fold(got).needsResync).toBe(false);
  });

  it.each([{ normalize: true }, { normalize: false }])("the journal holds COPIES (%o): a host mutating a pushed JSON native later cannot skew a rebuild", (opts) => {
    const natives: Toy[] = structuredClone([...PREFIX]);
    const wrapped = withAtomicPush(() => createToy(), opts);
    const got: AgEvent[] = [];
    for (const n of natives) got.push(...wrapped.push(n));
    for (const n of natives) n["id"] = "MUTATED"; // host mutation after push
    for (const n of [BAD, ...REST]) got.push(...wrapped.push(n));
    got.push(...wrapped.flush());
    expect(JSON.stringify(got)).not.toContain("MUTATED");
    expect(fold(got).needsResync).toBe(false);
  });

  it("determinism is pinned: a poisoned clock and poisoned randomness during the re-drive change nothing", () => {
    const clean = run(withAtomicPush(() => createToy()), [...PREFIX, BAD, ...REST]);
    vi.spyOn(Date, "now").mockImplementation(() => {
      throw new Error("Date.now called during a rebuild");
    });
    vi.spyOn(Math, "random").mockImplementation(() => {
      throw new Error("Math.random called during a rebuild");
    });
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
      throw new Error("randomUUID called during a rebuild");
    });
    vi.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(() => {
      throw new Error("getRandomValues called during a rebuild");
    });
    const poisoned = run(withAtomicPush(() => createToy()), [...PREFIX, BAD, ...REST]);
    expect(poisoned).toEqual(clean);
  });

  it("a throw during the rebuild itself (double fault) is caught: push() still never throws", () => {
    let builds = 0;
    const wrapped = withAtomicPush(() => {
      builds++;
      const inner = createToy();
      return {
        push: (n) => {
          if (builds > 1 && (n as Toy).t === "msg") throw new RangeError("rebuild fault");
          return inner.push(n);
        },
        flush: () => inner.flush(),
      };
    });
    const got: AgEvent[] = [];
    expect(() => {
      for (const n of [...PREFIX, BAD, ...REST]) got.push(...wrapped.push(n));
      got.push(...wrapped.flush());
    }).not.toThrow();
    expect(got.filter((e) => e.type === "error").length).toBeGreaterThanOrEqual(1);
  });

  it("normalizerErrorCode: the constructor name only", () => {
    expect(normalizerErrorCode(new TypeError("SECRET_x"))).toBe("TypeError");
    expect(normalizerErrorCode(new (class MyErr extends Error {})("y"))).toBe("MyErr");
    expect(normalizerErrorCode("a string")).toBe("NonError");
  });
});

describe("withAtomicPush: an emitted event shares no object with the pushed native", () => {
  /** A facet that carries the native's own nested object on the wire, by reference. */
  const carrying = (): Normalizer => {
    const a = new StreamAssembler();
    let opened = false;
    return {
      push(native: unknown): AgEvent[] {
        const n = native as { t?: string; payload?: unknown };
        if (!opened) {
          a.openTurn("T", "th");
          opened = true;
        }
        if (n.t === "boom") throw new RangeError("boom");
        a.emitExt("acme", "carry", { payload: n.payload } as never);
        return a.drain();
      },
      flush: () => a.flush(),
    };
  };
  const mutateDeep = (v: unknown): void => {
    if (v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v) mutateDeep(x);
      v.push("MUTATED");
      return;
    }
    for (const k of Object.keys(v)) mutateDeep((v as Record<string, unknown>)[k]);
    (v as Record<string, unknown>)["mutated"] = true;
  };

  it("a host that mutates its native after push() changes no event already returned", () => {
    const wrapped = withAtomicPush(carrying);
    const native = { t: "carry", payload: { a: { b: [1, { c: 2 }] } } };
    const evs = wrapped.push(native);
    const before = JSON.stringify(evs);
    mutateDeep(native);
    expect(JSON.stringify(native)).toContain("MUTATED");
    expect(JSON.stringify(evs)).toBe(before);
  });

  it("the inner is pushed a copy, never the host's object, equal to it", () => {
    let seen: unknown;
    const wrapped = withAtomicPush(() => ({ push: (n) => ((seen = n), []), flush: () => [] }));
    const native = { t: "x", payload: { k: [1, 2] } };
    wrapped.push(native);
    expect(seen).not.toBe(native);
    expect((seen as typeof native).payload).not.toBe(native.payload);
    expect(seen).toEqual(native);
  });

  it("a rebuild after a throw replays what the inner saw at push time, not the host's later mutation", () => {
    const wrapped = withAtomicPush(carrying);
    const first = { t: "carry", payload: { v: 1 } };
    const out1 = wrapped.push(first);
    mutateDeep(first);
    const err = wrapped.push({ t: "boom" });
    expect(err.map((e) => e.type)).toEqual(["error"]);
    const out2 = wrapped.push({ t: "carry", payload: { v: 2 } });
    expect(JSON.stringify(out1)).not.toContain("MUTATED");
    expect(out2.map((e) => e.type)).toEqual(["ext.acme.carry"]);
    expect(contiguous([...out1, ...err, ...out2])).toBe(true);
  });

  it("normalize: false keeps a non-JSON native by reference, as documented (the caller owns it)", () => {
    class Part {
      constructor(public readonly text: string) {}
    }
    let seen: unknown;
    const wrapped = withAtomicPush(() => ({ push: (n) => ((seen = n), []), flush: () => [] }), { normalize: false });
    const native = new Part("x");
    wrapped.push(native);
    expect(seen).toBe(native);
  });
});

describe("withAtomicPush: what the journal remembers", () => {
  const BIG = "x".repeat(10_000);
  const script = (n: number): Toy[] => [{ t: "turn", id: "T" }, ...Array.from({ length: n }, (_, i): Toy[] => [{ t: "msg", id: `m${i}`, turn: "T" }, { t: "text", id: `b${i}`, msg: `m${i}`, s: BIG }, { t: "end", msg: `m${i}` }]).flat()];
  const END: Toy = { t: "done", turn: "T" };
  const boom = { t: "boom-after-open", id: "bad", turn: "T" };
  const short = (native: unknown): unknown => ((native as Toy).t === "text" ? { ...(native as Toy), s: "" } : native);
  /** Keeps every native a rebuild pushes. */
  const watched = (seen: unknown[], remember?: (native: unknown) => unknown) => {
    let made = 0;
    return withAtomicPush(() => {
      const inner = createToy();
      const again = made++ > 0;
      return { push: (n) => { if (again) seen.push(n); return inner.push(n); }, flush: () => inner.flush() };
    }, remember === undefined ? {} : { remember });
  };

  it("a fault in the middle of a turn that has been open for long: the same events as with a full journal, and the rebuild got the short natives", () => {
    const natives = [...script(120), boom, ...script(3).slice(1).map((n) => ({ ...n, ...(typeof n["id"] === "string" ? { id: `z${n["id"]}` } : {}), ...(typeof n["msg"] === "string" ? { msg: `z${n["msg"]}` } : {}) })), END];
    const full: unknown[] = [], kept: unknown[] = [];
    const want = run(watched(full), natives);
    expect(run(watched(kept, short), natives)).toEqual(want);
    expect(want.filter((e) => e.type === "error")).toHaveLength(1);
    expect(full.length).toBe(kept.length);
    expect(JSON.stringify(full).length).toBeGreaterThan(1_200_000);
    expect(JSON.stringify(kept).length).toBeLessThan(100_000);
  });

  it("without a fault nothing is different, and the inner still gets the whole native", () => {
    const natives = [...script(3), END];
    expect(run(withAtomicPush(() => createToy(), { remember: short }), natives)).toEqual(run(createToy(), natives));
  });

  it("a remember that throws keeps the whole native", () => {
    const natives = [...script(2), boom, END];
    const seen: unknown[] = [];
    expect(run(watched(seen, () => { throw new Error("SECRET"); }), natives)).toEqual(run(watched([]), natives));
    expect(seen.slice(0, 7)).toEqual(script(2));
  });

  it("a remember that empties its argument in place changes no event already returned, and nothing the inner holds", () => {
    const held: unknown[] = [];
    const carrying = (): Normalizer => {
      const a = new StreamAssembler();
      a.openTurn("T", "th");
      return { push: (n) => { held.push(n); a.emitExt("acme", "carry", n as never); return a.drain(); }, flush: () => a.flush() };
    };
    const wrapped = withAtomicPush(carrying, { remember: (n) => { (n as { data: { sound: string } }).data.sound = ""; return n; } });
    const evs = wrapped.push({ data: { sound: BIG } });
    expect(JSON.stringify(evs)).toContain(BIG);
    expect(JSON.stringify(held)).toContain(BIG);
  });

  it("control: a remember that drops what the inner compares later changes the events after a fault", () => {
    // An inner that emits a text only when it differs from the last one.
    const once = (): Normalizer => {
      const inner = createToy();
      let last: unknown;
      return { push: (n) => { const s = (n as Toy)["s"]; if (s !== undefined && s === last) return []; if (s !== undefined) last = s; return inner.push(n); }, flush: () => inner.flush() };
    };
    const natives = [{ t: "turn", id: "T" }, { t: "msg", id: "m", turn: "T" }, { t: "text", id: "b", msg: "m", s: BIG }, boom, { t: "text", id: "c", msg: "m", s: BIG }, END];
    const texts = (evs: AgEvent[]) => evs.filter((e) => e.type === "text.delta").length;
    expect(texts(run(withAtomicPush(once), natives))).toBe(1);
    expect(texts(run(withAtomicPush(once, { remember: short }), natives))).toBe(2);
  });
});

it("a host error that holds itself, or a member that throws, does no harm", () => {
  const loop = Object.assign(new Error("m"), { type: "__host_error__", usage: {} as Record<string, unknown> });
  loop.usage["self"] = loop;
  Object.defineProperty(loop, "guardrail", { get: () => { throw new Error("no"); } });
  expect(toJsonValueSafe(loop)).toMatchObject({ type: "__host_error__", message: "m" });
});

describe("withAtomicPush: a thrown error that the app marked as its host error", () => {
  const seen = (errorMessages?: boolean): unknown[] => {
    const got: unknown[] = [];
    const n = withAtomicPush(() => ({ push: (native) => (got.push(native), []), flush: () => [] }), errorMessages === undefined ? {} : { errorMessages });
    const usage = { inputTokens: 3, outputTokens: 4 };
    n.push(Object.assign(new Error("why: Bearer Fake7739abcdefgh1"), { type: "__host_error__", code: "E1", usage, guardrail: { name: "g" }, headers: { a: "Fake7739" } }));
    n.push(Object.assign(new Error("other"), { type: "later", usage }));
    return got;
  };
  it("keeps its code, usage and guardrail, and nothing else it holds", () => {
    expect(seen()).toEqual([
      { type: "__host_error__", message: "why: Bearer [removed]", code: "E1", usage: { inputTokens: 3, outputTokens: 4 }, guardrail: { name: "g" } },
      { name: "Error", message: "other", type: "later" },
    ]);
  });
  it("without the words when they stay behind", () => {
    expect(seen(false)[0]).toEqual({ type: "__host_error__", message: REQUEST_FAILED, code: "E1", usage: { inputTokens: 3, outputTokens: 4 }, guardrail: { name: "g" } });
  });
});

describe("withAtomicPush: a flush that throws ends the stream", () => {
  it("closes what is open once, and sends nothing for what comes later", () => {
    let throws = true;
    const n = withAtomicPush(() => {
      const toy = createToy();
      return {
        push: (native) => toy.push(native),
        flush: () => {
          if (throws) throw new Error("x");
          return toy.flush();
        },
      };
    });
    const before = [...n.push({ t: "turn", id: "t1" }), ...n.push({ t: "msg", id: "m1", turn: "t1" }), ...n.flush()];
    throws = false;
    const later = [...n.push({ t: "msg", id: "m2", turn: "t1" }), ...n.push({ t: "turn", id: "t2" }), ...n.flush()];
    expect(before.map((e) => [e.seq, e.type])).toEqual([[0, "turn.start"], [1, "message.start"], [2, "error"], [3, "message.end"], [4, "turn.abort"]]);
    expect(later).toEqual([]);
  });
});

describe("withAtomicPush: something comes after the flush", () => {
  const FLUSHED = "flush";
  type Step = Toy | typeof FLUSHED;
  // A reply that ends, a turn of its own after it, one that the flush has to close, and a last one.
  const STEPS: Step[] = [
    { t: "turn", id: "t1" }, { t: "msg", id: "m1", turn: "t1" }, { t: "text", id: "b1", msg: "m1", s: "a" }, { t: "end", msg: "m1" }, { t: "done", turn: "t1" }, FLUSHED,
    { t: "turn", id: "t2" }, { t: "done", turn: "t2" }, FLUSHED,
    { t: "turn", id: "t3" }, { t: "msg", id: "m3", turn: "t3" }, FLUSHED, FLUSHED,
    { t: "turn", id: "t4" }, { t: "done", turn: "t4" },
  ];
  const drive = (n: Normalizer, steps: readonly Step[]): AgEvent[] => steps.flatMap((s) => (s === FLUSHED ? n.flush() : n.push(s)));
  const withoutGuard = (evs: AgEvent[]): object[] => evs.filter((e) => e.type !== "error").map(({ seq: _, ...e }) => e);
  const clean = withoutGuard(drive(withAtomicPush(() => createToy()), STEPS));

  it.each([["with the whole journal", 0], ["with spares, after the journal is gone", 9_000]])("a native at which the package itself throws changes nothing else, at any place, %s", (_, before) => {
    // The package has to throw: only then is it built anew. A member that throws on reading is read around, and proves nothing.
    const long = Array.from({ length: before }, (): Toy => ({ t: "nothing" }));
    for (let at = 0; at <= STEPS.length; at++) {
      const steps: Step[] = [...STEPS.slice(0, at), { t: "boom" }, ...STEPS.slice(at)];
      const n = withAtomicPush(() => createToy());
      for (const native of long) n.push(native);
      const evs = drive(n, steps);
      expect(evs.map((e) => e.seq), `at ${at}`).toEqual(evs.map((_, i) => i));
      expect(evs.filter((e) => e.type === "error"), `at ${at}`).toHaveLength(1);
      expect(withoutGuard(evs), `at ${at}`).toEqual(clean);
    }
  });
});
