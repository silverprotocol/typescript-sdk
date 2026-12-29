/** A question that ADK's stream does not carry, and that the host reports: HOST_ASK, and HOST_ASK_END when it is over. */
import { type AgEvent, HOST_ASK_END, HOST_ASK, HOST_CANCELLED, HOST_COMPLETE, type JsonValue, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (parts: Obj[], extra: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...extra });
const call = ev([{ functionCall: { id: "c1", name: "pay", args: {} } }]);
const result: Obj = { ...ev([]), content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "pay", response: { ok: true } } }] } };
const final = ev([{ text: "Done." }], { finishReason: "STOP", turnComplete: true });
const ask = (askId = "q1", more: Obj = {}): Obj => ({ type: HOST_ASK, ask: { askId, kind: "approval", toolCallId: "c1", message: "Pay?", ...more } });
const answered = (askId = "q1"): Obj => ({ type: HOST_ASK_END, askId });
const done: Obj = { type: HOST_COMPLETE };

function drive(natives: Obj[]): { asked: string[]; closes: string[]; turns: number; signs?: string[] } {
  const n = createAdkNormalizer({ hostCompletion: natives.includes(done) });
  const out: AgEvent[] = [...natives.flatMap((e) => n.push(structuredClone(e))), ...n.flush()];
  const reader = new Reducer();
  for (const e of out) reader.push(e);
  expect(reader.needsResync).toBe(false);
  const closes = reader.result().turns.map(({ outcome }) => (outcome === undefined || outcome === null || typeof outcome !== "object" ? "open" : outcome.type === "paused" ? `paused: ${outcome.asks.map(({ askId }) => askId).join()}` : outcome.type));
  const signs = out.flatMap((e) => (e.type === "ext.google.unparsed" ? [`${String(e["reason"])} ${String(e["name"])}`] : []));
  return { ...(signs.length > 0 ? { signs } : {}), asked: out.flatMap((e) => (e.type === "hitl.ask" ? [String(e.askId)] : [])), closes, turns: out.filter((e) => e.type === "turn.start").length };
}

