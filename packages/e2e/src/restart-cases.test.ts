/** The table of cases for a call that may have run: green on a converter that holds the rule, red on each known mistake. */
import { type AgGiven, type AgHostWord, AgInputRefusedError, type AgPendingAsk, askedAgain, checkAnswerSet, NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT, RESULT_UNKNOWN } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { problemsAfterANo, problemsAfterTheResult, problemsOf, problemsWhenAskedAgain, problemsWithNewQuestion, problemsWithTwoPauses, RESTART_CASES, RESTART_CASES_WITH_NEW_QUESTION, type RestartScene, type RestartSceneAfterTheResult, type RestartSceneAskedAgain, type RestartSceneWithNewQuestion, type RestartSceneWithTwoPauses, SAVED } from "./restart-cases.js";

/** A framework that has saved the yes, and a converter for it as the packages build theirs. */
function scene(mistake: Partial<Record<"unmarked" | "emptyListRunsIt" | "tellsNoForUnknown" | "runsAgain" | "clientMaySettle" | "streamSaysDenied", boolean>> = {}): RestartScene {
  const ask: AgPendingAsk = { key: "k", ask: { askId: "a", kind: "approval", toolCallId: "c" }, ...(mistake.unmarked ? {} : { mayHaveRun: true }) };
  let isOpen = true;
  const read = (given: readonly AgGiven[], host: AgHostWord) =>
    checkAnswerSet<string>(
      !isOpen ? [] : mistake.clientMaySettle ? [{ key: ask.key, ask: ask.ask }] : [ask],
      given,
      host as AgHostWord<string>,
    );
  return {
    open: [ask],
    saved: SAVED,
    check: read,
    resume: async (given, host) => {
      const { settled, missing, refused } = read(given, host);
      if (mistake.emptyListRunsIt && refused.length === 0 && settled.size === 0) return { runs: 1, modelSaw: "21 degrees", closedAs: "ok" };
      if (refused.length > 0 || missing.length > 0) throw new AgInputRefusedError(refused.length > 0 ? refused : [{ path: [], code: "incomplete" }], missing);
      const how = settled.get("k")!;
      isOpen = false;
      const runsNow = how.by === "answer" || (mistake.runsAgain === true && how.by === "started");
      const told = how.by === "started" ? (mistake.tellsNoForUnknown ? "denied" : RESULT_UNKNOWN) : how.by === "finished" ? how.outcome : how.by === "denied" ? "denied" : "21 degrees";
      const closedAs = how.by === "denied" || (mistake.streamSaysDenied && how.by === "started") ? "denied" : how.by === "started" ? "error" : "ok";
      return { runs: runsNow ? 1 : 0, modelSaw: told, closedAs };
    },
  };
}

const all = async (make: () => RestartScene): Promise<string[]> => (await Promise.all(RESTART_CASES.map(async (one) => (await problemsOf(one, make())).map((p) => `${one.title} | ${p}`)))).flat();

describe("a call that had its yes when the server stopped", () => {
  it.each(RESTART_CASES)("$title", async (one) => {
    expect(await problemsOf(one, scene())).toEqual([]);
  });

  it.each([
    ["the call isn't marked", { unmarked: true }, "isn't marked"],
    ["an empty list is taken as not started", { emptyListRunsIt: true }, "nobody says anything: refused, the tool doesn't run | it went through, and the tool ran 1 times"],
    ["a client's second yes runs the tool", { clientMaySettle: true }, "a client says yes again: refused, the tool doesn't run | it went through, and the tool ran 1 times"],
    ["the tool runs again", { runsAgain: true }, "the tool ran 1 times, not 0"],
    ["the framework's own refusal reaches our stream", { streamSaysDenied: true }, "our stream says denied, though nothing is known"],
    ["the model hears a no", { tellsNoForUnknown: true }, `the model didn't see "${RESULT_UNKNOWN}"`],
  ])("control: found when %s", async (_, mistake, problem) => {
    expect((await all(() => scene(mistake))).join("\n")).toContain(problem);
  });

  it("control: found when the converter doesn't show the call at all", async () => {
    expect(await problemsOf(RESTART_CASES[0]!, { ...scene(), open: [] })).toEqual(["openAsks() gives 0 calls, not the one"]);
  });
});

