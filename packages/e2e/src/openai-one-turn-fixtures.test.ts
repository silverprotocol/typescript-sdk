/**
 * How a run of the OpenAI Agents SDK ends, and what the package makes of it, on recordings of 52 kinds of run in two versions
 * (fixtures/openai-one-turn, openai-one-turn-fixtures.gen.test.ts). With the
 * app's word on how the run ended, one run is one turn and ends as it did. Without it the package goes by the
 * last reply, and the lists below name every kind in which that is not how the run ended.
 *
 * 0.15.0 is older than the versions that the package supports. Its recordings are here only to show in which kinds
 * the SDK itself has changed: the ends of two of them (structured, with a commentary) differ from 0.25.0.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type JsonValue, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer, OPENAI_HOST_COMPLETE } from "@silverprotocol/openai-agents";

const DIR = join(import.meta.dirname, "..", "fixtures", "openai-one-turn");
type Run = { returned: boolean; finalOutput?: JsonValue; threw?: string; replies: number; waitsFor?: number };
const read = (...path: string[]): unknown => JSON.parse(readFileSync(join(DIR, ...path), "utf8"));
const versions = readdirSync(DIR).filter((name) => /^\d/.test(name));
const runsOf = (version: string): Record<string, Run> => read(version, "runs.sidecar.json") as Record<string, Run>;
const nativesOf = (version: string, name: string): JsonValue[] => read(version, `${name}.native.json`) as JsonValue[];
const count = (natives: JsonValue[], type: string): number => natives.filter((e) => (e as { data?: { event?: { type?: string } } }).data?.event?.type === type).length;

it("two versions have the same kinds of run, each with its recording", () => {
  expect(versions).toHaveLength(2);
  expect(versions).toContain("0.15.0");
  const ends = versions.map((version) => runsOf(version));
  const changed = Object.keys(ends[0]!).filter((name) => ends[0]![name]!.returned !== ends[1]![name]!.returned);
  expect(changed.sort()).toEqual(["structured-answer-then-commentary", "structured-commentary-then-another-reply"]);
  for (const version of versions) {
    const names = Object.keys(runsOf(version)).sort();
    expect(names).toHaveLength(52);
    expect(readdirSync(join(DIR, version)).filter((f) => f.endsWith(".native.json")).map((f) => f.replace(".native.json", "")).sort()).toEqual(names);
  }
});

/** The run goes on, or has a handler's answer after its last reply: that one gets a turn of its own. */
const GUESSED_TOO_EARLY = new Set(["structured-wrong-form-handler"]);
/** The SDK throws after a reply that reads like an answer. */
const THROWS_AFTER_AN_ANSWER = new Set(["output-guardrail", "input-guardrail-late", "structured-wrong-form", "structured-spaces"]);
/** The run returned, and nothing in its stream says so. */
const LOOKS_CUT = new Set([
  ...["tool-ends-the-run", "tool-in-a-list-ends-the-run", "text-beside-a-tool-that-ends-the-run"],
  ...["step-limit-handler", "step-limit-handler-not-in-history", "refused-computer-call-then-step-limit-handler"],
  ...["refusal-handler", "commentary-alone", "empty-alone", "plain-answer-then-commentary", "plain-answer-then-empty", "structured-answer-then-commentary"],
]);

describe.each(versions)("@openai/agents %s", (version) => {
  /** The run folded in one reader. `says`: the app says at the end how it ended; `waits`: the package is told to wait for that. */
  function fold(name: string, { waits, says }: { waits: boolean; says: boolean }) {
    const run = runsOf(version)[name]!;
    const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: waits });
    const reducer = new Reducer();
    const said = !says ? [] : [run.returned ? { type: OPENAI_HOST_COMPLETE, result: run.finalOutput ?? null } : { type: "__host_error__", code: "run_failed", message: "The run failed." }];
    for (const event of [...[...nativesOf(version, name), ...said].flatMap((native) => n.push(native as JsonValue)), ...n.flush()]) reducer.push(event);
    expect(reducer.needsResync).toBe(false);
    return { run, turns: reducer.result().turns.filter((turn) => turn.parentTurnId === undefined) };
  }
  const names = Object.keys(runsOf(version));

  it.each(names)("%s: as many replies as the SDK asked for, and a reader folds them", (name) => {
    const { run } = fold(name, { waits: false, says: false });
    expect(count(nativesOf(version, name), "response.completed")).toBe(run.replies);
  });

  const end = (run: Run) => (run.waitsFor !== undefined ? { type: "paused" } : run.returned ? { type: "success", result: run.finalOutput } : { type: "error", code: "run_failed" });

  it.each(names)("%s: one turn, which ends as the run did, when the app's word is waited for", (name) => {
    const { run, turns } = fold(name, { waits: true, says: true });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.outcome).toMatchObject(end(run));
  });

  it.each(names)("%s: the app's word counts without the option too", (name) => {
    const { run, turns } = fold(name, { waits: false, says: true });
    // The guess was wrong, or right but for what came after it: an error that the SDK threw, or a handler's answer.
    if (GUESSED_TOO_EARLY.has(name) || (!run.returned && THROWS_AFTER_AN_ANSWER.has(name))) expect(turns).toHaveLength(2);
    else expect(turns).toMatchObject([{ outcome: { type: end(run).type } }]);
    if (!run.returned) expect(turns.at(-1)?.outcome).toMatchObject(end(run));
  });

  it.each(names)("%s: without a word, a success only from a reply that looks like the last one", (name) => {
    const { run, turns } = fold(name, { waits: false, says: false });
    if (run.waitsFor !== undefined) return expect(turns).toMatchObject([{ outcome: { type: "paused" } }]);
    if (GUESSED_TOO_EARLY.has(name)) return expect(turns.map((turn) => turn.outcome?.type)).toEqual(["success", "success"]);
    expect(turns).toMatchObject([{ outcome: { type: LOOKS_CUT.has(name) || (!run.returned && !THROWS_AFTER_AN_ANSWER.has(name)) ? "aborted" : "success" } }]);
  });
});
