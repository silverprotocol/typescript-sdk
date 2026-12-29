/** "Once" and "always" on ADK's own approvals: the modes on the question, and the chosen one on its way back. */
import { type AgEvent, type AgPausedAsk, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const MODES = [{ id: "once", label: "This time" }, { id: "always", label: "Always" }];
const event = (id: string, part: Obj, more: Obj = {}): Obj => ({ invocationId: "i", id, author: "a", content: { role: "model", parts: [part] }, ...more });
const call = { id: "c1", name: "pay", args: { amount: 1 } };
const called = event("e1", { functionCall: call });
const question = (id: string, original: Obj = call): Obj => event(id, { functionCall: { id, name: "adk_request_confirmation", args: { originalFunctionCall: original, toolConfirmation: { hint: "Pay?", confirmed: false } } } }, { longRunningToolIds: [id] });

function run(natives: Obj[], options: object = {}): { asked: unknown[][]; live: AgPausedAsk[]; stored: AgPausedAsk[] } {
  const asked: unknown[][] = [];
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true, grantModes: (...args) => (asked.push(args), MODES), ...options });
  const events: AgEvent[] = [...natives, { type: "__host_complete__" }].flatMap((e) => n.push(structuredClone(e)));
  events.push(...n.flush());
  const asks = (from: AgEvent[]): AgPausedAsk[] => from.flatMap((e) => (e.type === "turn.done" ? ((e as { outcome?: { asks?: AgPausedAsk[] } }).outcome?.asks ?? []) : []));
  return { asked, live: events.flatMap((e) => (e.type === "hitl.ask" ? [e as unknown as AgPausedAsk] : [])), stored: asks(events) };
}
const pause = (natives: Obj[]) => ({ id: "s", events: structuredClone(natives) });
const input = createAdkInput({ grantModes: true });

describe("the modes on the question", () => {
  it("stand on the question and in the paused turn, and the app is asked with the name of the tool alone", () => {
    const { asked, live, stored } = run([called, question("k1")]);
    expect(asked).toEqual([["pay", undefined]]);
    expect(live.map((ask) => ask.grantModes)).toEqual([MODES]);
    expect(stored.map((ask) => ask.grantModes)).toEqual([MODES]);
  });
  it("are there too when the call stands in an earlier run, with and without `toolView`", () => {
    for (const options of [{}, { toolView: () => undefined }]) {
      const { asked, stored } = run([question("k1")], options);
      expect(asked).toEqual([["pay", undefined]]);
      expect(stored[0]?.grantModes).toEqual(MODES);
    }
  });
  it("a sign-in and a question for a text get none, and nobody is asked", () => {
    const signIn = event("k", { functionCall: { id: "k", name: "adk_request_credential", args: { functionCallId: "c1", authConfig: { authScheme: { type: "oauth2", flows: {} }, credentialKey: "k" } } } }, { longRunningToolIds: ["k"] });
    const text = event("t", { functionCall: { id: "t", name: "adk_request_input", args: { message: "?" } } }, { longRunningToolIds: ["t"] });
    for (const native of [signIn, text]) {
      const { asked, live } = run([called, native]);
      expect(live).toHaveLength(1);
      expect(live[0]).not.toHaveProperty("grantModes");
      expect(asked).toEqual([]);
    }
  });
});

describe("the mode that a person chose", () => {
  const answer = (askId: string, more: object) => ({ askId, ...more }) as never;
  const yes = (askId: string, grantModeId?: string) => answer(askId, { status: "resolved", ...(grantModeId !== undefined ? { grantModeId } : {}) });

  it("comes back in `granted` with its call, and the call runs", () => {
    const natives = [called, question("k1")];
    const { stored } = run(natives);
    const out = input.answers(pause(natives), [{ answers: [yes("approval_k1", "always")] }], { started: [], asks: stored });
    expect(out.granted).toEqual([{ key: expect.any(String), askId: "approval_k1", toolName: "pay", toolCallId: "c1", mode: MODES[1] }]);
    expect(out.notApplied).toEqual([]);
    expect(JSON.stringify(out.native)).toContain('"confirmed":true');
  });
  it("counts too when ADK asked twice about one call, each question with its own", () => {
    const natives = [called, question("k1"), question("k2")];
    const { stored } = run(natives);
    expect(stored).toHaveLength(2);
    const out = input.answers(pause(natives), [{ answers: [yes("approval_k1", "always"), yes("approval_k2", "once")] }], { started: [], asks: stored });
    expect(out.granted?.map(({ askId, toolCallId, mode }) => [askId, toolCallId, mode.id])).toEqual([["approval_k1", "c1", "always"], ["approval_k2", "c1", "once"]]);
    // A stored question of another call lends its modes to none.
    const other = stored.map((ask) => ({ ...ask, toolCallId: "c9" }));
    expect(input.check(pause(natives), [{ answers: [yes("approval_k1", "always"), yes("approval_k2", "once")] }], { started: [], asks: other }).refused).toHaveLength(2);
  });
  it("counts for nothing when the other question about the call gets a no", () => {
    const natives = [called, question("k1"), question("k2")];
    const out = input.answers(pause(natives), [{ answers: [yes("approval_k1", "always"), answer("approval_k2", { status: "declined" })] }], { started: [], asks: run(natives).stored });
    expect(out.granted).toEqual([]);
    expect(JSON.stringify(out.native)).not.toContain('"confirmed":true');
  });
  it("a set that is refused grants nothing, and without the switch there is no `granted`", () => {
    const natives = [called, question("k1")];
    const { stored } = run(natives);
    expect(() => input.answers(pause(natives), [{ answers: [yes("approval_k1")] }], { started: [], asks: stored })).toThrow();
    expect(createAdkInput().answers(pause(natives), [{ answers: [yes("approval_k1")] }], { started: [] })).not.toHaveProperty("granted");
  });
  it("changed arguments keep the mode: the plugin makes the call a yes", () => {
    const natives = [called, question("k1")];
    const edits = createAdkInput({ grantModes: true, plugin: { seal: (text: string) => `s:${text}` }, editFits: () => true });
    const out = edits.answers(pause(natives), [{ answers: [answer("approval_k1", { status: "resolved", grantModeId: "always", reply: { amount: 2 } })] }], { started: [], asks: run(natives).stored });
    expect(out.granted?.map(({ mode }) => mode.id)).toEqual(["always"]);
  });
});