describe("the same, and a new message has brought a new question", () => {
  const both = (mistake?: "refusesAll" | "newOneRunsAlone" | "oldOneRunsToo" | "newOneNeverRuns"): RestartSceneWithNewQuestion => {
    let open: AgPendingAsk[] = [
      { key: "old", ask: { askId: "a", kind: "approval", toolCallId: "c" }, mayHaveRun: true },
      { key: "new", ask: { askId: "b", kind: "approval", toolCallId: "d" } },
    ];
    const read = (given: readonly AgGiven[], host: AgHostWord) => checkAnswerSet<string>(open, given, host as AgHostWord<string>);
    return {
      open,
      saved: SAVED,
      check: read,
      resume: async (given, host) => {
        const { settled, missing, refused } = read(given, host);
        const lets = mistake === "newOneRunsAlone" && refused.length === 0;
        if (mistake === "refusesAll" || refused.length > 0 || (missing.length > 0 && !lets)) throw new AgInputRefusedError(refused.length > 0 ? refused : [{ path: [], code: "incomplete" }], missing);
        open = [];
        const [old, fresh] = [settled.get("old"), settled.get("new")];
        const isYes = fresh?.by === "answer" && fresh.answer.status === "resolved";
        return {
          runs: mistake === "oldOneRunsToo" ? 1 : 0,
          newRuns: isYes && mistake !== "newOneNeverRuns" ? 1 : 0,
          modelSaw: old?.by === "started" ? RESULT_UNKNOWN : old?.by === "finished" ? old.outcome : "",
          closedAs: old?.by === "started" ? "error" : "ok",
        };
      },
    };
  };
  it.each(RESTART_CASES_WITH_NEW_QUESTION)("$title", async (one) => {
    expect(await problemsWithNewQuestion(one, both())).toEqual([]);
  });
  it.each([
    ["the converter refuses the whole step whatever the app says", "refusesAll", "refused: incomplete"],
    ["the new one runs while the old one is still open", "newOneRunsAlone", "it went through"],
    ["the old one runs too", "oldOneRunsToo", "the tool ran 1 times, not 0"],
    ["the new one's yes is lost", "newOneNeverRuns", "the new call's tool ran 0 times, not 1"],
  ] as const)("control: found when %s", async (_, mistake, problem) => {
    const found = await Promise.all(RESTART_CASES_WITH_NEW_QUESTION.map((one) => problemsWithNewQuestion(one, both(mistake))));
    expect(found.flat().join("\n")).toContain(problem);
  });
});

