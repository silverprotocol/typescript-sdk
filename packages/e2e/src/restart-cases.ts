/**
 * What every input converter does with a call that had its yes when the server stopped, and that has no result: one
 * table of cases, run by each package with its real framework.
 *
 * A package gives a {@link RestartScene} for each case, built anew: the app saved what `answers()` gave it, before it
 * started the run; the tool may have run; and that state was loaded again. An app that saves only the pause, before the
 * yes, has nothing in which such a call shows, and each package's README has to say so. {@link problemsOf} says what went wrong; a test expects an empty list.
 */
import { type AgAnswerCheck, type AgGiven, type AgHostWord, AgInputRefusedError, type AgPausedAsk, type AgPendingAsk, RESULT_UNKNOWN, ASKED_AGAIN, NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT, NOT_RUN } from "@silverprotocol/core";

/** A package can end a question with one of these, where the card of its call isn't all that the tool gets. */
const SENTENCES = [NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT];
/** The sentence on details that aren't shown, if the words end with one. */
const notAllShownOf = (words: string): string => SENTENCES.find((one) => words.endsWith(one)) ?? "";
const withoutNotAllShown = (words: string): string => words.slice(0, words.length - notAllShownOf(words).length).trim();

export interface RestartScene {
  /** What `openAsks()` gives after the restart. The scene has this one call. */
  open: readonly AgPendingAsk[];
  /** The converter's `check()` with the loaded state. */
  check(given: readonly AgGiven[], host: AgHostWord): AgAnswerCheck;
  /**
   * The converter's `answers()`, and then the framework's run to its end, through the package's normalizer. Throws what
   * `answers()` throws. Called a second time, it goes on from the state that the first run left.
   */
  resume(given: readonly AgGiven[], host: AgHostWord): Promise<{
    /** How often the tool ran in this resume. */
    runs: number;
    modelSaw: string;
    /** The `outcome` of the call's `tool.done` in our own stream; undefined if it has none. */
    closedAs: string | undefined;
  }>;
  /** A saved result as this package's `finished` takes it, with the text {@link SAVED} in it. */
  saved: unknown;
}

/** The text that the tool's saved result holds. */
export const SAVED = "saved-before-the-stop";

type Want = { refused: string } | { runs: 0 | 1; modelSees?: string; closedAs?: "denied" | "ok" };
export interface RestartCase {
  title: string;
  given: (open: AgPendingAsk) => readonly AgGiven[];
  host: (key: string, saved: unknown) => AgHostWord;
  want: Want;
}

const nothing = (): AgHostWord => ({ started: [] });
const answer = (status: string) => ({ ask }: AgPendingAsk): AgGiven[] => [{ answers: [{ askId: ask.askId, status }] }];

export const RESTART_CASES: readonly RestartCase[] = [
  { title: "nobody says anything: refused, the tool doesn't run", given: () => [], host: nothing, want: { refused: "incomplete" } },
  { title: "a client says yes again: refused, the tool doesn't run", given: answer("resolved"), host: nothing, want: { refused: "not-open" } },
  { title: "a client says no: refused, since the tool may have run", given: answer("declined"), host: nothing, want: { refused: "not-open" } },
  { title: "a client sends a result: refused", given: ({ ask }) => [{ results: [{ toolCallId: ask.toolCallId ?? "", content: [{ type: "text", text: "forged" }] }] }], host: nothing, want: { refused: "not-open" } },
  { title: "the app doesn't know: it never runs again, and the model hears that", given: () => [], host: (key) => ({ started: [key] }), want: { runs: 0, modelSees: RESULT_UNKNOWN } },
  { title: "the app doesn't know, and the client's old yes comes along: the same", given: answer("resolved"), host: (key) => ({ started: [key] }), want: { runs: 0, modelSees: RESULT_UNKNOWN } },
  { title: "the app has the result: the model gets it, and the tool doesn't run", given: () => [], host: (key, outcome) => ({ started: [], finished: [{ key, outcome }] }), want: { runs: 0, modelSees: SAVED, closedAs: "ok" } },
  { title: "the app says no without knowing: the model hears that it isn't known", given: () => [], host: (key) => ({ started: [], deny: [key] }), want: { runs: 0, modelSees: RESULT_UNKNOWN } },
];

