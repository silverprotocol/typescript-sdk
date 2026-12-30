import { describe, expect, it } from "vitest";
import { type AgGiven, type AgHostWord, AgInputRefusedError, type AgPendingAsk, ASKED_AGAIN, askedAgain, checkAnswerSet, NOT_RUN } from "./input-converter.js";

const ask = (id: string, more: object = {}): AgPendingAsk => ({ key: `k-${id}`, ask: { askId: id, kind: "approval", toolCallId: `c-${id}`, ...more } });
const yes = (askId: string, more: object = {}): object => ({ askId, status: "resolved", ...more });
const none: AgHostWord = { started: [] };
const run = (open: AgPendingAsk[], given: AgGiven[], host: AgHostWord = none) => {
  const { settled, missing, refused, notApplied } = checkAnswerSet(open, given, host);
  return { settled: Object.fromEntries([...settled].map(([key, { by }]) => [key, by])), missing: missing.map(({ key }) => key), refused: refused.map(({ path, code }) => `${path.join(".")} ${code}`), left: notApplied.map(({ path }) => path.join(".")) };
};

describe("a set of answers against what is open", () => {
  const client = { runBy: "client" as const };
  const open = [ask("a"), ask("b"), { ...ask("c"), ...client }];
  it("comes together from several inputs, answers and results", () => {
    expect(run(open, [{ answers: [yes("a")] }, { answers: [{ askId: "b", status: "declined" }], results: [{ toolCallId: "c-c", content: [] }] }])).toEqual({ settled: { "k-a": "answer", "k-b": "answer", "k-c": "result" }, missing: [], refused: [], left: [] });
    expect(run(open, [{ answers: [yes("a")] }])).toMatchObject({ missing: ["k-b", "k-c"], refused: [] });
  });
  it("names what is missing without what the model wrote, also in the error", () => {
    const named = { ...ask("a"), toolCall: { name: "pay", input: { iban: "PLANTED" } }, input: "of the package's own" };
    const { missing, waiting } = checkAnswerSet([named, ask("b")], [], none);
    for (const list of [missing, waiting, new AgInputRefusedError([{ path: [], code: "incomplete" }], [named, ask("b")]).missing]) expect(list).toEqual([ask("a"), ask("b")]);
    expect(named.toolCall.name).toBe("pay");
  });
  it("gives each answer its place", () => {
    const { settled } = checkAnswerSet(open, [{}, { answers: [yes("b", { reply: { x: 1 } })] }], none);
    expect(settled.get("k-b")).toEqual({ by: "answer", answer: { askId: "b", status: "resolved", reply: { x: 1 } }, path: [1, "answers", 0] });
  });
  it("refuses what names no open question, one answer too many, and what is no answer", () => {
    expect(run(open, [{ answers: [yes("z"), yes("a"), null, { askId: "b", status: "maybe" }], results: [{ toolCallId: "c-z", content: [] }, { toolCallId: "c-c", content: [] }, { toolCallId: "c-c", content: [] }, 7] }])).toEqual({
      settled: { "k-a": "answer", "k-c": "result" },
      missing: ["k-b"],
      refused: ["0.answers.0.askId not-open", "0.answers.2 malformed", "0.answers.3 malformed", "0.results.0.toolCallId not-open", "0.results.2.toolCallId twice", "0.results.3 malformed"],
      left: [],
    });
    expect(run([ask("a", { requestState: "s1" })], [{ answers: [yes("a", { requestState: "s2" })] }])).toMatchObject({ settled: {}, refused: ["0.answers.0.requestState malformed"] });
  });
  it("a yes that names two requests, or one without an id, is a yes to neither", () => {
    const twins = [{ ...ask("a"), key: "1" }, { ...ask("a"), key: "2" }, ask("b")];
    expect(run(twins, [{ answers: [yes("a"), yes("b")] }])).toEqual({ settled: { 1: "unclear", 2: "unclear", "k-b": "answer" }, missing: [], refused: [], left: ["0.answers.0"] });
    expect(run([{ ...ask("a"), unclear: true }], [{ answers: [yes("a")] }])).toMatchObject({ settled: { "k-a": "unclear" }, left: ["0.answers.0"] });
    expect(run([ask("")], [{ answers: [yes("")] }])).toMatchObject({ settled: { "k-": "unclear" }, left: ["0.answers.0"] });
    expect(run([ask("a", { toolCallId: "same" }), ask("b", { toolCallId: "same" })], [{ answers: [yes("a")], results: [{ toolCallId: "same", content: [] }] }])).toMatchObject({ settled: { "k-a": "unclear", "k-b": "unclear" }, left: ["0.answers.0", "0.results.0"] });
    expect(run([ask("a", { toolCallId: undefined }), ask("b", { toolCallId: undefined })], [{ answers: [yes("a"), yes("b")] }])).toMatchObject({ settled: { "k-a": "answer", "k-b": "answer" }, refused: [] });
  });
  it("the host's word wins over an answer, and has to be there", () => {
    expect(run(open, [{ answers: [yes("a"), yes("b"), yes("c")] }], { started: ["k-a", "k-c"], finished: [{ key: "k-c", outcome: 1 }], deny: ["k-b"] })).toEqual({ settled: { "k-c": "finished", "k-a": "started", "k-b": "denied" }, missing: [], refused: [], left: ["0.answers.0", "0.answers.1", "0.answers.2"] });
    for (const host of [undefined, {}, { started: "k-a" }]) expect(checkAnswerSet(open, [], host as unknown as AgHostWord).refused).toEqual([{ path: ["host", "started"], code: "started-missing" }]);
    expect(run(open, [], { started: ["x"], deny: ["y"], finished: [{ key: "z", outcome: 1 }] }).refused).toEqual(["host.finished.0 not-open", "host.started.0 not-open", "host.deny.0 not-open"]);
  });
  describe("a call that may have run", () => {
    const ran = { ...ask("a"), mayHaveRun: true as const };
    it("stays open until the host speaks: no client settles it", () => {
      for (const one of [yes("a"), { askId: "a", status: "declined" }]) {
        expect(run([ran, ask("b")], [{ answers: [one, yes("b")] }])).toEqual({ settled: { "k-b": "answer" }, missing: ["k-a"], refused: ["0.answers.0.askId not-open"], left: [] });
      }
      expect(run([{ ...ran, runBy: "client" }], [{ results: [{ toolCallId: "c-a", content: [] }] }])).toEqual({ settled: {}, missing: ["k-a"], refused: ["0.results.0.toolCallId not-open"], left: [] });
      expect(run([ran], [])).toMatchObject({ settled: {}, missing: ["k-a"] });
    });
    it.each([[1], ["true"], ["yes"], [{}], [[]], [null]])("counts as one whatever the mark has become: %j", (mark) => {
      expect(run([{ ...ran, mayHaveRun: mark as never }], [{ answers: [yes("a")] }])).toEqual({ settled: {}, missing: ["k-a"], refused: ["0.answers.0.askId not-open"], left: [] });
      expect(run([{ ...ran, mayHaveRun: false as never }], [{ answers: [yes("a")] }])).toMatchObject({ settled: { "k-a": "answer" }, refused: [] });
    });
    it("the host settles it, and an answer of before the stop is left out without a refusal", () => {
      expect(run([ran], [{ answers: [yes("a")] }], { started: ["k-a"] })).toEqual({ settled: { "k-a": "started" }, missing: [], refused: [], left: ["0.answers.0"] });
      expect(run([ran], [], { started: [], finished: [{ key: "k-a", outcome: 1 }] })).toMatchObject({ settled: { "k-a": "finished" }, missing: [] });
    });
    it("no word of the host brings the old yes back", () => {
      const old = { started: [], notStarted: ["k-a"] } as AgHostWord;
      expect(run([ran], [{ answers: [yes("a")] }], old)).toEqual({ settled: {}, missing: ["k-a"], refused: ["0.answers.0.askId not-open"], left: [] });
    });
    it("is never told as one that never ran: not by the host's no, not when its id is unclear", () => {
      expect(run([ran, ask("b")], [], { started: [], deny: ["k-a", "k-b"] })).toMatchObject({ settled: { "k-a": "started", "k-b": "denied" }, missing: [] });
      expect(run([{ ...ran, unclear: true }], [{ answers: [yes("a")] }])).toMatchObject({ settled: {}, missing: ["k-a"], refused: ["0.answers.0.askId not-open"] });
      expect(run([ran, { ...ask("a"), key: "other" }], [{ answers: [yes("a")] }])).toEqual({ settled: { other: "unclear" }, missing: ["k-a"], refused: [], left: ["0.answers.0"] });
    });
  });
  describe("two pauses open at once", () => {
    const [old, fresh] = [{ ...ask("a"), pause: "p1", mayHaveRun: true as const }, { ...ask("b"), pause: "p2" }];
    const also = { ...ask("c"), pause: "p2" };
    const check = (open: AgPendingAsk[], given: AgGiven[], host: AgHostWord = none) => {
      const { settled, missing, waiting, refused, pause } = checkAnswerSet(open, given, host);
      return { settled: [...settled.keys()], missing: missing.map(({ key }) => key), waiting: waiting.map(({ key }) => key), codes: refused.map(({ code }) => code), pause };
    };
    it("a set for one of them is complete, and the other stays open", () => {
      expect(check([old, fresh], [{ answers: [yes("b")] }])).toEqual({ settled: ["k-b"], missing: ["k-a"], waiting: [], codes: [], pause: "p2" });
      expect(check([old, fresh], [], { started: ["k-a"] })).toEqual({ settled: ["k-a"], missing: ["k-b"], waiting: [], codes: [], pause: "p1" });
    });
    it("a part of one is not complete, and nothing is neither", () => {
      expect(check([old, fresh, also], [{ answers: [yes("b")] }])).toEqual({ settled: ["k-b"], missing: ["k-a", "k-c"], waiting: ["k-c"], codes: [], pause: "p2" });
      expect(check([old, fresh], [])).toEqual({ settled: [], missing: ["k-a", "k-b"], waiting: ["k-a", "k-b"], codes: [], pause: undefined });
    });
    it("something for both is refused", () => {
      expect(check([old, fresh], [{ answers: [yes("b")] }], { started: ["k-a"] }).codes).toEqual(["two-pauses"]);
      expect(check([{ ...ask("a"), pause: "p1" }, fresh], [{ answers: [yes("a")] }, { answers: [yes("b")] }]).codes).toEqual(["two-pauses"]);
    });
    it("the call that may have run still takes no yes of a client once the other pause is settled", () => {
      expect(check([old], [{ answers: [yes("a")] }])).toMatchObject({ settled: [], missing: ["k-a"], waiting: ["k-a"], codes: ["not-open"] });
    });
    it("the no to an unclear question goes in with its own pause only", () => {
      const unclear = { ...ask("x"), unclear: true as const, pause: "p1" };
      expect(check([unclear, fresh], [{ answers: [yes("b")] }])).toEqual({ settled: ["k-b"], missing: ["k-x"], waiting: [], codes: [], pause: "p2" });
      expect(check([{ ...unclear, pause: "p2" }, fresh], [{ answers: [yes("b")] }])).toMatchObject({ settled: ["k-x", "k-b"], missing: [], waiting: [] });
    });
    it("without the member there is one pause, as before", () => {
      expect(check([ask("a"), ask("b")], [{ answers: [yes("a")] }])).toEqual({ settled: ["k-a"], missing: ["k-b"], waiting: ["k-b"], codes: [], pause: undefined });
    });
  });
  it("names a member of the input that nobody serves, and applies the rest", () => {
    const input = { protocol: "agjson", kind: "send", threadId: "t", inputId: "i", answers: [yes("a")], uiActions: [{}], later: 1 };
    const { notApplied, settled, refused } = checkAnswerSet([ask("a")], [input as AgGiven], none);
    expect(notApplied).toEqual([{ path: [0, "uiActions"], reason: "This version does not know the member." }, { path: [0, "later"], reason: "This version does not know the member." }]);
    expect([settled.size, refused]).toEqual([1, []]);
  });
  it("the host's word inside an input is nothing", () => {
    expect(run(open, [{ started: ["k-a"], deny: ["k-b"] } as AgGiven])).toMatchObject({ settled: {}, missing: ["k-a", "k-b", "k-c"] });
  });
  it("a member of an answer that nobody knows is named", () => {
    expect(run([ask("a")], [{ answers: [yes("a", { editedInput: { x: 1 } })] }])).toEqual({ settled: { "k-a": "answer" }, missing: [], refused: [], left: ["0.answers.0.editedInput"] });
  });
  it("a client's result never settles a question that waits for a person, and a yes never one that the client's tool has to", () => {
    expect(run(open, [{ results: [{ toolCallId: "c-a", content: [] }], answers: [yes("c")] }])).toEqual({ settled: {}, missing: ["k-a", "k-b", "k-c"], refused: ["0.answers.0.status reply-not-applicable", "0.results.0.toolCallId not-open"], left: [] });
    expect(run(open, [{ answers: [{ askId: "c", status: "declined" }] }])).toMatchObject({ settled: { "k-c": "answer" }, refused: [] });
    // The no stands, and a result that comes with it or after it settles nothing.
    for (const status of ["declined", "cancelled"]) for (const given of [[{ answers: [{ askId: "c", status }], results: [{ toolCallId: "c-c", content: [] }] }], [{ answers: [{ askId: "c", status }] }, { results: [{ toolCallId: "c-c", content: [] }] }]]) {
      expect(run(open, given as AgGiven[])).toMatchObject({ settled: { "k-c": "answer" }, refused: [`${given.length - 1}.results.0.toolCallId not-open`] });
    }
  });
  it("never throws, whatever stands in the lists", () => {
    const odd: unknown[] = [null, 7, "x", [], {}, [null], [[]], { answers: null }, { answers: "x" }, { results: {} }, { answers: [undefined] }];
    for (const v of odd) {
      for (const given of [v, [v]]) expect(() => checkAnswerSet(open, given as AgGiven[], none)).not.toThrow();
      for (const host of [v, { started: v }, { started: [], deny: v }, { started: [], finished: v }, { started: [], finished: [v] }]) expect(() => checkAnswerSet(open, [], host as AgHostWord)).not.toThrow();
    }
    expect(run(open, [null, { answers: "x" }] as unknown as AgGiven[]).refused).toEqual(["0 malformed", "1.answers malformed"]);
  });
  it("changes nothing of what it was given", () => {
    const given = [{ answers: [yes("a")] }];
    const before = JSON.stringify([open, given]);
    checkAnswerSet(open, given, none);
    expect(JSON.stringify([open, given])).toBe(before);
  });
});

