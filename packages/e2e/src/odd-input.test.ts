/**
 * push() and flush() of every framework package, on input no framework should
 * send (see odd-input.ts). Held here for all packages at once: none may throw,
 * leave a gap in seq, let an error's text out, send an event that is not valid
 * AgJSON or go deaf to what comes next.
 *
 * Not held here: whether input that could not be read leaves a sign. That is a
 * known gap, not behaviour to rely on.
 */
import { describe, expect, it } from "vitest";
import { NORMALIZER_ERROR_MESSAGE, StreamAssembler, type AgEvent, type Normalizer } from "@silverprotocol/core";
import { oddInputReport } from "./odd-input.js";
import { PACKAGES } from "./package-runs.js";

/** Generous: the run takes seconds, and many times that on a busy machine. */
const TIMEOUT = 240_000;
describe("odd input: push() and flush() hold in every framework package", () => {
  for (const [name, options] of Object.entries(PACKAGES)) {
    it(name, () => {
      const { places, problems } = oddInputReport(options);
      expect(places).toBeGreaterThan(90);
      expect(problems.slice(0, 20)).toEqual([]);
    }, TIMEOUT);
  }
});

describe("odd input: the check itself finds each fault", () => {
  it("the text of an error that the guard caught", () => {
    const say = (code: string) => () => {
      const a = new StreamAssembler();
      const push = (native: unknown): AgEvent[] => {
        const text = textOf(native);
        a.emit(typeof text === "string" ? { type: "error", message: text } : { type: "error", message: NORMALIZER_ERROR_MESSAGE, code });
        return a.drain();
      };
      return { push, flush: () => a.flush() };
    };
    expect(problemsOf(say("TypeError"))).toEqual([]);
    expect(problemsOf(say("Cannot read properties of null (reading 'type')"))).toContain(".text = null: an error's text is in an event");
  });

  const textOf = (native: unknown): unknown => {
    try {
      return (native as { text?: unknown }).text;
    } catch {
      return undefined;
    }
  };
  /** Says its input's text, and does `fault` when that is not a string. */
  const faulty = (fault: (a: StreamAssembler, value: unknown) => void, atFlush?: () => void): Normalizer => {
    const a = new StreamAssembler();
    return {
      push(native: unknown): AgEvent[] {
        const value = textOf(native);
        if (typeof value === "string") a.emitExt("test", "text", { text: value });
        else fault(a, value);
        return a.drain();
      },
      flush(): AgEvent[] {
        atFlush?.();
        return a.flush();
      },
    };
  };
  const problemsOf = (create: () => Normalizer): string[] => oddInputReport({ create, streams: [[{ text: "one" }]], later: (text) => [{ text }] }).problems;

  it("nothing, when there is none", () => {
    expect(problemsOf(() => faulty(() => {}))).toEqual([]);
  });

  it("a throw in push()", () => {
    const problems = problemsOf(() => faulty((_a, value) => void (value as { x: number }).x));
    expect(problems).toContain(".text = null: push() threw a TypeError");
    expect(problems).toContain(".text = revoked proxy: push() threw a TypeError");
  });

  it("a throw in flush()", () => {
    const create = (): Normalizer => {
      let broken = false;
      return faulty(() => { broken = true; }, () => { if (broken) throw new RangeError("x"); });
    };
    expect(problemsOf(create)).toContain(".text = number: flush() threw a RangeError");
  });

  it("a lost seq, an error's text, an event that is not valid, and a package gone deaf", () => {
    const gap = problemsOf(() => faulty((a) => { a.emitExt("test", "odd", {}); a.drain(); }));
    expect(gap).toContain(".text = number: seq has a gap or repeats");
    const leak = problemsOf(() => faulty((a, value) => {
      try {
        JSON.stringify(value);
      } catch (e) {
        a.emitExt("test", "odd", { message: String(e) });
      }
    }));
    expect(leak).toContain(".text = getter that throws: an error's text is in an event");
    const unfit = problemsOf(() => {
      let seq = 0;
      const one = (event: object): AgEvent[] => [{ ...event, seq: seq++ } as AgEvent];
      return { push: (native) => (typeof textOf(native) === "string" ? one({ type: "ext.test.text", text: textOf(native) }) : one({ type: "text.delta", id: "t", messageId: "m", delta: null })), flush: () => [] };
    });
    expect(unfit).toContain(".text = number: text.delta is not valid AgJSON");
    const deaf = problemsOf(() => {
      let off = false;
      const inner = faulty(() => { off = true; });
      return { push: (native) => { const events = inner.push(native); return off ? [] : events; }, flush: () => inner.flush() };
    });
    expect(deaf).toContain(".text = number: a later reply is lost");
  });
});
