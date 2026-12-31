/** ADK can go on after an error it reports: a sequence's next agent, a loop's next round, another try. What follows is the next
 *  turn of the invocation, and nothing lands in the turn that has ended. */
import { AgEvent, JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (more: Obj, author = "a"): Obj => ({ invocationId: "i", author, ...more });
const FAILED: Obj = { errorCode: "SAFETY", errorMessage: "The response was blocked.", finishReason: "SAFETY" };
const says = (text: string, author?: string): Obj => ev({ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }, author);

/** What a client has after the run: whether it still follows, how each turn ended, and the texts. */
function run(natives: Obj[], hostCompletion: boolean): { stopped: boolean; ends: string[]; ids: JsonValue[]; texts: string[] } {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion });
  const out = [...natives.flatMap((e) => n.push(e)), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  const r = new Reducer();
  for (const e of out) {
    expect(() => AgEvent.parse(e)).not.toThrow();
    r.push(e);
  }
  const ends = out.filter((e) => /^turn\.(done|error|abort)$/.test(e.type));
  return {
    stopped: r.needsResync,
    ends: ends.map((e) => (e.type === "turn.done" ? String(Reflect.get(Object(e.outcome), "type")) : e.type)),
    ids: ends.map((e) => JsonValue.parse(Reflect.get(e, "turnId"))),
    texts: r.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" && b.text !== "" ? [b.text] : []))),
  };
}

describe.each([true, false])("a run that goes on after an error (hostCompletion: %s)", (host) => {
  it("gives its answer in the next turn", () => {
    expect(run([ev(FAILED), says("Hello.", "b")], host)).toEqual({ stopped: false, ends: ["turn.error", "success"], ids: ["turn_v_i", "turn_v_i_g1"], texts: ["Hello."] });
  });
  it("gives a second error of its own in the next turn", () => {
    expect(run([ev(FAILED), ev(FAILED), says("Hello.")], host)).toMatchObject({ stopped: false, ends: ["turn.error", "turn.error", "success"], texts: ["Hello."] });
  });
  it("asks its question in the next turn", () => {
    const ask = ev({ content: { role: "model", parts: [{ functionCall: { id: "r1", name: "adk_request_input", args: { message: "Which one?" } } }] }, longRunningToolIds: ["r1"] });
    const paused = ev({ actions: { skipSummarization: true } });
    expect(run([ev(FAILED), ask, paused], host)).toMatchObject({ stopped: false, ends: ["turn.error", "paused"] });
  });
  it("keeps the text that came before the error in the turn that failed", () => {
    expect(run([ev({ content: { role: "model", parts: [{ text: "Hel" }] }, partial: true }), ev(FAILED), says("Hello.", "b")], host)).toMatchObject({ stopped: false, ends: ["turn.error", "success"], texts: ["Hel", "Hello."] });
  });
  it("shows an error once that ADK repeats as it closes the streamed call", () => {
    const repeat = ev({ ...FAILED, partial: false });
    expect(run([ev(FAILED), repeat], host).ends).toEqual(["turn.error"]);
    // The next round fails in the same way: that is a failure of its own, with a repeat of its own.
    expect(run([ev(FAILED), repeat, ev(FAILED), repeat], host).ends).toEqual(["turn.error", "turn.error"]);
  });
  it("shows another agent's error, also when it is worded alike", () => {
    expect(run([ev(FAILED), ev({ ...FAILED, partial: false }, "b")], host).ends).toEqual(["turn.error", "turn.error"]);
  });
  it("shows each failure once when agents stream side by side", () => {
    const part = (author: string, text: string, more: Obj): Obj => ({ ...ev({ content: { role: "model", parts: [{ text }] }, ...more }, author), branch: `p.${author}` });
    const fails = (author: string): Obj => ({ ...ev(FAILED, author), branch: `p.${author}` });
    const begun = [part("a", "He", { partial: true }), part("b", "one ", { partial: true }), fails("a")];
    const repeat = part("a", "He", { ...FAILED, partial: false });
    const rest = part("b", "two", { partial: true });
    const end = part("b", "one two", { partial: false, finishReason: "STOP" });
    // The repeat comes before or after the other agent goes on: it never closes that agent's turn.
    expect(run([...begun, repeat, rest, end], host)).toMatchObject({ stopped: false, ends: ["turn.error", "success"] });
    expect(run([...begun, rest, repeat, end], host)).toMatchObject({ stopped: false, ends: ["turn.error", "success"] });
    expect(run([...begun, repeat, fails("b"), part("b", "one ", { ...FAILED, partial: false })], host)).toMatchObject({ stopped: false, ends: ["turn.error", "turn.error"] });
  });
  it("shows an error that so far only a partial event held", () => {
    const partial = (author: string): Obj => ev({ ...FAILED, partial: true }, author);
    const closing = (author: string): Obj => ev({ ...FAILED, partial: false }, author);
    expect(run([partial("a"), partial("b"), closing("a"), closing("b")], host).ends).toEqual(["turn.error", "turn.error"]);
    // A loop whose rounds fail alike, each first in a partial event: one error for each round.
    expect(run([partial("a"), closing("a"), partial("a"), closing("a"), partial("a"), closing("a")], host).ends).toEqual(["turn.error", "turn.error", "turn.error"]);
  });
  it("shows a remote agent's failure once that its closing event reports again", () => {
    const failed = (more: Obj, task = "t1"): Obj => ev({ errorCode: "TASK_FAILED", errorMessage: "It failed.", customMetadata: { "a2a:task_id": task, ...more } });
    const closing = (task?: string): Obj => ({ ...failed({ "a2a:request": {} }, task), turnComplete: true });
    expect(run([failed({}), closing()], host).ends).toEqual(["turn.error"]);
    expect(run([failed({}), closing("t2")], host).ends).toEqual(["turn.error", "turn.error"]);
    // The same task fails again later, in the same words: a failure of its own.
    expect(run([closing(), says("Hello.", "b"), closing()], host)).toMatchObject({ stopped: false, texts: ["Hello."] });
    expect(run([closing(), says("Hello.", "b"), closing()], host).ends.filter((end) => end === "turn.error")).toHaveLength(2);
  });
  it("opens no turn for what brings nothing to show", () => {
    expect(run([ev(FAILED), ev({ actions: { stateDelta: { a: 1 } } }), ev({ usageMetadata: { promptTokenCount: 1, totalTokenCount: 1 } })], host)).toMatchObject({ stopped: false, ends: ["turn.error"] });
  });
});
