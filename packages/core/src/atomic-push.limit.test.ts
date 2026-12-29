import { describe, expect, it } from "vitest";
import type { AgEvent } from "./agjson.js";
import { withAtomicPush, type AtomicPushOptions } from "./atomic-push.js";
import { UnsupportedOptionError } from "./failure.js";
import { Reducer } from "./reduce.js";
import { StreamAssembler, type Normalizer } from "./stream-assembler.js";

type Native = { t: "turn" | "done" | "open" | "boom" | "bad-as-event" | "flush-boom" | "text"; n: number; s?: string };
/** Counts how many inners there are and what they were pushed. */
interface Watch {
  made: number;
  pushed: number;
}
function toy(watch: Watch): Normalizer {
  watch.made++;
  const a = new StreamAssembler();
  let blocks = 0; // an id that depends on everything before it
  let badFlush = false;
  return {
    push(native) {
      watch.pushed++;
      const { t, n, s } = native as Native;
      if (t === "turn") a.openTurn(`t${n}`, "th");
      if (t === "open" || t === "boom") a.openMessage({ id: `m${n}`, role: "assistant", turnId: `t${n}`, threadId: "th" });
      if (t === "text") {
        const id = `b${++blocks}`;
        a.textStart(id, `m${n}`);
        a.textDelta(id, `m${n}`, s ?? "x");
        a.textEnd(id, `m${n}`);
      }
      if (t === "boom") throw new RangeError("no");
      if (t === "bad-as-event") a.emit({ type: "error", message: "normalizer error", code: "RangeError" });
      if (t === "flush-boom") badFlush = true;
      if (t === "done") a.closeMessage(`m${n}`);
      if (t === "done") a.closeTurnDone(`t${n}`, { outcome: { type: "success" }, finishReason: "stop" });
      return a.drain();
    },
    flush() {
      if (badFlush) throw new RangeError("no");
      return a.flush();
    },
  };
}
const turn = (n: number, s?: string): Native[] => [{ t: "turn", n }, { t: "open", n }, { t: "text", n, ...(s !== undefined ? { s } : {}) }, { t: "done", n }];
const turns = (from: number, to: number, s?: string): Native[] => Array.from({ length: to - from }, (_, i) => turn(from + i, s)).flat();
const start = (o: AtomicPushOptions = {}) => {
  const watch: Watch = { made: 0, pushed: 0 };
  const n = withAtomicPush(() => toy(watch), o);
  return { watch, all: (natives: readonly Native[]): AgEvent[] => natives.flatMap((x) => n.push(x)), flush: () => n.flush() };
};
const boom = (n: number): Native => ({ t: "boom", n });
/** The same natives, with a native that gives the error as an event where the real one throws. */
const asEvents = (natives: readonly Native[]): Native[] => natives.map((x) => (x.t === "boom" ? { ...x, t: "bad-as-event" } : x));