describe("the same, where the old call and the new question are two pauses", () => {
  const two = (mistake?: "needsAll" | "forgetsTheOther" | "takesBoth" | "losesTheMark"): RestartSceneWithTwoPauses => {
    let open: AgPendingAsk[] = [
      { key: "old", pause: "1", ask: { askId: "a", kind: "approval", toolCallId: "c" }, mayHaveRun: true },
      { key: "new", pause: "2", ask: { askId: "b", kind: "approval", toolCallId: "d" } },
    ];
    const read = (given: readonly AgGiven[], host: AgHostWord) => checkAnswerSet<string>(open, given, host as AgHostWord<string>);
    return {
      open,
      openNow: () => open,
      saved: SAVED,
      check: read,
      resume: async (given, host) => {
        const { settled, missing, waiting, refused: all } = read(given, host);
        const refused = mistake === "takesBoth" ? all.filter(({ code }) => code !== "two-pauses") : all;
        if (refused.length > 0 || (mistake === "needsAll" ? missing : waiting).length > 0) throw new AgInputRefusedError(refused.length > 0 ? refused : [{ path: [], code: "incomplete" }], waiting);
        open = mistake === "forgetsTheOther" ? [] : missing.map(({ mayHaveRun, ...one }) => (mayHaveRun && mistake !== "losesTheMark" ? { ...one, mayHaveRun } : one));
        const [old, fresh] = [settled.get("old"), settled.get("new")];
        return { runs: old?.by === "answer" ? 1 : 0, newRuns: fresh?.by === "answer" ? 1 : 0, modelSaw: old?.by === "started" ? RESULT_UNKNOWN : "", closedAs: old?.by === "started" ? "error" : "ok" };
      },
    };
  };
  it("each goes in as a step of its own, in either order", async () => {
    expect(await problemsWithTwoPauses(async () => two())).toEqual([]);
  });
  it.each([
    ["the converter wants both in one step", "needsAll", "incomplete"],
    ["the first step makes it forget the other", "forgetsTheOther", "still open"],
    ["both go in as one step", "takesBoth", "both in one step are refused"],
    ["the mark of the old call is lost", "losesTheMark", "and marked"],
  ] as const)("control: found when %s", async (_, mistake, problem) => {
    expect((await problemsWithTwoPauses(async () => two(mistake))).join("\n")).toContain(problem);
  });
});

describe("the server stops when the result has just been shown", () => {
  type Mistake = "yesRunsItAgain" | "unmarked" | "goingOnRunsIt" | "resultIsLost" | "messageRunsIt" | "neverRan";
  const shown = (isSaved: boolean, takesResults: boolean, mistake?: Mistake) => async (): Promise<RestartSceneAfterTheResult> => {
    const one = scene(mistake === "yesRunsItAgain" ? { clientMaySettle: true } : mistake === "unmarked" ? { unmarked: true } : {});
    return {
      ...one,
      open: isSaved ? [] : one.open,
      before: { runs: mistake === "neverRan" ? 0 : 1, shown: "21 degrees" },
      resume: async (given, host) => {
        if (isSaved) return { runs: mistake === "goingOnRunsIt" ? 1 : 0, modelSaw: mistake === "resultIsLost" ? "" : "21 degrees", closedAs: undefined };
        if (host.finished && !takesResults) throw new AgInputRefusedError([{ path: [], code: "not-offered" }], []);
        return one.resume(given, host);
      },
      nextMessage: async () => ({ runs: mistake === "messageRunsIt" ? 1 : 0 }),
    };
  };
  it.each([
    ["the framework had saved it", true, false],
    ["it had not, and takes a result from the app", false, true],
    ["it had not, and takes none", false, false],
  ])("%s: the tool never runs a second time", async (_, isSaved, takesResults) => {
    expect(await problemsAfterTheResult(shown(isSaved, takesResults))).toEqual([]);
  });
  it.each([
    ["the old yes runs it again", false, "yesRunsItAgain", "a client says yes again: refused, the tool doesn't run | it went through, and the tool ran 1 times"],
    ["the call isn't marked", false, "unmarked", "isn't marked"],
    ["going on runs a call whose result was saved", true, "goingOnRunsIt", "going on ran the tool 1 times"],
    ["the model never hears of the result", true, "resultIsLost", "didn't see the result that was shown"],
    ["a new message runs it again", false, "messageRunsIt", "the person writes on | the tool ran 1 times"],
    ["the scene stopped too early", false, "neverRan", "had run 0 times"],
  ] as const)("control: found when %s", async (_, isSaved, mistake, problem) => {
    expect((await problemsAfterTheResult(shown(isSaved, true, mistake))).join("\n")).toContain(problem);
  });
});