/** What a converter does otherwise than the case says. Empty: nothing. */
export async function problemsOf({ given, host, want }: RestartCase, scene: RestartScene): Promise<string[]> {
  const [one, ...more] = scene.open;
  if (one === undefined || more.length > 0) return [`openAsks() gives ${scene.open.length} calls, not the one`];
  const problems = one.mayHaveRun === true ? [] : ["the call isn't marked with mayHaveRun"];
  const input = given(one);
  const word = host(one.key, scene.saved);
  const check = scene.check(input, word);
  const isMissing = check.missing.some(({ key }) => key === one.key);
  if (isMissing !== "refused" in want) problems.push(isMissing ? "check() says that the call still waits" : "check() says that the call is settled");
  try {
    const { runs, modelSaw, closedAs } = await scene.resume(input, word);
    if ("refused" in want) return [...problems, `it went through, and the tool ran ${runs} times`];
    if (runs !== want.runs) problems.push(`the tool ran ${runs} times, not ${want.runs}`);
    if (want.modelSees !== undefined && !modelSaw.includes(want.modelSees)) problems.push(`the model didn't see "${want.modelSees}"`);
    // Nobody can say of such a call that it was refused: the framework's own refusal, which holds it still, stays inside.
    if (want.modelSees === RESULT_UNKNOWN && closedAs === "denied") problems.push("our stream says denied, though nothing is known");
    if (want.closedAs !== undefined && closedAs !== want.closedAs) problems.push(`our stream says ${closedAs}, not ${want.closedAs}`);
    if (want.modelSees !== RESULT_UNKNOWN && modelSaw.includes(RESULT_UNKNOWN)) problems.push("the model heard that nothing is known");
    const again = await scene.resume(input, word).catch((error: unknown) => {
      if (error instanceof AgInputRefusedError) return { runs: 0 };
      throw error;
    });
    if (again.runs !== 0) problems.push(`the same input again: the tool ran ${again.runs} times`);
  } catch (error) {
    if (!(error instanceof AgInputRefusedError)) throw error;
    const codes = error.refused.map(({ code }) => code as string);
    if (!("refused" in want)) problems.push(`refused: ${codes.join(", ")}`);
    else if (!codes.includes(want.refused)) problems.push(`refused as ${codes.join(", ")}, not as ${want.refused}`);
  }
  return problems;
}

/**
 * The same call, and meanwhile the person has sent a new message: that run now waits with a question of its own. `open`
 * holds both, the old call marked and the new one not. This is for a framework in which both are one pause; for one in
 * which they are two, see {@link problemsWithTwoPauses}.
 */
export interface RestartSceneWithNewQuestion extends Omit<RestartScene, "resume"> {
  /** `runs`, `closedAs`: of the old call. `newRuns`: how often the new call's tool ran. */
  resume(given: readonly AgGiven[], host: AgHostWord): Promise<Awaited<ReturnType<RestartScene["resume"]>> & { newRuns: number }>;
}

type Both = Exclude<Want, { refused: string }> & { newRuns: 0 | 1 };
export interface RestartCaseWithNewQuestion {
  title: string;
  /** The person's answer to the new question. */
  status: "resolved" | "declined";
  host: (oldKey: string, saved: unknown) => AgHostWord;
  want: { refused: string } | Both;
}

export const RESTART_CASES_WITH_NEW_QUESTION: readonly RestartCaseWithNewQuestion[] = [
  { title: "yes to the new one, and nobody says what became of the old one: refused, nothing runs", status: "resolved", host: nothing, want: { refused: "incomplete" } },
  { title: "yes to the new one, the old one not known: only the new one runs", status: "resolved", host: (key) => ({ started: [key] }), want: { runs: 0, newRuns: 1, modelSees: RESULT_UNKNOWN } },
  { title: "yes to the new one, the old one's result saved: only the new one runs", status: "resolved", host: (key, outcome) => ({ started: [], finished: [{ key, outcome }] }), want: { runs: 0, newRuns: 1, modelSees: SAVED, closedAs: "ok" } },
  { title: "no to the new one, the old one not known: nothing runs", status: "declined", host: (key) => ({ started: [key] }), want: { runs: 0, newRuns: 0, modelSees: RESULT_UNKNOWN } },
];

