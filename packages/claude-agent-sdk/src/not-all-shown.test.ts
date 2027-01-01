// A question of a paused call says when its card is not all that the tool gets, or when nothing can be compared.
import { type AgEvent, AgEvent as Event, AgInputRefusedError, HOST_ASK, type JsonValue, NOT_ALL_SHOWN, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type ClaudePause, createClaudeInput, createClaudeNormalizer } from "./index.js";
import { withNotAllShown, withoutNotAllShown } from "./not-all-shown.js";

type Json = { [k: string]: JsonValue };
const usage = { input_tokens: 1, output_tokens: 1 };
const INPUTS: Json[] = [{}, { amount: 5 }, { to: { b: 1, a: [1, null, "x"] }, note: "[MaxDepth]" }, { text: "Not all details of this call can be shown." }, { list: [], deep: { deeper: { deepest: [{ n: -1.5 }] } } }];
const says = (input: Json, id = "t1"): Json => ({ type: "assistant", uuid: "u0", session_id: "s1", parent_tool_use_id: null, message: { id: "m1", type: "message", role: "assistant", model: "m", content: [{ type: "tool_use", id, name: "mcp__app__pay", input }], stop_reason: null, usage } });
const pauses = (input: Json, uuid = "u1", id = "t1"): Json => ({ type: "result", uuid, session_id: "s1", subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "tool_deferred", terminal_reason: "tool_deferred", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [], deferred_tool_use: { id, name: "mcp__app__pay", input } });
const backwards = (input: Json): Json => Object.fromEntries(Object.entries(input).reverse());

/** The words of each waiting question, which have to be the same where it is asked and where its turn waits. */
function words(events: readonly AgEvent[]): (string | undefined)[] {
  for (const e of events) expect(Event.safeParse(e).success).toBe(true);
  const fold = new Reducer();
  for (const e of events) fold.push(e);
  expect(fold.needsResync).toBe(false);
  const waiting = fold.result().turns.flatMap((turn) => turn.asks ?? []);
  for (const e of events) if (e.type === "hitl.ask") expect(waiting.filter((ask) => ask.askId === e.askId).map((ask) => ask.message)).toContain(e.message);
  return waiting.map((ask) => ask.message);
}
const run = (...frames: Json[]): AgEvent[] => {
  const n = createClaudeNormalizer({ invokeId: "i" });
  return [...frames.flatMap((f) => n.push(f)), ...n.flush()];
};
const parked = (input: Json): Extract<ClaudePause, { type: "parked" }> => ({ type: "parked", sessionId: "s1", call: { id: "t1", name: "mcp__app__pay", input }, inputIds: ["in1"] });

