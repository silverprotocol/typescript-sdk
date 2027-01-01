import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgEvent, AgGrantMode, AgPausedAsk } from "./agjson.js";
import { withAtomicPush } from "./atomic-push.js";
import { UnsupportedOptionError } from "./failure.js";
import { type GrantModeOptions, usesGrantModes, withGrantModes } from "./grant-modes.js";
import { HOST_ASK, readHostReport } from "./host-report.js";
import { type AgHostWord, type AgPendingAsk, checkAnswerSet } from "./input-converter.js";
import { type Normalizer, StreamAssembler } from "./stream-assembler.js";
import { NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT } from "./not-all-shown.js";

const MODES: AgGrantMode[] = [
  { id: "once", label: "Allow once" },
  { id: "always", label: "Always allow the weather for Seoul", description: "Until you take it back" },
];

describe("withGrantModes", () => {
  /** Natives are the events themselves, without `seq`; "throw" is a native that the normalizer can't handle. */
  const inner = (): Normalizer => {
    const asm = new StreamAssembler();
    return {
      push: (native) => {
        if (native === "throw") throw new TypeError("planted");
        const report = readHostReport(native as never);
        asm.emit((report !== undefined && report !== "malformed" && report.type === HOST_ASK ? { type: "hitl.ask", ...report.ask } : native) as never);
        return asm.drain();
      },
      flush: () => [],
    };
  };
  const start = (toolCallId: string, more: object = {}): object => ({ type: "tool.start", toolCallId, name: "weather", ...more });
  const ask = (askId: string, more: object = {}): object => ({ type: "hitl.ask", askId, kind: "approval", toolCallId: "c", ...more });
  const paused = (...asks: object[]): object => ({ type: "turn.done", turnId: "t", outcome: { type: "paused", asks: asks.map((one) => ({ kind: "approval", toolCallId: "c", ...one })) }, finishReason: "paused" });
  const run = (options: GrantModeOptions, natives: readonly unknown[], toolOf?: Parameters<typeof withGrantModes>[2]): AgEvent[] => {
    const n = withGrantModes(withAtomicPush(inner), options, toolOf);
    return [...natives.flatMap((native) => n.push(native)), ...n.flush()];
  };
  /** The modes of each question, in the order of the events. */
  const modesOf = (events: readonly AgEvent[]): unknown[] =>
    events.flatMap((ev) => {
      const { type, grantModes, outcome } = ev as { type: string; grantModes?: unknown; outcome?: { asks?: AgPausedAsk[] } };
      return type === "hitl.ask" ? [grantModes] : (outcome?.asks ?? []).map((one) => one.grantModes);
    });
  afterEach(() => void vi.restoreAllMocks());

  it("puts the same modes on the question and into the paused turn, and asks the app once for each question", () => {
    let n = 0;
    const grantModes = vi.fn(() => [{ id: `once-${++n}`, label: "Once" }]);
    const events = run({ grantModes }, [start("c", { serverName: "s" }), ask("q"), "throw", ask("q"), paused({ askId: "q" }, { askId: "r" })]);
    expect(modesOf(events)).toEqual([[{ id: "once-1", label: "Once" }], [{ id: "once-1", label: "Once" }], [{ id: "once-1", label: "Once" }], [{ id: "once-2", label: "Once" }]]);
    expect(grantModes.mock.calls).toEqual([["weather", "s"], ["weather", "s"]]);
  });
  it("leaves alone what is no approval of a known call, and what has modes of its own", () => {
    const own = [{ id: "mine" }];
    const events = run({ grantModes: () => MODES }, [start("c"), ask("a", { kind: "text" }), ask("b", { toolCallId: undefined }), ask("d", { toolCallId: "nobody" }), ask("e", { grantModes: own }), ask("f", { grantModes: [] })]);
    expect(modesOf(events)).toEqual([undefined, undefined, undefined, own, []]);
  });
  it("a question that says that not all of its call can be shown has no modes, live and in the paused turn", () => {
    const own = { grantModes: [{ id: "mine" }] };
    const grantModes = vi.fn(() => MODES);
    for (const sentence of [NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT])
      for (const message of [sentence, `Run it?\n${sentence}`, `Run it?\n${sentence}\nA line of the app.`]) {
        const events = run({ grantModes }, [start("c"), ask("q", { message }), ask("o", { message, ...own }), paused({ askId: "q", message }, { askId: "o", message, ...own })]);
        expect(modesOf(events)).toEqual([undefined, undefined, undefined, undefined]);
        // Only one of the two holds the words.
        expect(modesOf(run({ grantModes }, [start("c"), ask("q", { message }), paused({ askId: "q" })]))).toEqual([undefined, undefined]);
      }
    expect(grantModes).not.toHaveBeenCalled();
    expect(modesOf(run({ grantModes }, [start("c"), ask("q", { message: "Run it?" }), paused({ askId: "q", message: "Run it?" }, { askId: "o", ...own })]))).toEqual([MODES, MODES, own.grantModes]);
    // Without the option as well, and then nothing else changes.
    for (const options of [{}, { grantModes: undefined }])
      expect(modesOf(run(options, [start("c"), ask("q", { message: NOT_ALL_SHOWN, ...own }), ask("o", { message: "Run it?", ...own }), paused({ askId: "q", ...own }, { askId: "o", ...own })]))).toEqual([undefined, own.grantModes, undefined, own.grantModes]);
    const reported = { type: HOST_ASK, toolName: "weather", ask: { askId: "h", kind: "approval", toolCallId: "x", message: `Run it?\n${NOT_ALL_SHOWN}` } };
    expect(modesOf(run({ grantModes }, [reported, { ...reported, ask: { ...reported.ask, askId: "i", message: "Run it?" } }]))).toEqual([undefined, MODES]);
  });
  it("takes the tool of a call from an earlier run from the package", () => {
    const grantModes = vi.fn(() => MODES);
    expect(modesOf(run({ grantModes }, [ask("q")], (id) => (id === "c" ? { name: "mail" } : undefined)))).toEqual([MODES]);
    expect(grantModes.mock.calls).toEqual([["mail", undefined]]);
  });
  it("a question that the app reports can name its tool, and the stream's word counts first", () => {
    const grantModes = vi.fn((name: string) => (name === "none" ? undefined : MODES));
    const report = (askId: string, toolCallId: string, more: object): object => ({ type: HOST_ASK, ask: { askId, kind: "approval", toolCallId }, ...more });
    const thrower = { type: HOST_ASK, get toolName(): string { throw new Error("planted"); } };
    const events = run({ grantModes }, [start("c", { serverName: "s" }), report("a", "c", { toolName: "mail" }), report("b", "d", { toolName: "mail", serverName: "t" }), report("e", "f", {}), report("g", "h", { toolName: 1 }), report("i", "j", { toolName: "mail", serverName: 1 }), thrower]);
    expect(modesOf(events)).toEqual([MODES, MODES, undefined, undefined, MODES]);
    expect(grantModes.mock.calls).toEqual([["weather", "s"], ["mail", "t"], ["mail", undefined]]);
    expect(JSON.stringify(events)).not.toContain("mail");
  });
  it("a wrong answer costs the question its modes and nothing else, and the app hears of each tool once", async () => {
    const wrong: unknown[] = ["once", {}, [{ id: "a" }], [{ id: "a", label: " " }], [{ id: "", label: "x" }], [{ label: "x" }], [null], [MODES[0], MODES[0]], Promise.resolve(MODES), Promise.reject(new Error("late")), null];
    for (const answer of wrong) {
      const onGrantModesProblem = vi.fn();
      const events = run({ grantModes: () => answer as never, onGrantModesProblem }, [start("c"), ask("q"), ask("r"), paused({ askId: "q" })]);
      expect(modesOf(events), JSON.stringify(answer)).toEqual([undefined, undefined, undefined]);
      expect(onGrantModesProblem).toHaveBeenCalledTimes(1);
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = { grantModes: () => { throw new Error("secret"); } };
    expect(modesOf(run(failing, [start("c"), ask("q")]))).toEqual([undefined]);
    expect(modesOf(run({ ...failing, onGrantModesProblem: async () => { throw new Error("late"); } }, [start("c"), ask("q")]))).toEqual([undefined]);
    expect(warn.mock.calls).toEqual([['grantModes: a plain approval for the tool "weather", because the function threw an error']]);
    await new Promise((done) => setTimeout(done));
  });
  it("no modes and an empty list are a plain approval, and nobody is told", () => {
    const onGrantModesProblem = vi.fn();
    for (const answer of [undefined, []]) expect(modesOf(run({ grantModes: () => answer, onGrantModesProblem }, [start("c"), ask("q")]))).toEqual([undefined]);
    expect(onGrantModesProblem).not.toHaveBeenCalled();
  });
  it("sends the three members of a mode and nothing that the app keeps beside them", () => {
    expect(modesOf(run({ grantModes: () => [{ ...MODES[1]!, rule: "secret" }] }, [start("c"), ask("q")]))).toEqual([[MODES[1]]]);
  });
  it("takes nothing that a library put on Object.prototype for the app's word", () => {
    const planted = Object.prototype as { grantModes?: unknown };
    try {
      const library = vi.fn(() => MODES);
      planted.grantModes = library;
      run({}, [start("c"), ask("q")]);
      expect(library).not.toHaveBeenCalled();
      planted.grantModes = [{ id: "planted" }];
      const [, question] = run({ grantModes: () => MODES }, [start("c"), ask("q")]);
      expect(question).toHaveProperty("grantModes", MODES);
      planted.grantModes = true;
      expect(usesGrantModes({})).toBe(false);
    } finally {
      delete planted.grantModes;
    }
  });
  it("refuses an option that is no function or has another name, and changes nothing without it", () => {
    const n = inner();
    const events = [start("c"), ask("q"), paused({ askId: "q" })];
    expect(run({}, events)).toEqual(events.flatMap((one) => n.push(one)));
    for (const options of [{ grantModes: true }, { grantMode: () => MODES }, { grant_modes: () => MODES }, { onGrantModesProblem: 1 }]) expect(() => withGrantModes(n, options as never)).toThrow(UnsupportedOptionError);
  });
});

describe("answers with modes", () => {
  const open = (id: string, more: Partial<AgPendingAsk> = {}, ask: object = {}): AgPendingAsk => ({ key: `k-${id}`, ask: { askId: id, kind: "approval", toolCallId: `c-${id}`, ...ask }, ...more });
  const stored = (id: string, more: object = {}): AgPausedAsk => ({ askId: id, kind: "approval", toolCallId: `c-${id}`, grantModes: MODES, ...more });
  const yes = (askId: string, more: object = {}): object => ({ askId, status: "resolved", ...more });
  const tool = { toolOf: () => ({ name: "weather", serverName: "s" }) };
  const run = (asks: AgPendingAsk[], answers: object[], host: Partial<AgHostWord> = {}, modes: Parameters<typeof checkAnswerSet>[3] = tool) => {
    const { settled, refused, notApplied, granted } = checkAnswerSet(asks, [{ answers }], { started: [], ...host }, modes);
    return { settled: Object.fromEntries([...settled].map(([key, { by }]) => [key, by])), refused: refused.map(({ path, code }) => `${path.join(".")} ${code}`), left: notApplied.map(({ path }) => path.join(".")), granted };
  };

  it("a chosen mode comes back as the person was offered it", () => {
    expect(run([open("a")], [yes("a", { grantModeId: "always" })], { asks: [stored("a")] })).toEqual({
      settled: { "k-a": "answer" },
      refused: [],
      left: [],
      granted: [{ key: "k-a", askId: "a", toolName: "weather", serverName: "s", toolCallId: "c-a", mode: MODES[1] }],
    });
  });
  it("a yes needs the stored question and one of its modes", () => {
    const refused = (answer: object, host: Partial<AgHostWord>): string[] => {
      const read = run([open("a")], [answer], host);
      expect(read).toMatchObject({ settled: {}, granted: [] });
      return read.refused;
    };
    for (const answer of [yes("a"), yes("a", { grantModeId: "always" })]) {
      for (const host of [{}, { asks: [] }, { asks: [stored("b")] }, { asks: [stored("a", { toolCallId: "other" })] }, { asks: [null, 1, "a"] as never }]) expect(refused(answer, host)).toEqual(["0.answers.0 malformed"]);
      expect(refused(answer, { asks: null as never })).toEqual(["host.asks malformed"]);
      expect(refused(answer, { asks: [stored("a", { grantModes: "always" })] })).toEqual(["host.asks.0.grantModes malformed"]);
      expect(refused(answer, { asks: [stored("a"), stored("a", { grantModes: [MODES[0]] })] })).toEqual(["host.asks.1 malformed"]);
    }
    const thrower = { get askId(): string { throw new Error("planted"); } };
    expect(refused(yes("a"), { asks: [thrower as never] })).toEqual(["host.asks.0.grantModes malformed"]);
    expect(refused(yes("a"), { asks: [stored("a")] })).toEqual(["0.answers.0.grantModeId malformed"]);
    expect(refused(yes("a", { grantModeId: "forever" }), { asks: [stored("a")] })).toEqual(["0.answers.0.grantModeId malformed"]);
    expect(checkAnswerSet([open("a")], [{ answers: [yes("a")] }], { started: [] }, tool).refused[0]!.reason).toContain("host.asks");
  });
  it("a stored question without modes takes a plain yes, and the same question stored twice is one", () => {
    expect(run([open("a")], [yes("a")], { asks: [stored("a", { grantModes: undefined })] })).toMatchObject({ settled: { "k-a": "answer" }, refused: [], granted: [] });
    expect(run([open("a")], [yes("a", { grantModeId: "once" })], { asks: [stored("a"), stored("a", { grantModes: [...MODES].reverse() })] })).toMatchObject({ settled: { "k-a": "answer" }, refused: [] });
  });
  it("a no always goes through", () => {
    for (const status of ["declined", "cancelled"]) for (const asks of [undefined, null, [], [stored("a")], [stored("a", { grantModes: 1 })], [stored("a"), stored("a", { grantModes: [] })]]) {
      expect(run([open("a")], [{ askId: "a", status }], asks === undefined ? {} : { asks: asks as never })).toMatchObject({ settled: { "k-a": "answer" }, refused: [], granted: [] });
    }
  });
  it("a no that names a mode is no valid answer, and nothing runs", () => {
    for (const status of ["declined", "cancelled"]) expect(run([open("a")], [{ askId: "a", status, grantModeId: "once" }], { asks: [stored("a")] })).toMatchObject({ settled: {}, refused: ["0.answers.0.grantModeId malformed"], granted: [] });
  });
  it("an answer that can't be read names no member it doesn't have", () => {
    for (const reply of [1n, { a: NaN }, () => 1]) expect(run([open("a")], [yes("a", { reply })], { asks: [stored("a", { grantModes: undefined })] }).refused).toEqual(["0.answers.0 malformed"]);
  });
  it("takes nothing but the modes from the store: what the framework asks stays as it is", () => {
    const waits = open("a", {}, { requestState: "s1" });
    const answer = (requestState: string): object => yes("a", { grantModeId: "once", requestState });
    expect(run([waits], [answer("s2")], { asks: [stored("a", { requestState: "s2" })] }).refused).toEqual(["0.answers.0.requestState malformed"]);
    expect(run([waits], [answer("s1")], { asks: [stored("a", { requestState: "s2" })] }).refused).toEqual([]);
    // The converter's own idea of the modes doesn't count: it may have changed since.
    expect(run([open("a", {}, { grantModes: [{ id: "new" }] })], [yes("a", { grantModeId: "new" })], { asks: [stored("a")] }).refused).toEqual(["0.answers.0.grantModeId malformed"]);
  });
  it("an answer that settles nothing grants nothing and needs no stored question", () => {
    const answer = yes("a", { grantModeId: "always" });
    expect(run([open("a")], [answer], { deny: ["k-a"] })).toMatchObject({ settled: { "k-a": "denied" }, refused: [], left: ["0.answers.0"], granted: [] });
    expect(run([open("a", { mayHaveRun: true })], [answer])).toMatchObject({ refused: ["0.answers.0.askId not-open"], granted: [] });
    expect(run([open("a", { runBy: "client" })], [answer])).toMatchObject({ refused: ["0.answers.0.status reply-not-applicable"], granted: [] });
    expect(run([open("a"), { ...open("a"), key: "2" }], [answer], { asks: [stored("a")] })).toMatchObject({ settled: { "k-a": "unclear", 2: "unclear" }, granted: [] });
    // The second answer to a question is refused, and the mode of the first stays.
    expect(run([open("a")], [yes("a", { grantModeId: "once" }), answer], { asks: [stored("a")] })).toMatchObject({ refused: ["0.answers.1.askId twice"], granted: [{ mode: { id: "once" } }] });
  });
  it("without a known tool the yes counts, and the app hears that no rule can be made of it", () => {
    expect(run([open("a")], [yes("a", { grantModeId: "always" })], { asks: [stored("a")] }, { toolOf: () => undefined })).toMatchObject({ settled: { "k-a": "answer" }, left: ["0.answers.0.grantModeId"], granted: [] });
  });
  it("a question of another kind needs no stored one", () => {
    expect(run([open("a", {}, { kind: "text" })], [yes("a", { reply: "x" })])).toMatchObject({ settled: { "k-a": "answer" }, refused: [] });
  });
  it("without the switch nothing changes, and stored questions are refused with a word on the switch", () => {
    const check = (host: AgHostWord, answer: object) => checkAnswerSet([open("a")], [{ answers: [answer] }], host);
    expect(check({ started: [] }, yes("a"))).toMatchObject({ refused: [], granted: [] });
    expect(check({ started: [] }, yes("a", { grantModeId: "once" })).refused).toEqual([{ path: [0, "answers", 0, "grantModeId"], code: "malformed" }]);
    expect(check({ started: [], asks: [stored("a")] }, yes("a")).refused).toMatchObject([{ path: ["host", "asks"], code: "malformed", reason: expect.stringContaining("grantModes: true") }]);
  });
  it("the switch is true or false, and the function of the normalizer is refused", () => {
    expect([undefined, {}, { grantModes: false }, { grantModes: true }].map(usesGrantModes)).toEqual([false, false, false, true]);
    for (const setup of [{ grantModes: () => MODES }, { grantModes: "yes" }, { grantMode: true }]) expect(() => usesGrantModes(setup)).toThrow(UnsupportedOptionError);
  });
});