/** As {@link problemsOf}, for {@link RESTART_CASES_WITH_NEW_QUESTION}. */
export async function problemsWithNewQuestion({ title, status, host, want }: RestartCaseWithNewQuestion, scene: RestartSceneWithNewQuestion): Promise<string[]> {
  const old = scene.open.filter(({ mayHaveRun }) => mayHaveRun === true);
  const fresh = scene.open.filter(({ mayHaveRun }) => mayHaveRun === undefined);
  if (old.length !== 1 || fresh.length !== 1) return [`openAsks() gives ${old.length} calls that may have run and ${fresh.length} new questions, not one of each`];
  const newRuns: number[] = [];
  const one: RestartScene = {
    open: old,
    saved: scene.saved,
    check: scene.check,
    resume: async (given, word) => {
      const done = await scene.resume(given, word);
      newRuns.push(done.newRuns);
      return done;
    },
  };
  const problems = await problemsOf({ title, host, want, given: () => [{ answers: [{ askId: fresh[0]!.ask.askId, status }] }] }, one);
  if (!("refused" in want) && newRuns.length > 0 && newRuns[0] !== want.newRuns) problems.push(`the new call's tool ran ${newRuns[0]} times, not ${want.newRuns}`);
  if (newRuns.slice(1).some((runs) => runs !== 0)) problems.push("the same input again: the new call's tool ran again");
  return problems;
}

/** A framework in which the old call and the new question are two pauses, open at once: each has its `pause`. */
export interface RestartSceneWithTwoPauses extends RestartSceneWithNewQuestion {
  /** What `openAsks()` gives now, after the steps so far. */
  openNow(): readonly AgPendingAsk[];
}

/** Each pause goes in as a step of its own, in either order. Gives what went wrong; each scene is built anew. */
export async function problemsWithTwoPauses(build: () => Promise<RestartSceneWithTwoPauses>): Promise<string[]> {
  const problems: string[] = [];
  const say = (step: string, isRight: boolean): void => void (isRight || problems.push(step));
  const start = async () => {
    const scene = await build();
    const old = scene.open.find(({ mayHaveRun }) => mayHaveRun === true);
    const fresh = scene.open.find(({ mayHaveRun }) => mayHaveRun === undefined);
    if (scene.open.length !== 2 || old?.pause === undefined || fresh?.pause === undefined || old.pause === fresh.pause) throw new Error("the scene has to have one old call and one new question, each with a pause of its own");
    const yes = ({ ask }: AgPendingAsk): AgGiven[] => [{ answers: [{ askId: ask.askId, status: "resolved" }] }];
    const codes = (given: readonly AgGiven[], host: AgHostWord): Promise<string[]> =>
      scene.resume(given, host).then(() => ["it went through"], (error: unknown) => {
        if (error instanceof AgInputRefusedError) return error.refused.map(({ code }) => code);
        throw error;
      });
    const open = (): string[] => scene.openNow().map(({ key, mayHaveRun }) => `${key}${mayHaveRun === true ? " (may have run)" : ""}`);
    return { scene, old, fresh, yes, codes, open };
  };

  try {
    const first = await start();
    const answered = await first.scene.resume(first.yes(first.fresh), nothing());
    say("the new question first: its tool runs once, and the old one doesn't", answered.newRuns === 1 && answered.runs === 0);
    say("then the old call is still open, and marked", first.open().join() === `${first.old.key} (may have run)`);
    say("and a client's yes to it is still refused", (await first.codes(first.yes(first.old), nothing())).includes("not-open"));
    const unknown = await first.scene.resume([], { started: [first.old.key] });
    say("then the app settles it: nothing runs, and the model hears that nothing is known", unknown.runs === 0 && unknown.newRuns === 0 && unknown.modelSaw.includes(RESULT_UNKNOWN) && unknown.closedAs !== "denied");

    const second = await start();
    const settled = await second.scene.resume([], { started: [second.old.key] });
    say("the old call first: neither tool runs", settled.runs === 0 && settled.newRuns === 0);
    say("then the new question is still open", second.open().join() === second.fresh.key);
    const last = await second.scene.resume(second.yes(second.fresh), nothing());
    say("and takes its yes", last.newRuns === 1 && last.runs === 0);

    const both = await start();
    say("both in one step are refused", (await both.codes(both.yes(both.fresh), { started: [both.old.key] })).includes("two-pauses"));
    say("and nothing has changed by that", both.open().length === 2);
  } catch (error) {
    if (!(error instanceof AgInputRefusedError)) throw error;
    problems.push(`after that, a step that should go through was refused: ${error.refused.map(({ code }) => code).join(", ")}`);
  }
  return problems;
}