describe("a question that the host reports", () => {
  it("nobody has answered it by the run's end: the close names it, with and without the host's completion", () => {
    expect(drive([call, ask(), done])).toEqual({ asked: ["q1"], closes: ["paused: q1"], turns: 1 });
    expect(drive([call, ask(), final, done])).toEqual({ asked: ["q1"], closes: ["paused: q1"], turns: 1 });
    expect(drive([call, ask(), final])).toEqual({ asked: ["q1"], closes: ["paused: q1"], turns: 1 });
  });

  it("it is answered while the run waits, by the host's word or by the call's result: the run ends well", () => {
    expect(drive([call, ask(), answered(), result, final, done])).toEqual({ asked: ["q1"], closes: ["success"], turns: 1 });
    expect(drive([call, ask(), result, final, done])).toEqual({ asked: ["q1"], closes: ["success"], turns: 1 });
    expect(drive([call, ask("q1"), ask("q2", { toolCallId: "c2" }), answered("q1"), done])).toEqual({ asked: ["q1", "q2"], closes: ["paused: q2"], turns: 1 });
  });

  it("it is answered after the run's final answer: the turn ends well, also without the host's completion", () => {
    expect(drive([call, result, ask("q1", { toolCallId: "c9" }), final, answered()])).toEqual({ asked: ["q1"], closes: ["success"], turns: 1 });
    expect(drive([call, result, ask("q1", { toolCallId: "c9" }), final, answered(), done])).toEqual({ asked: ["q1"], closes: ["success"], turns: 1 });
    expect(drive([call, result, ask("q1", { toolCallId: "c9" }), ask("q2", { toolCallId: "c8" }), final, answered()])).toEqual({ asked: ["q1", "q2"], closes: ["paused: q2"], turns: 1 });
  });

  it("a result that the converter reports waits for the run's first event, whatever the app reports in between", () => {
    const reported: Obj = { author: "a", content: { role: "user", parts: [{ functionResponse: { id: "c0", name: "pay", response: { ok: true } } }] } };
    for (const between of [[], [ask()], [{ foo: 1 }], [answered()]] as Obj[][]) {
      const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
      const out = [reported, ...between, final, done].flatMap((e) => n.push(structuredClone(e)));
      expect(out.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "c0", turnId: "turn_v_i" }]);
      expect(out.filter((e) => e.type === "turn.done").at(-1)).toMatchObject({ outcome: { type: "success" } });
      expect(n.flush()).toEqual([]);
    }
  });

  it("one that is open already, or about a call that has its result, is not asked, and a notice says that it came", () => {
    expect(drive([call, ask(), ask(), done])).toEqual({ signs: [`unplaced ${HOST_ASK}`], asked: ["q1"], closes: ["paused: q1"], turns: 1 });
    expect(drive([call, result, ask(), final, done])).toEqual({ signs: [`unplaced ${HOST_ASK}`], asked: [], closes: ["success"], turns: 1 });
  });

  it("an id that had a question never gets a second one: after its answer, with no turn open, and after a run", () => {
    const signs = [`unplaced ${HOST_ASK}`];
    const other = ask("q1", { toolCallId: "c2", message: "Another?" });
    expect(drive([call, ask(), answered(), other, result, final, done])).toEqual({ signs, asked: ["q1"], closes: ["success"], turns: 1 });
    expect(drive([ask(), other])).toEqual({ signs, asked: ["q1"], closes: ["paused: q1"], turns: 1 });
    expect(drive([call, ask(), result, final, done, other])).toEqual({ signs, asked: ["q1"], closes: ["success"], turns: 1 });
    expect(drive([ask(), call, other, result, final, done])).toEqual({ signs, asked: ["q1"], closes: ["paused: q1", "success"], turns: 2 });
  });

  it("after a run that failed, was stopped or was cut off nobody is asked; in the next run, and after an interruption, somebody is", () => {
    const signs = [`unplaced ${HOST_ASK}`];
    const later = ask("q1", { toolCallId: "c9" });
    const failed: Obj = { type: "__host_error__", code: "E", message: "m" };
    const next: Obj = { ...final, invocationId: "j" };
    expect(drive([call, failed, later])).toEqual({ signs, asked: [], closes: ["error"], turns: 1 });
    expect(drive([failed, later])).toMatchObject({ signs, asked: [] });
    expect(drive([call, { type: HOST_CANCELLED }, later])).toMatchObject({ signs, asked: [], turns: 1 });
    expect(drive([{ type: HOST_CANCELLED }, later])).toEqual({ signs, asked: [], closes: [], turns: 0 });
    // The run that failed used no id: the same question can come again.
    expect(drive([call, failed, later, next, later])).toMatchObject({ signs, asked: ["q1"], closes: ["error", "success", "paused: q1"] });
    expect(drive([ev([{ text: "Hel" }], { partial: true }), ev([], { interrupted: true }), ev([], { turnComplete: true }), later])).toMatchObject({ asked: ["q1"], turns: 2 });
    const n = createAdkNormalizer();
    const cut = [...n.push(call), ...n.flush(), ...n.push(later), ...n.flush()];
    expect(cut.filter((e) => e.type === "hitl.ask" || e.type === "ext.google.unparsed").map((e) => e.type)).toEqual(["ext.google.unparsed"]);
  });

  it("with no turn open they get a turn, and a run that follows has its own", () => {
    expect(drive([ask("q1"), ask("q2")])).toEqual({ asked: ["q1", "q2"], closes: ["paused: q1,q2"], turns: 1 });
    expect(drive([ask(), call, result, final, done])).toEqual({ asked: ["q1"], closes: ["paused: q1", "success"], turns: 2 });
    expect(drive([call, result, final, done, ask("q1", { toolCallId: "c9" })])).toEqual({ asked: ["q1"], closes: ["success", "paused: q1"], turns: 2 });
  });

  it("the app stops the run: the turn is cancelled, and an answer to nothing changes nothing", () => {
    expect(drive([call, ask(), { type: HOST_CANCELLED }])).toMatchObject({ asked: ["q1"], turns: 1 });
    expect(drive([call, answered("other"), result, final, done])).toEqual({ asked: [], closes: ["success"], turns: 1 });
  });
});