describe("a very long run", () => {
  const LONG = 3_000; // turns of four natives, far past the limit
  it.each([
    ["one fault past the limit", [...turns(0, LONG), boom(LONG), ...turns(LONG, LONG + 50)]],
    ["two", [...turns(0, LONG), boom(LONG), ...turns(LONG, LONG + 50), boom(LONG + 50), ...turns(LONG + 50, LONG + 90)]],
    ["one before the limit and two past it", [...turns(0, 10), boom(10), ...turns(10, LONG), boom(LONG), boom(LONG), ...turns(LONG, LONG + 9)]],
    ["one while the spares are being filled", [...turns(0, 1_260), boom(1_260), ...turns(1_260, LONG), boom(LONG), ...turns(LONG, LONG + 9)]],
    ["one in the middle of a turn", [...turns(0, LONG), { t: "turn", n: LONG }, { t: "open", n: LONG }, boom(LONG + 1), { t: "text", n: LONG }, { t: "done", n: LONG }]],
  ] as [string, Native[]][])("%s: the stream is what it would be with an endless record", (_, natives) => {
    const [real, wanted] = [start(), start()];
    expect([...real.all(natives), ...real.flush()]).toEqual([...wanted.all(asEvents(natives)), ...wanted.flush()]);
  });

  it("at the third fault past the limit the stream ends: the error, the closes, and nothing more", () => {
    const { all, flush } = start();
    const before = all([...turns(0, LONG), boom(LONG), boom(LONG), { t: "turn", n: LONG }, { t: "open", n: LONG }]);
    const end = all([boom(LONG + 1)]);
    expect(end.map((e) => e.type)).toEqual(["error", "message.end", "turn.abort"]);
    expect(end[2]).toMatchObject({ turnId: `t${LONG}`, reason: "normalizer-stopped" });
    expect([...all(turns(LONG + 2, LONG + 5)), ...flush()]).toEqual([]);
    const events = [...before, ...end];
    expect(events.every((e, i) => e.seq === i)).toBe(true);
    const r = new Reducer();
    for (const e of events) r.push(e);
    expect(r.needsResync).toBe(false);
  });

  it("the number of spares can be set", () => {
    const { all } = start({ spares: 0 });
    expect(all([...turns(0, LONG), boom(LONG)]).at(-1)?.type).toBe("error");
    expect(all(turns(LONG, LONG + 1))).toEqual([]);
    const four = start({ spares: 4 });
    four.all([...turns(0, LONG), ...[1, 2, 3, 4].map(boom)]);
    expect(four.all(turns(LONG, LONG + 1)).length).toBeGreaterThan(0);
    for (const spares of [-1, 1.5, 17, Number.NaN]) expect(() => start({ spares })).toThrow(UnsupportedOptionError);
  });

  it("a flush that throws past the limit still closes everything", () => {
    const { all, flush } = start();
    all([...turns(0, LONG), { t: "turn", n: LONG }, { t: "flush-boom", n: 0 }]);
    const end = flush();
    expect(end.map((e) => e.type)).toEqual(["error", "turn.abort"]);
    // The framework's stream had ended by itself, so this is not the package that stopped early.
    expect(end[1]).toMatchObject({ reason: "stream-truncated" });
    // Nothing follows a closed stream, also when a host calls it twice.
    expect([...flush(), ...all(turns(LONG + 2, LONG + 3)), ...flush()]).toEqual([]);
  });

  it("a normal run makes no spares; past the limit each push costs three, and the filling is spread out", () => {
    const { all, watch } = start();
    all(turns(0, 1_249));
    expect(watch).toEqual({ made: 1, pushed: 4 * 1_249 });
    let most = 0;
    for (const native of turns(1_249, LONG)) {
      const from = watch.pushed;
      all([native]);
      most = Math.max(most, watch.pushed - from);
    }
    expect(watch.made).toBe(3);
    expect(most).toBeLessThanOrEqual(1 + 2 * 8);
    const from = watch.pushed;
    all(turns(LONG, LONG + 10));
    expect(watch.pushed - from).toBe(3 * 40);
  });

  it("an inner that calls out only while it is the working one is heard once for each native, through every kind of rebuild", () => {
    const heard: number[] = [];
    let count = 0;
    const n = withAtomicPush((role) => {
      const inner = toy({ made: 0, pushed: 0 });
      return { push: (native) => { if (role.working) heard.push(count); return inner.push(native); }, flush: () => inner.flush() };
    });
    const natives = [...turns(0, 10), boom(10), ...turns(10, 1_260), boom(1_260), ...turns(1_260, LONG), boom(LONG), ...turns(LONG, LONG + 9), boom(LONG + 9), ...turns(LONG + 9, LONG + 20)];
    for (const native of natives) {
      n.push(native);
      count++;
    }
    expect(heard).toEqual(natives.map((_, i) => i));
  });

  it("large natives reach the limit by their size", () => {
    const { all, watch } = start();
    all(turns(0, 6, "x".repeat(3_000_000)));
    expect(watch.made).toBe(1);
    all(turns(6, 8, "x".repeat(3_000_000)));
    expect(watch.made).toBe(3);
  });

  it("keeps nothing of what is past", async () => {
    // What the wrapper holds is seen through the natives: `remember` hands out objects that a WeakRef watches.
    const kept: WeakRef<object>[] = [];
    const gc = (globalThis as { gc?: () => void }).gc;
    const { all } = start({ remember: (native) => { const copy = { ...(native as object) }; kept.push(new WeakRef(copy)); return copy; } });
    all(turns(0, LONG));
    if (gc === undefined) return; // run with --expose-gc
    await new Promise((resolve) => setTimeout(resolve, 0)); // a WeakRef holds its object until the current job ends
    gc();
    expect(kept.filter((r) => r.deref() !== undefined).length).toBeLessThan(10);
  });
});