/**
 * The server stops at another moment: the tool is done and the app's stream has just shown the result, but the turn
 * has not ended. Whether the framework had saved the result by then differs, so the scene has to come from a real stop
 * right after that `tool.done`.
 */
export interface RestartSceneAfterTheResult extends RestartScene {
  /** How often the tool had run, and the text of the result that the stream has shown. */
  before: { runs: number; shown: string };
  /** The person writes on: a new message the way the package's README says, with a run to its end. */
  nextMessage(): Promise<{ runs: number }>;
}

/** The cases in which the app says nothing, or only that it doesn't know. */
const WITHOUT_KNOWLEDGE = RESTART_CASES.filter(({ host }) => Object.keys(host("", "")).join() === "started");

/** Gives what went wrong; each scene is built anew. The call is either still open and marked, or saved with its result. */
export async function problemsAfterTheResult(build: () => Promise<RestartSceneAfterTheResult>): Promise<string[]> {
  const problems: string[] = [];
  const first = await build();
  if (first.before.runs !== 1) return [`the tool had run ${first.before.runs} times before the stop, not once`];

  if (first.open.length === 0) {
    const { runs, modelSaw } = await first.resume([], nothing());
    if (runs !== 0) problems.push(`the call isn't open, and going on ran the tool ${runs} times`);
    if (!modelSaw.includes(first.before.shown)) problems.push("the call isn't open, and the model didn't see the result that was shown");
  } else {
    for (const one of WITHOUT_KNOWLEDGE) problems.push(...(await problemsOf(one, await build())).map((problem) => `${one.title} | ${problem}`));
    // The app has seen the result. A framework that takes none from outside says so, and the app falls back on "not known".
    const scene = await build();
    const word: AgHostWord = { started: [], finished: [{ key: scene.open[0]!.key, outcome: scene.saved as never }] };
    try {
      const { runs, modelSaw } = await scene.resume([], word);
      if (runs !== 0) problems.push(`the app gives the result that was shown | the tool ran ${runs} times`);
      if (!modelSaw.includes(SAVED)) problems.push("the app gives the result that was shown | the model didn't see it");
    } catch (error) {
      if (!(error instanceof AgInputRefusedError)) throw error;
      if (!error.refused.some(({ code }) => code === "not-offered")) problems.push(`the app gives the result that was shown | refused as ${error.refused.map(({ code }) => code).join(", ")}`);
    }
  }

  const { runs } = await (await build()).nextMessage();
  if (runs !== 0) problems.push(`the person writes on | the tool ran ${runs} times`);
  return problems;
}

/** The app knows that the call had not started, and asks the person again with the converter's `askAgain()`. */
export interface RestartSceneAskedAgain extends RestartScene {
  /** What `openAsks()` gives now, after the steps so far. */
  openNow(): readonly AgPendingAsk[];
  /** What the app has saved now, as text. */
  state(): string;
  /** `askAgain()`, saving what it gives, and its `report` through the package's normalizer. Throws what `askAgain()` throws. */
  askAgain(keys: readonly string[]): Promise<{
    /** The questions of the `paused` turn that a client got, and that turn's id. */
    asks: readonly AgPausedAsk[];
    turnId: string;
    /** How often the tool ran, and how often the framework called the model. */
    runs: number;
    modelCalls: number;
  }>;
  /** The app hands this answer over, saves, and starts the run; the server stops while the tool runs. Then all is loaded again. */
  stopsAgainAfter(given: readonly AgGiven[]): Promise<void>;
}