describe("the turn of a question that comes with no turn open", () => {
  const during = (askId = "q1", more: Obj = {}): Obj => ask(askId, { toolCallId: "c9", duringRun: true, ...more });
  const plain = (askId = "q1"): Obj => ask(askId, { toolCallId: "c8" });
  const counted = { ...final, usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } } as Obj;
  const next: Obj = { ...counted, invocationId: "j" };
  const failed: Obj = { type: "__host_error__", code: "E", message: "m" };
  /** Each turn: how it ended, by whom it asks, what it cost, and the questions that were put in it. */
  const turnsOf = (natives: Obj[], hostCompletion = natives.includes(done)): string[] => {
    const n = createAdkNormalizer({ invokeId: "v", hostCompletion });
    const out: AgEvent[] = [...natives.flatMap((e) => n.push(structuredClone(e))), ...n.flush()];
    const reader = new Reducer();
    for (const e of out) reader.push(e);
    expect(reader.needsResync).toBe(false);
    return out.flatMap((e): string[] => {
      if (e.type !== "turn.start") return [];
      const own = out.filter((one) => one.turnId === e.turnId);
      const ends = own.filter((one) => ["turn.done", "turn.error", "turn.abort"].includes(one.type));
      expect(ends).toHaveLength(1);
      const [end] = ends as unknown as Obj[];
      const outcome = end?.["outcome"] as { type: string; asks?: { askId: string }[] } | undefined;
      const usage = end?.["usage"] as { outputTokens?: number } | undefined;
      const inIt = own.flatMap((one) => (one.type === "hitl.ask" ? [String(one.askId)] : []));
      return [`${outcome?.type ?? String(end?.["type"])}${outcome?.asks !== undefined ? ` ${outcome.asks.map(({ askId }) => askId).join()}` : ""}, ${String(end?.["finishReason"])}, ${usage === undefined ? "no usage" : "usage"}, asked: ${inIt.join()}`];
    });
  };

  it("the run waits in it: the turn is the run's, whichever of the two comes first", () => {
    const answers = [answered(), counted, done];
    expect(turnsOf([during(), call, result, ...answers])).toEqual(["success, stop, usage, asked: q1"]);
    expect(turnsOf([during(), call, result, ...answers])).toEqual(turnsOf([call, during(), result, ...answers]));
    // Nobody has answered it: no success.
    for (const end of [[], [done]]) {
      expect(turnsOf([during(), counted, ...end])).toEqual(["paused q1, paused, usage, asked: q1"]);
      expect(turnsOf([during(), call, result, counted, ...end])).toEqual(turnsOf([call, during(), result, counted, ...end]));
      expect(turnsOf([during(), counted, ...end], true)).toEqual(turnsOf([counted, during(), ...end], true));
    }
  });
  it("the run waits in it and gives nothing: it closes paused at the end, and once it is over, as a stream that was cut off", () => {
    expect(turnsOf([during()])).toEqual(["paused q1, paused, no usage, asked: q1"]);
    expect(turnsOf([during(), answered()])).toEqual(["turn.abort, undefined, no usage, asked: q1"]);
    expect(turnsOf([during(), answered(), done])).toEqual(["success, unknown, no usage, asked: q1"]);
  });
  it("the run waits in it and fails: one turn, with the error", () => {
    expect(turnsOf([during(), failed])).toEqual(["turn.error, undefined, no usage, asked: q1"]);
    expect(turnsOf([during(), ev([], { errorCode: "E", errorMessage: "m" }), done])).toEqual(["turn.error, undefined, no usage, asked: q1"]);
    const stated = ev([], { errorCode: "E", errorMessage: "m" });
    for (const asked of [[during(), call], [call, during()], [call, plain()]])
      for (const end of [[failed], [final, failed], [stated, final], [stated, final, done], [final, stated, failed]]) {
        const [turn, ...others] = turnsOf([...asked, ...end]);
        expect(turn).toMatch(/^turn\.error, undefined, .*asked: q1$/);
        expect(others).toEqual([]);
      }
    // A question that no run waits in, and no event of a run after it: its turn closes as it would, and the error has its own.
    expect(turnsOf([plain(), failed])).toEqual(["paused q1, paused, no usage, asked: q1", "turn.error, undefined, no usage, asked: "]);
    expect(turnsOf([counted, done, during(), failed])).toEqual(["success, stop, usage, asked: ", "paused q1, paused, no usage, asked: q1", "turn.error, undefined, no usage, asked: "]);
    expect(turnsOf([plain(), answered(), failed])).toEqual(["success, unknown, no usage, asked: q1", "turn.error, undefined, no usage, asked: "]);
  });
  it("no run waits in it: it closes at the run's first event, and the run is as without it", () => {
    expect(turnsOf([plain(), counted, done])).toEqual(["paused q1, paused, no usage, asked: q1", "success, stop, usage, asked: "]);
    expect(turnsOf([plain(), answered(), counted, done])).toEqual(["success, unknown, no usage, asked: q1", "success, stop, usage, asked: "]);
    const wire = (natives: Obj[]): unknown[] => {
      const n = createAdkNormalizer({ invokeId: "v", hostCompletion: true });
      return natives.flatMap((e) => n.push(structuredClone(e))).filter((e) => e.turnId === "turn_v_i").map(({ seq: _, ...e }) => e);
    };
    expect(wire([plain(), call, result, counted, done])).toEqual(wire([call, result, counted, done]));
  });
  it("first one that no run waits in, then the run's: two turns, the second is the run's", () => {
    expect(turnsOf([plain("q1"), during("q2"), answered("q2"), counted, done])).toEqual(["paused q1, paused, no usage, asked: q1", "success, stop, usage, asked: q2"]);
  });
  it("after a run that ended well it has a turn of its own, whatever it says, and the next run keeps its close", () => {
    expect(turnsOf([counted, done, during(), next, done])).toEqual(["success, stop, usage, asked: ", "paused q1, paused, no usage, asked: q1", "success, stop, usage, asked: "]);
  });
  it("one that comes after the end closes at once, so that no turn stays open", () => {
    const n = createAdkNormalizer({ hostCompletion: true });
    const out = [...[counted, done].flatMap((e) => n.push(structuredClone(e))), ...n.flush(), ...n.push(plain())];
    expect(out.filter((e) => e.type === "turn.done")).toMatchObject([{ outcome: { type: "success" } }, { outcome: { type: "paused", asks: [{ askId: "q1" }] } }]);
  });
  it("one that is no question gives one notice, which holds nothing of it", () => {
    for (const carry of [{}, { carryOriginal: true }]) {
      const n = createAdkNormalizer({ ...carry } as object);
      const out = n.push({ type: HOST_ASK, ask: { askId: "q1", kind: "PLANTED", message: "PLANTED" } });
      expect(out).toMatchObject([{ type: "ext.google.unparsed", unit: "event", reason: "malformed", name: HOST_ASK }]);
      expect(JSON.stringify(out)).not.toContain("PLANTED");
    }
  });
  it("an end that names no question by its form gives one notice, and the question stays open", () => {
    const wrong: Obj[] = [{ type: HOST_ASK_END }, { type: HOST_ASK_END, askId: 7, note: "PLANTED" }];
    for (const end of wrong) {
      const n = createAdkNormalizer({ hostCompletion: true });
      const before = [call, ask()].flatMap((e) => n.push(structuredClone(e)));
      const out = n.push(end);
      expect(before.length).toBeGreaterThan(0);
      expect(out).toMatchObject([{ type: "ext.google.unparsed", unit: "event", reason: "malformed", name: HOST_ASK_END }]);
      expect(JSON.stringify(out)).not.toContain("PLANTED");
      expect(n.push(done).at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [{ askId: "q1" }] } });
    }
  });
  it("an address that no person may open goes out nowhere", () => {
    const n = createAdkNormalizer();
    const [asked] = [call, ask("q1", { kind: "auth", url: "javascript:PLANTED" })].flatMap((e) => n.push(structuredClone(e))).filter((e) => e.type === "hitl.ask");
    expect(asked).toMatchObject({ kind: "auth" });
    expect(JSON.stringify(asked)).not.toContain("PLANTED");
  });
});