describe("the app knows that the call had not started, and the person is asked again", () => {
  type Mistake = "oldYesRunsIt" | "sameId" | "stillMarked" | "bothAreOpen" | "runsAtOnce" | "modelHears" | "clientHearsNothing" | "noReason" | "reasonInstead" | "notSaved" | "yesIsLost" | "yesCountsTwice" | "noIsUnknown" | "showsAnother" | "sameTurn" | "anotherCall" | "forgetsTheSecondYes" | "secondYesRunsIt" | "goodOneGoesIn" | "goodOneIsKept";
  const build = (mistake?: Mistake | "sentenceIsLost", words?: string) => async (): Promise<RestartSceneAskedAgain> => {
    const old: AgPendingAsk = { key: "k", ask: { askId: "a", kind: "approval", toolCallId: "c", ...(words !== undefined ? { message: words } : {}) }, mayHaveRun: true };
    let open: AgPendingAsk[] = [old];
    let isAskedAgain = false;
    let stops = 0;
    let reports = 0;
    const read = (given: readonly AgGiven[], host: AgHostWord) => checkAnswerSet<string>(open, given, host as AgHostWord<string>);
    return {
      open,
      openNow: () => open,
      state: () => (mistake === "notSaved" ? "" : JSON.stringify(open)),
      saved: SAVED,
      check: read,
      askAgain: async (keys) => {
        const { message, ...ask } = askedAgain(mistake === "showsAnother" ? open.map((one) => ({ ...one, mayHaveRun: true as const })) : open, keys, () => true).get(keys[0]!)!;
        const next = { ...ask, ...(mistake === "sameId" ? { askId: "a" } : {}), ...(mistake === "anotherCall" ? { toolCallId: "d" } : {}), message: mistake === "noReason" ? "Run it?" : mistake === "reasonInstead" ? undefined : mistake === "sentenceIsLost" ? message?.replace(/\n[^\n]*$/, "").trim() : message, ...(mistake === "reasonInstead" ? { reason: message } : {}) } as typeof ask;
        open = [{ key: `k-${next.askId}`, ask: next, ...(mistake === "stillMarked" ? { mayHaveRun: true as const } : {}) }, ...(mistake === "bothAreOpen" ? [old] : [])];
        isAskedAgain = true;
        return { turnId: `t${mistake === "sameTurn" ? next.askId : ++reports}`, asks: mistake === "clientHearsNothing" ? [] : [next], runs: mistake === "runsAtOnce" ? 1 : 0, modelCalls: mistake === "modelHears" ? 1 : 0 };
      },
      stopsAgainAfter: async (given) => {
        const { settled } = read(given, { started: [] });
        if (settled.size !== 1) throw new Error("the answer doesn't fit");
        stops += 1;
        if (mistake !== "forgetsTheSecondYes") open = open.map((one) => ({ ...one, mayHaveRun: true as const }));
      },
      resume: async (given, host) => {
        const namesOld = given.some(({ answers = [] }) => answers.some((one) => (one as { askId: string }).askId === "a"));
        if (mistake === "secondYesRunsIt" && stops > 0) return { runs: 1, modelSaw: "", closedAs: "ok" };
        if (mistake === "oldYesRunsIt" && isAskedAgain && namesOld) return { runs: 1, modelSaw: "", closedAs: "ok" };
        const { settled, missing, refused } = read(given, host);
        if (mistake === "goodOneIsKept" && refused.length > 0 && settled.size > 0) open = open.map((one) => ({ ...one, answered: true }));
        if ((refused.length > 0 && !(mistake === "goodOneGoesIn" && settled.size > 0)) || missing.length > 0) throw new AgInputRefusedError(refused.length > 0 ? refused : [{ path: [], code: "incomplete" }], missing);
        const [how] = settled.values();
        if (mistake !== "yesCountsTwice") open = [];
        const isYes = how?.by === "answer" && how.answer.status === "resolved";
        return { runs: isYes && mistake !== "yesIsLost" ? 1 : 0, modelSaw: !isYes && mistake === "noIsUnknown" ? RESULT_UNKNOWN : "", closedAs: isYes ? "ok" : "denied" };
      },
    };
  };
  it("nothing runs until the new question has its yes, and the old yes counts for nothing", async () => {
    expect(await problemsWhenAskedAgain(build())).toEqual([]);
  });
  it.each([NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT])("a question says it again when it ended with: %s", async (sentence) => {
    const words = `Run it?\n${sentence}`;
    expect(await problemsWhenAskedAgain(build(undefined, words))).toEqual([]);
    expect((await problemsWhenAskedAgain(build("sentenceIsLost", words))).join("\n")).toContain("the new one says too");
  });
  it.each([
    ["the old yes still runs it", "oldYesRunsIt", "the old yes is refused"],
    ["the new question has the old id", "sameId", "a new askId"],
    ["the call is still marked", "stillMarked", "isn't marked"],
    ["the new question is about another call", "anotherCall", "about the same call"],
    ["the old question stays open beside it", "bothAreOpen", "gives 2 questions, not one"],
    ["the call runs at once", "runsAtOnce", "asking again runs nothing"],
    ["the model is called before the answer", "modelHears", "doesn't call the model"],
    ["the client gets no question", "clientHearsNothing", "the client gets this one question"],
    ["nobody says why", "noReason", "begins with why it comes again"],
    ["why stands in the reason", "reasonInstead", "begins with why it comes again"],
    ["the app saves the same text", "notSaved", "has changed"],
    ["the new yes runs nothing", "yesIsLost", "a yes to the new question runs it once"],
    ["the same yes runs it twice", "yesCountsTwice", "the same yes again runs nothing"],
    ["the question that nobody has answered gets another id", "showsAnother", "shows the same question"],
    ["the same question comes in the same turn again", "sameTurn", "in a turn of its own"],
    ["the mark is missing after a second stop", "forgetsTheSecondYes", "the call is open and marked again"],
    ["after a second stop the second yes runs it", "secondYesRunsIt", "the second yes is refused"],
    ["the good one of two answers goes in", "goodOneGoesIn", "the whole input is refused"],
    ["the good one of two answers is kept", "goodOneIsKept", "nothing of it is kept"],
    ["a no reaches the model as not known", "noIsUnknown", "the person says no to the new question: a plain no"],
  ] as const)("control: found when %s", async (_, mistake, problem) => {
    expect((await problemsWhenAskedAgain(build(mistake))).join("\n")).toContain(problem);
  });
});