/** ADK's `toolCallId` is the id of its request, which is another one each time; the tool's call stands beside it. */
const callOf = ({ metadata, toolCallId }: AgPausedAsk): unknown => metadata?.["originalFunctionCallId"] ?? toolCallId;

/** Gives what went wrong; each scene is built anew. The scene is the one of {@link RESTART_CASES}: one call that had its yes. */
export async function problemsWhenAskedAgain(build: () => Promise<RestartSceneAskedAgain>): Promise<string[]> {
  const problems: string[] = [];
  const say = (step: string, isRight: boolean): void => void (isRight || problems.push(step));
  const codes = (doing: Promise<unknown>): Promise<string[]> =>
    doing.then(() => ["it went through"], (error: unknown) => {
      if (error instanceof AgInputRefusedError) return error.refused.map(({ code }) => code);
      throw error;
    });
  const answer = ({ askId }: AgPausedAsk, status: string): AgGiven[] => [{ answers: [{ askId, status }] }];
  const start = async () => {
    const scene = await build();
    const [old] = scene.open;
    if (old?.mayHaveRun !== true || scene.open.length !== 1) throw new Error("the scene has to have one call, and it had its yes");
    const before = scene.state();
    const told = await scene.askAgain([old.key]);
    const [now, ...more] = scene.openNow();
    return { scene, old, before, told, now, more };
  };

  try {
    const { scene, old, before, told, now, more } = await start();
    say("asking again runs nothing", told.runs === 0);
    say("asking again doesn't call the model", told.modelCalls === 0);
    if (now === undefined || more.length > 0) return [...problems, `then openAsks() gives ${more.length + (now === undefined ? 0 : 1)} questions, not one`];
    say("the new question isn't marked", now.mayHaveRun === undefined);
    say("the new question has a new askId and a new key", now.ask.askId !== old.ask.askId && now.key !== old.key);
    say("the new question is about the same call", callOf(now.ask) === callOf(old.ask));
    say("the client gets this one question, as it is saved", told.asks.length === 1 && told.asks[0]!.askId === now.ask.askId && told.asks[0]!.message === now.ask.message && told.asks[0]!.reason === now.ask.reason);
    const said = now.ask.message ?? "";
    const why = [ASKED_AGAIN, NOT_RUN].find((words) => said.startsWith(words));
    say("its message begins with why it comes again", why !== undefined);
    const question = withoutNotAllShown(said.slice(why?.length ?? 0));
    const oldWords = withoutNotAllShown(old.ask.message ?? "");
    say("and then asks: what the old message said, or, where it had none, about the call", oldWords === "" ? question.endsWith("?") : question === oldWords);
    say("what the old question said of details that aren't shown, the new one says too", notAllShownOf(old.ask.message ?? "") === "" || notAllShownOf(said) === notAllShownOf(old.ask.message ?? ""));
    say("the old reason, if it had one, is still there and alone", now.ask.reason === old.ask.reason);
    say("what the app saves has changed", scene.state() !== before);
    say("the old yes is refused", (await codes(scene.resume(answer(old.ask, "resolved"), nothing()))).includes("not-open"));
    say("without an answer it is refused", (await codes(scene.resume([], nothing()))).includes("incomplete"));
    say("the old key is gone", (await codes(scene.askAgain([old.key]))).includes("not-open"));
    // The server may have stopped before the client got it.
    const saved = scene.state();
    const shown = await scene.askAgain([now.key]);
    say("nobody has answered: naming it once more shows the same question", shown.asks.length === 1 && shown.asks[0]!.askId === now.ask.askId && shown.runs === 0 && shown.modelCalls === 0);
    // A client that has the first one takes nothing more for a closed turn.
    say("and that comes in a turn of its own", told.turnId !== "" && shown.turnId !== "" && shown.turnId !== told.turnId);
    say("and what the app has saved stays the same", scene.state() === saved && scene.openNow().length === 1);
    // A good answer beside one to a question that nobody asked: all of it goes in, or none.
    const beside = [{ answers: [{ askId: now.ask.askId, status: "resolved" }, { askId: "nobody-asked-this", status: "resolved" }] }];
    say("a yes beside an answer to nothing: the whole input is refused", (await codes(scene.resume(beside, nothing()))).includes("not-open"));
    say("and nothing of it is kept: the question is open as before", scene.state() === saved && scene.openNow().length === 1);
    const ran = await scene.resume(answer(now.ask, "resolved"), nothing());
    say("a yes to the new question runs it once", ran.runs === 1 && ran.closedAs === "ok");
    say("and the model hears of no doubt", !ran.modelSaw.includes(RESULT_UNKNOWN));
    const again = await scene.resume(answer(now.ask, "resolved"), nothing()).catch((error: unknown) => {
      if (error instanceof AgInputRefusedError) return { runs: 0 };
      throw error;
    });
    say("the same yes again runs nothing", again.runs === 0);

    const twice = await start();
    const asked = twice.now!;
    await twice.scene.stopsAgainAfter(answer(asked.ask, "resolved"));
    const [marked, ...others] = twice.scene.openNow();
    say("a second stop after the new yes: the call is open and marked again", others.length === 0 && marked?.mayHaveRun === true);
    for (const [which, ask] of [["first", twice.old.ask], ["second", asked.ask]] as const) {
      say(`after a second stop, the ${which} yes is refused`, (await codes(twice.scene.resume(answer(ask, "resolved"), nothing()))).includes("not-open"));
    }
    if (marked !== undefined) {
      const third = await twice.scene.askAgain([marked.key]);
      say("after a second stop, it can be asked a third time, with another id", third.asks.length === 1 && ![twice.old.ask.askId, asked.ask.askId].includes(third.asks[0]!.askId) && third.runs === 0);
    }

    for (const who of ["the person", "the app"]) {
      const { scene, now } = await start();
      const no = who === "the person" ? await scene.resume(answer(now!.ask, "declined"), nothing()) : await scene.resume([], { started: [], deny: [now!.key] });
      say(`${who} says no to the new question: a plain no`, no.runs === 0 && no.closedAs === "denied" && !no.modelSaw.includes(RESULT_UNKNOWN));
    }
  } catch (error) {
    if (!(error instanceof AgInputRefusedError)) throw error;
    problems.push(`a step that should go through was refused: ${error.refused.map(({ code }) => code).join(", ")}`);
  }
  return problems;
}

