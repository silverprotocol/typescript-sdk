/**
 * What comes after `flush()`: an app reports a question while no run is going, and flushes again. In between comes an object
 * that throws on every access, so that a package which doesn't catch that itself is built anew by core. Nothing else may
 * change by it, and no turn is opened that stays open.
 *
 * An object with only one member that throws on reading would prove nothing: the packages read around it.
 */
import { AgEvent, HOST_ASK, type Normalizer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { PACKAGES } from "./package-runs.js";

const throwing = (): never => {
  throw new Error("x");
};
const UNREADABLE = (): unknown => new Proxy({}, { get: throwing, has: throwing, ownKeys: throwing, getOwnPropertyDescriptor: throwing, getPrototypeOf: throwing });
const FLUSH = Symbol("flush");
const ask = (askId: string): unknown => ({ type: HOST_ASK, ask: { askId, kind: "approval", message: "Go on?" } });
const AFTER = [FLUSH, ask("q1"), FLUSH, ask("q2"), FLUSH];

const does = (n: Normalizer, step: unknown): AgEvent[] => (step === FLUSH ? n.flush() : n.push(step));

/** The problems of one stream with the unreadable object before the step `at` of {@link AFTER}, or after the last. */
function problems(create: () => Normalizer, stream: readonly unknown[]): string[] {
  const run = (at: number | undefined): { events: AgEvent[]; others: object[] } => {
    const n = create();
    const events = stream.flatMap((native) => n.push(native));
    const others = [...events];
    AFTER.forEach((step, i) => {
      if (i === at) {
        const got = n.push(UNREADABLE());
        events.push(...got);
        // A question's turn can end at the next native, whatever that is. The sign for the object itself is no other event.
        others.push(...got.filter(({ type }) => type !== "error" && !type.endsWith(".unparsed")));
      }
      const got = does(n, step);
      events.push(...got);
      others.push(...got);
    });
    // A package may number its own turns by what it has been given: here they go by the order in which they appear.
    const turns = new Map<string, string>();
    const name = (id: string): string => turns.get(id) ?? (turns.set(id, `turn ${turns.size + 1}`), turns.get(id)!);
    return { events, others: others.map(({ seq: _, ...rest }) => ("turnId" in rest && typeof rest.turnId === "string" ? { ...rest, turnId: name(rest.turnId) } : rest)) };
  };
  const clean = run(undefined);
  const out: string[] = [];
  for (const at of [undefined, 1, 2, 3, 4]) {
    const where = at === undefined ? "without it" : `before step ${at}`;
    const { events, others } = run(at);
    if (events.some((e, i) => e.seq !== i)) out.push(`${where}: the count has a gap or repeats`);
    const invalid = events.find((e) => !AgEvent.safeParse(e).success);
    if (invalid !== undefined) out.push(`${where}: ${invalid.type} is not valid AgJSON`);
    if (JSON.stringify(others) !== JSON.stringify(clean.others)) out.push(`${where}: another event has changed`);
    const open = new Set<string>();
    const closed = new Set<string>();
    for (const e of events) {
      const turn = (e as { turnId?: string }).turnId;
      if (turn === undefined) continue;
      if (e.type === "turn.start" && !closed.has(turn)) open.add(turn);
      if (e.type === "hitl.ask" && closed.has(turn)) out.push(`${where}: a question in a turn that is closed`);
      if (e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") {
        if (closed.has(turn)) out.push(`${where}: a turn is closed twice`);
        open.delete(turn);
        closed.add(turn);
      }
    }
    if (open.size > 0) out.push(`${where}: ${open.size} turns stay open`);
  }
  return out;
}

describe.each(Object.entries(PACKAGES))("%s: a question after the flush, and an unreadable object anywhere there", (_, { create, streams }) => {
  it.each([["a run that ended", 1], ["a run that was cut off", 0.6]])("after %s", (_name, part) => {
    const found = new Map<string, number>();
    for (const stream of streams) {
      for (const p of problems(() => create({}), stream.slice(0, Math.max(1, Math.floor(stream.length * part))))) found.set(p, (found.get(p) ?? 0) + 1);
    }
    expect(Object.fromEntries(found)).toEqual({});
  }, 240_000);
});

describe("the check itself", () => {
  it("finds a package that forgets the flush when it is built anew", () => {
    const { create, streams } = PACKAGES["openai-agents"]!;
    const cut = streams.map((s) => s.slice(0, Math.max(1, Math.floor(s.length * 0.6))));
    /** At an unreadable object it starts again from the natives alone. */
    const forgetful = (): Normalizer => {
      const seen: unknown[] = [];
      let n = create({});
      return {
        push(native) {
          try {
            JSON.stringify(native);
          } catch {
            n = create({});
            for (const one of seen) n.push(one);
            return [];
          }
          seen.push(native);
          return n.push(native);
        },
        flush: () => n.flush(),
      };
    };
    const found = new Set(cut.flatMap((stream) => problems(forgetful, stream)));
    expect([...found].join("\n")).toContain("the count has a gap or repeats");
    expect([...found].join("\n")).toContain("another event has changed");
  }, 240_000);
});