describe("the question of a paused call", () => {
  it.each(INPUTS)("says nothing where the card is what the tool gets: %j", (input) => {
    expect(words(run(says(input), pauses(input)))).toEqual([undefined]);
    expect(words(run(says(input), pauses(backwards(input))))).toEqual([undefined]);
  });
  it("says it where this run has no card to compare with", () => {
    expect(words(run(pauses({ amount: 5 })))).toEqual([NOT_ALL_SHOWN]);
    expect(words(run(says({ amount: 5 }, "t2"), pauses({ amount: 5 })))).toEqual([NOT_ALL_SHOWN]);
  });
  it("keeps what an earlier comparison gave, if one normalizer reads both runs", () => {
    expect(words(run(says({ amount: 5 }), pauses({ amount: 5 }), pauses({ amount: 5 }, "u2")))).toEqual([undefined, undefined]);
  });
  it("says it where the app reports the saved pause to a normalizer that saw no card", () => {
    const [open] = createClaudeInput().openAsks(parked({ amount: 5 }));
    const report: JsonValue = JSON.parse(JSON.stringify({ type: HOST_ASK, ask: open?.ask }));
    const n = createClaudeNormalizer();
    expect(words([...n.push(report), ...n.flush()])).toEqual([NOT_ALL_SHOWN]);
  });
  it("leaves the app's own questions as they are", () => {
    const n = createClaudeNormalizer();
    expect(words([...n.push({ type: HOST_ASK, ask: { askId: "a1", kind: "approval", toolCallId: "t1", message: "Pay?" } }), ...n.flush()])).toEqual(["Pay?"]);
  });
  describe("that the app reports, with what the tool gets", () => {
    const asks = (input: JsonValue | undefined, more: Json = {}): Json => ({ type: HOST_ASK, ask: { askId: "a1", kind: "approval", toolCallId: "t1", message: "Pay?", ...more }, ...(input !== undefined ? { input } : {}) });
    const ends: Json = { type: "result", uuid: "u9", session_id: "s1", subtype: "success", is_error: false, num_turns: 1, result: "", stop_reason: "end_turn", usage, modelUsage: {}, total_cost_usd: 0, permission_denials: [] };
    const SAYS = `Pay?\n${NOT_ALL_SHOWN}`;
    it.each(INPUTS)("stays as it is where the card shows the same: %j", (input) => {
      expect(words(run(says(input), asks(input), ends))).toEqual(["Pay?"]);
      expect(words(run(says(input), asks(backwards(input)), ends))).toEqual(["Pay?"]);
    });
    it.each<[string, JsonValue]>([["another value", { amount: 100 }], ["a text for a number", { amount: "5" }], ["one more member", { amount: 5, to: "x" }], ["one less", {}], ["no object", null]])("says it with %s", (_, input) => {
      const events = run(says({ amount: 5 }), asks(input), ends);
      expect(words(events)).toEqual([SAYS]);
      expect(events.some((e) => Object.hasOwn(e, "input") && e.type !== "tool.args.assembled")).toBe(false);
    });
    it("says it where the call was not read yet, or is not named", () => {
      expect(words(run(asks({ amount: 5 }), says({ amount: 5 }), ends))).toEqual([SAYS]);
      const noCall = { type: HOST_ASK, ask: { askId: "a1", kind: "approval", message: "Pay?" }, input: { amount: 5 } };
      expect(words(run(says({ amount: 5 }), noCall, ends))).toEqual([SAYS]);
    });
    it("compares each question for itself, and a form never has it", () => {
      expect(words(run(says({ amount: 5 }), asks({ amount: 6 }), asks({ amount: 5 }, { askId: "a2" }), asks(undefined, { askId: "a3" }), ends))).toEqual([SAYS, "Pay?", "Pay?"]);
      expect(words(run(says({ amount: 5 }), asks({ amount: 6 }, { kind: "form", schema: { type: "object", properties: {} } }), ends))).toEqual(["Pay?"]);
    });
  });
  it("a filled-in form has no such words: it shows the saved call's own questions", () => {
    const input = { questions: [{ question: "Which size?", header: "Size", options: [], multiSelect: false }] };
    const ends: Json = { ...pauses(input), deferred_tool_use: { id: "t1", name: "AskUserQuestion", input } };
    expect(words(run(ends))).toEqual([undefined]);
  });
});