it("the error names codes and places, and no value", () => {
  const error = new AgInputRefusedError([{ path: [0, "answers", 1], code: "twice" }, { path: [], code: "incomplete" }, { path: [1], code: "twice" }], [ask("a")]);
  expect(error).toMatchObject({ name: "AgInputRefusedError", message: "The input can't be applied: twice, incomplete", missing: [{ key: "k-a" }] });
});

describe("two open questions with one key", () => {
  it("are both unclear: no answer settles either, and the set holds no yes", () => {
    const [one, two] = [ask("a"), { ...ask("b"), key: "k-a" }];
    const { settled, refused } = checkAnswerSet([one, two], [{ answers: [yes("a")] }], { started: [] });
    expect([...settled.values()].map(({ by }) => by)).toEqual(["unclear"]);
    expect(refused).toEqual([]);
  });
});

describe("a person is asked again", () => {
  const had = () => true;
  const old: AgPendingAsk = { ...ask("a", { message: "Pay 5?", expiresAt: "2026-01-01T00:00:00Z", requestState: "s" }), mayHaveRun: true };
  const refused = (open: AgPendingAsk[], keys: unknown): string[] => {
    try {
      askedAgain(open, keys as string[], had);
      return [];
    } catch (error) {
      if (!(error instanceof AgInputRefusedError)) throw error;
      return error.refused.map(({ path, code }) => `${path.join(".")} ${code}`);
    }
  };
  it("the same question with a new id, the reason for it, and no old deadline", () => {
    const again = askedAgain([old, ask("b")], ["k-a"], had);
    expect([...again.keys()]).toEqual(["k-a"]);
    const { askId, ...rest } = again.get("k-a")!;
    expect(askId).toMatch(/^again-[0-9a-f]{32}$/);
    expect(rest).toEqual({ kind: "approval", toolCallId: "c-a", message: `${ASKED_AGAIN} Pay 5?`, requestState: "s" });
    expect(old.ask.askId).toBe("a");
  });
  it("an answer to the old question finds nothing, one to the new question counts", () => {
    const now = [{ key: "new", ask: askedAgain([old], ["k-a"], had).get("k-a")! }];
    expect(run(now, [{ answers: [yes("a", { requestState: "s" })] }])).toEqual({ settled: {}, missing: ["new"], refused: ["0.answers.0.askId not-open"], left: [] });
    expect(run(now, [{ answers: [yes(now[0]!.ask.askId, { requestState: "s" })] }])).toMatchObject({ settled: { new: "answer" }, refused: [] });
  });
  it("the id is another one each time, why it's asked again is said once, and the old reason stays", () => {
    const first = askedAgain([{ ...old, ask: { ...old.ask, reason: "It costs money." } }], ["k-a"], had).get("k-a")!;
    const second = askedAgain([{ ...old, ask: first }], ["k-a"], had).get("k-a")!;
    expect(second.askId).not.toBe(first.askId);
    expect([first.reason, second.reason]).toEqual(["It costs money.", "It costs money."]);
    expect([first.message, second.message]).toEqual([`${ASKED_AGAIN} Pay 5?`, `${ASKED_AGAIN} Pay 5?`]);
    expect(askedAgain([{ ...old, ask: first }], ["k-a"], () => false).get("k-a")!.message).toBe(`${NOT_RUN} Pay 5?`);
    // What another one wrote is not touched, also where it begins with the same words.
    expect(askedAgain([{ ...old, ask: { ...old.ask, message: `${NOT_RUN} Pay 5?` } }], ["k-a"], had).get("k-a")!.message).toBe(`${ASKED_AGAIN} ${NOT_RUN} Pay 5?`);
  });
  it("a question that had no words names the call and asks", () => {
    const { message: _, ...bare } = old.ask;
    const again = (nameOf?: () => string | undefined, more: object = {}): string => askedAgain([{ ...old, ask: { ...bare, ...more } as never }], ["k-a"], had, nameOf).get("k-a")!.message!;
    expect(again(() => "pay_invoice")).toBe(`${ASKED_AGAIN} Do you want pay_invoice to run now?`);
    expect(again()).toBe(`${ASKED_AGAIN} Do you want this call to run now?`);
    expect(again(() => " ", { message: "  " })).toBe(`${ASKED_AGAIN} Do you want this call to run now?`);
    expect(again(() => "choose", { kind: "form" })).toBe(`${NOT_RUN} What is your answer for choose now?`);
    // Asked a third time it's the same question once.
    const second = askedAgain([{ ...old, ask: bare as never }], ["k-a"], had, () => "pay_invoice").get("k-a")!;
    expect(askedAgain([{ ...old, ask: second }], ["k-a"], had, () => "pay_invoice").get("k-a")!.message).toBe(second.message);
  });
  it("a new question that nobody has answered stays the same one, so that a report can be given again", () => {
    const next = askedAgain([old], ["k-a"], had).get("k-a")!;
    expect(askedAgain([{ key: "new", ask: next }], ["new"], had).get("new")).toBe(next);
    expect(askedAgain([{ key: "new", ask: next, mayHaveRun: true }], ["new"], had).get("new")!.askId).not.toBe(next.askId);
    expect(refused([{ key: "new", ask: next, unclear: true }], ["new"])).toEqual(["keys.0 reply-not-applicable"]);
  });
  it("calls of two pauses don't go together, as their answers wouldn't", () => {
    const [one, two] = [{ ...old, pause: "p1" }, { ...ask("b"), mayHaveRun: true as const, pause: "p2" }];
    expect(refused([one, two], ["k-a", "k-b"])).toEqual(["keys two-pauses"]);
    expect(refused([one, two], ["k-a"])).toEqual([]);
  });
  it("says that something was approved only of an approval, and takes a message that is no text for none", () => {
    expect(askedAgain([{ ...old, ask: { ...old.ask, kind: "form" as never } }], ["k-a"], had).get("k-a")!.message).toBe(`${NOT_RUN} Pay 5?`);
    const odd = askedAgain([{ ...old, ask: { ...old.ask, message: 7 as never, duringRun: true } as never }], ["k-a"], had).get("k-a")!;
    expect(odd.message).toBe(`${ASKED_AGAIN} Do you want this call to run now?`);
    expect(odd).not.toHaveProperty("duringRun");
  });
  it("only for calls that may have run, each named once and without doubt", () => {
    expect(refused([old, ask("b")], ["k-b", "k-z", "k-a", "k-a"])).toEqual(["keys.0 reply-not-applicable", "keys.1 not-open", "keys.3 twice"]);
    expect(refused([old], [])).toEqual(["keys incomplete"]);
    expect(refused([old], "k-a")).toEqual(["keys malformed"]);
    for (const odd of ["true", "false", 1, {}]) expect(refused([{ ...old, mayHaveRun: odd as never }], ["k-a"])).toEqual(["keys.0 reply-not-applicable"]);
    expect(refused([old, { ...ask("b", { toolCallId: "c-a" }) }], ["k-a"])).toEqual(["keys.0 not-offered"]);
    expect(refused([{ ...old, unclear: true }], ["k-a"])).toEqual(["keys.0 not-offered"]);
  });
});