describe("the person had said no when the server stopped", () => {
  const build = (mistake?: "isOpenAgain" | "runs" | "isUnknown" | "blocks") => async () => {
    const open: AgPendingAsk[] = mistake === "isOpenAgain" ? [{ key: "k", ask: { askId: "a", kind: "approval", toolCallId: "c" } }] : [];
    const scene: RestartScene = {
      open,
      saved: SAVED,
      check: (given, host) => checkAnswerSet(open, given, host),
      resume: async (given, host) => {
        const { refused, missing } = checkAnswerSet(open, given, host);
        if (refused.length > 0 || missing.length > 0 || mistake === "blocks") throw new AgInputRefusedError(refused.length > 0 ? refused : [{ path: [], code: "incomplete" }], missing);
        return { runs: mistake === "isOpenAgain" || mistake === "runs" ? 1 : 0, modelSaw: mistake === "isUnknown" ? RESULT_UNKNOWN : "denied", closedAs: "denied" };
      },
    };
    return { scene, askId: "a" };
  };
  it("the no stays a no", async () => {
    expect(await problemsAfterANo(build())).toEqual([]);
  });
  it.each([
    ["it is an open question again", "isOpenAgain", "a later yes | it went through, and the tool ran 1 times"],
    ["going on runs the tool", "runs", "going on ran the tool 1 times"],
    ["the model hears that nothing is known", "isUnknown", "though the person had said no"],
    ["the app can't go on", "blocks", "going on was refused as incomplete"],
  ] as const)("control: found when %s", async (_, mistake, problem) => {
    expect((await problemsAfterANo(build(mistake))).join("\n")).toContain(problem);
  });
});