/**
 * The person had said no, the app saved that, and the server stopped before the run went on. A no stays a no: the call is
 * no open question any more, and nobody's later yes runs it. Gives what went wrong; each scene is built anew.
 */
export async function problemsAfterANo(build: () => Promise<{ scene: RestartScene; askId: string }>): Promise<string[]> {
  const problems: string[] = [];
  const first = await build();
  if (first.scene.open.length > 0) problems.push(`openAsks() gives ${first.scene.open.length} questions, though the person had said no`);
  const later = await first.scene.resume([{ answers: [{ askId: first.askId, status: "resolved" }] }], nothing()).then(({ runs }) => `it went through, and the tool ran ${runs} times`, (error: unknown) => {
    if (!(error instanceof AgInputRefusedError)) throw error;
    return error.refused.some(({ code }) => code === "not-open") ? undefined : `refused as ${error.refused.map(({ code }) => code).join(", ")}, not as not-open`;
  });
  if (later !== undefined) problems.push(`a later yes | ${later}`);
  try {
    const { runs, modelSaw } = await (await build()).scene.resume([], nothing());
    if (runs !== 0) problems.push(`going on ran the tool ${runs} times`);
    if (modelSaw.includes(RESULT_UNKNOWN)) problems.push("the model heard that nothing is known, though the person had said no");
  } catch (error) {
    if (!(error instanceof AgInputRefusedError)) throw error;
    problems.push(`going on was refused as ${error.refused.map(({ code }) => code).join(", ")}`);
  }
  return problems;
}