describe("the converter's question", () => {
  const converter = createClaudeInput();
  const question = (...frames: Json[]): AgEvent | undefined => run(...frames).find((e) => e.type === "hitl.ask");
  const saidOf = (pause: ClaudePause): string | undefined => converter.openAsks(pause)[0]?.ask.message;

  it.each(INPUTS)("says what the saved question says: %j", (input) => {
    const whole = { ...parked(input), question: question(says(input), pauses(input)) };
    expect(saidOf(whole)).toBeUndefined();
    expect(saidOf(JSON.parse(JSON.stringify(whole)))).toBeUndefined();
    expect(saidOf({ ...parked(input), question: question(pauses(input)) })).toBe(NOT_ALL_SHOWN);
  });
  it("says it without a saved question, or with one that is not for this very call", () => {
    const input = { amount: 5 };
    const other = question(says({ amount: 6 }), pauses({ amount: 6 }));
    expect(other).toBeDefined();
    for (const one of [undefined, other]) expect(saidOf({ ...parked(input), question: one })).toBe(NOT_ALL_SHOWN);
    for (const one of ["x", 7, null, [], {}, { askId: 1 }]) expect(saidOf(JSON.parse(JSON.stringify({ ...parked(input), question: one })))).toBe(NOT_ALL_SHOWN);
  });
  it.each([true, false])("asks again with the same words, and a second time too (saved question: %s)", (isSaved) => {
    const input = { amount: 5 };
    const first: Extract<ClaudePause, { type: "parked" }> = { ...parked(input), ...(isSaved ? { question: question(says(input), pauses(input)) } : {}) };
    const afterYes = (pause: Extract<ClaudePause, { type: "parked" }>): Extract<ClaudePause, { type: "parked" }> => {
      const askId = converter.openAsks(pause)[0]?.ask.askId ?? "";
      const resumedWith = converter.answers(pause, [{ forInputId: "in1", answers: [{ askId, status: "resolved" }] }], { started: [] }).native;
      const stopped = { ...pause, resumedWith };
      const again = converter.askAgain(stopped, [converter.openAsks(stopped)[0]?.key ?? ""]).native;
      if (again.type !== "parked") throw new Error("not parked");
      return again;
    };
    const second = afterYes(first);
    for (const pause of [second, afterYes(second)]) {
      const said = saidOf(pause) ?? "";
      expect(said).toContain("Do you want mcp__app__pay to run now?");
      expect(said.split(NOT_ALL_SHOWN)).toHaveLength(isSaved ? 1 : 2);
    }
  });
  it("a question that an older version asked again gets it, under its id, and it is saved so when it is shown once more", () => {
    const asked = { askId: `again-${"0".repeat(32)}`, kind: "approval" as const, toolCallId: "t1", message: "Do you want it to run now?" };
    const old = { ...parked({ amount: 5 }), asked };
    const now = { ...asked, message: `${asked.message}\n${NOT_ALL_SHOWN}` };
    const [open] = converter.openAsks(old);
    expect(open?.ask).toEqual(now);
    const again = converter.askAgain(old, [open?.key ?? ""]);
    expect(again.native).toMatchObject({ asked: now });
    expect(converter.answers(old, [{ forInputId: "in1", answers: [{ askId: asked.askId, status: "resolved" }] }], { started: [] }).native).toMatchObject({ was: "yes" });
    expect(saidOf({ ...old, question: question(says({ amount: 5 }), pauses({ amount: 5 })) })).toBe(asked.message);
  });
  it("takes a known key and a login out of the words of a saved question, wherever they go, and leaves the record as it is", () => {
    const [key, word] = [`sk-proj-${"MADEUP00".repeat(4)}`, ["Mango", "7x2"].join("")];
    const askId = `again-${"0".repeat(32)}`;
    const stored = { ...parked({ amount: 5 }), question: question(says({ amount: 5 }), pauses({ amount: 5 })) };
    const pause = { ...stored, asked: { askId, kind: "approval" as const, toolCallId: "t1", message: `Use ${key} at https://me:${word}@a.example/x now?` } };
    const before = JSON.stringify(pause);
    const resumedWith = converter.answers(pause, [{ forInputId: "in1", answers: [{ askId, status: "resolved" }] }], { started: [] }).native;
    expect(resumedWith).toMatchObject({ was: "yes" });
    let missing: unknown;
    try {
      converter.answers(pause, [], { started: [] });
    } catch (error) {
      missing = error instanceof AgInputRefusedError ? error.missing : undefined;
    }
    const keyOf = (one: ClaudePause): string => converter.openAsks(one)[0]?.key ?? "";
    const once = converter.askAgain(pause, [keyOf(pause)]);
    const stopped: ClaudePause = { ...pause, resumedWith };
    const again = converter.askAgain(stopped, [keyOf(stopped)]);
    const shown = { ask: { askId, message: expect.stringMatching(/^Use \[removed\] at .*\[removed\].*/) } };
    expect(converter.openAsks(pause)).toMatchObject([shown]);
    expect(missing).toMatchObject([shown]);
    expect(once).toMatchObject({ native: { asked: shown.ask }, report: [shown] });
    const normalized = [once, again].flatMap(({ report }) => report.flatMap((one) => createClaudeNormalizer().push(one)));
    const out = JSON.stringify([converter.openAsks(pause), missing, once.native, once.report, again.native, again.report, normalized]);
    expect(out).toContain("[removed]");
    expect([out.includes(key), out.includes(word)]).toEqual([false, false]);
    expect(JSON.stringify(pause)).toBe(before);
  });
  it("says nothing for a call that waits in the process, where a card can show its arguments", () => {
    for (const input of INPUTS) expect(converter.openAsks({ type: "waiting", calls: [{ toolUseID: "t1", toolName: "mcp__app__pay", input, askId: "a1", waitsFor: "permission" }] })[0]?.ask).not.toHaveProperty("message");
  });
});

describe("the sentence", () => {
  const ask = { askId: "a", kind: "approval" as const };
  it("stands at the end of a question's own words, and once", () => {
    const one = withNotAllShown({ ...ask, message: "Pay? " }, true);
    expect(one.message).toBe(`Pay?\n${NOT_ALL_SHOWN}`);
    expect(withNotAllShown(one, true)).toBe(one);
    expect(withoutNotAllShown(one)).toEqual({ ...ask, message: "Pay?" });
    expect(withoutNotAllShown(withNotAllShown(ask, true))).toEqual(ask);
  });
  it("stands only on a request for approval", () => {
    const form = { askId: "a", kind: "form" as const };
    expect(withNotAllShown(form, true)).toBe(form);
  });
});
