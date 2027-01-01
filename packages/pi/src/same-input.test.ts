/** What a person allowed is what runs: the check before the tool, and the sentence on a question whose call has other arguments than its card. */
import { NOT_ALL_SHOWN, TOOL_FAILED, type AgPausedAsk } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createPiInput, createPiNormalizer, onlyApproved, PI_HOST_ASK, type PiParkedCall } from "./index.js";
import { isApproved, NOT_APPROVED } from "./same-input.js";

type Obj = { [k: string]: any };
const parsed = (text: string): Obj => JSON.parse(text) as Obj;
const deep = (levels: number): unknown => { let v: unknown = 1; for (let i = 0; i < levels; i++) v = [v]; return v; };
const loop: Obj = {};
loop["a"] = loop;

const WRITTEN = { amount: 1, to: "Ann" };
const SHOWN = { ...WRITTEN, currency: "EUR" };
const APPROVED: [string, unknown, unknown, boolean][] = [
  ["nothing changed", SHOWN, SHOWN, true],
  ["another order of members", { currency: "EUR", to: "Ann", amount: 1 }, SHOWN, true],
  ["a member that is undefined", { ...SHOWN, note: undefined }, SHOWN, true],
  ["another amount", { ...SHOWN, amount: 100 }, SHOWN, false],
  ["the number as a text", { ...SHOWN, amount: "1" }, SHOWN, false],
  ["false as a text", { force: "false" }, { force: false }, false],
  ["a member more", { ...SHOWN, cc: "Bob" }, SHOWN, false],
  ["a member less", WRITTEN, SHOWN, false],
  ["a longer list", { a: [1, 2] }, { a: [1] }, false],
  ["a list for an object", { a: [] }, { a: {} }, false],
  ["an own __proto__", parsed('{"amount":1,"to":"Ann","currency":"EUR","__proto__":{"a":1}}'), SHOWN, false],
  ["too deep to read", { a: deep(100_000) }, { a: deep(100_000) }, false],
  ["one that holds itself", loop, loop, false],
  ["a map, which JSON empties", { a: new Map([[1, 2]]) }, { a: {} }, false],
  ["no number, which JSON takes out", { a: NaN }, { a: null }, false],
  ["none at all", {}, {}, true],
];
const EDITED: [string, unknown, unknown, boolean][] = [
  ["the edit", { amount: 5, to: "Ann" }, { amount: 5, to: "Ann" }, true],
  ["and what the app had added before the question", { amount: 5, to: "Ann", currency: "EUR" }, { amount: 5, to: "Ann" }, true],
  ["with another value now", { amount: 5, to: "Ann", currency: "USD" }, { amount: 5, to: "Ann" }, false],
  ["the app's own value over the person's", { amount: 5, to: "Ann", currency: "EUR" }, { amount: 5, to: "Ann", currency: "USD" }, false],
  ["another amount after the edit", { amount: 100, to: "Ann" }, { amount: 5, to: "Ann" }, false],
  ["a member that no question showed", { amount: 5, to: "Ann", cc: "Bob" }, { amount: 5, to: "Ann" }, false],
  ["what the person took out comes back", { amount: 5, to: "Ann" }, { amount: 5 }, false],
  ["a text as the number that it names", { amount: 5 }, { amount: "5" }, true],
  ["a text as the yes/no that it names", { amount: true }, { amount: "true" }, true],
  ["a number as a text", { amount: "5" }, { amount: 5 }, false],
  ["a text as another number", { amount: 1 }, { amount: "1.7" }, false],
  ["with a map, which JSON empties", { amount: 5, a: new Map([[1, 2]]) }, { amount: 5, a: {} }, false],
  ["an empty text as 0", { amount: 0 }, { amount: "" }, false],
];

describe("what a person allowed", () => {
  it.each(APPROVED)("%s", (_, args, input, runs) => expect(isApproved(args, { input })).toBe(runs));
  it.each(EDITED)("after an edit: %s", (_, args, edit, runs) => expect(isApproved(args, { input: SHOWN, edit, written: WRITTEN })).toBe(runs));
  it("after an edit, deeper down: what the app always adds may stand there, but not in a list", () => {
    const at = { input: { to: { name: "Ann", country: "IT" }, all: [{ a: 1, b: 2 }] }, written: { to: { name: "Ann" }, all: [{ a: 1 }] } };
    const edit = { to: { name: "Bob" }, all: [{ a: 1 }] };
    expect(isApproved({ to: { name: "Bob", country: "IT" }, all: [{ a: 1 }] }, { ...at, edit })).toBe(true);
    expect(isApproved({ to: { name: "Bob", country: "DE" }, all: [{ a: 1 }] }, { ...at, edit })).toBe(false);
    expect(isApproved({ to: { name: "Bob", country: "IT" }, all: [{ a: 1, b: 2 }] }, { ...at, edit })).toBe(false);
  });
  it("without the model's own arguments an edit runs only as it is", () => {
    expect(isApproved({ amount: 5, currency: "EUR" }, { input: SHOWN, edit: { amount: 5 } })).toBe(false);
    expect(isApproved({ amount: 5 }, { input: SHOWN, edit: { amount: 5 } })).toBe(true);
  });
});

describe("the check before the tool", () => {
  const NO = { block: true, reason: NOT_APPROVED };
  it("for a hook that waits: it goes by the arguments as they were when it was made", async () => {
    const args: Obj = { amount: 1 };
    const check = onlyApproved(args);
    expect(await check({ args })).toBeUndefined();
    args["amount"] = 100;
    expect(await check({ args })).toEqual(NO);
    expect(await onlyApproved(loop)({ args: loop })).toEqual(NO);
  });
  const call = (input: unknown, more: Partial<PiParkedCall> = {}): PiParkedCall => ({ ask: { askId: "q", kind: "approval", toolCallId: "c" }, toolCall: { type: "toolCall", id: "c", name: "pay", arguments: { ...WRITTEN } }, assistantMessage: { content: [{ type: "toolCall", id: "c", name: "pay", arguments: { ...WRITTEN } }] }, ...(input === undefined ? {} : { input }), ...more });
  const yes = (pause: PiParkedCall, reply?: unknown, editFits = () => true) => createPiInput({ editFits }).answers([JSON.parse(JSON.stringify(pause)) as PiParkedCall], [{ answers: [{ askId: "q", status: "resolved", ...(reply === undefined ? {} : { reply: reply as never }) }] }], { started: [] }).native;
  it("for a parked call, after it was stored as JSON", async () => {
    const [one] = yes(call(SHOWN)).calls;
    expect([await one!.beforeToolCall({ args: SHOWN }), await one!.beforeToolCall({ args: { ...SHOWN, amount: 100 } }), await one!.beforeToolCall({ args: WRITTEN })]).toEqual([undefined, NO, NO]);
  });
  it("for an edit, also when the question was asked again after it", async () => {
    const step = yes(call(SHOWN), { amount: 5, to: "Ann" });
    const args = { amount: 5, to: "Ann", currency: "EUR" };
    expect([await step.calls[0]!.beforeToolCall({ args }), await step.calls[0]!.beforeToolCall({ args: SHOWN })]).toEqual([undefined, NO]);
    const input = createPiInput();
    const again = input.askAgain(step.pause, [input.openAsks(step.pause)[0]!.key]).native;
    const [second] = input.answers(again, [{ answers: [{ askId: again[0]!.ask.askId, status: "resolved" }] }], { started: [] }).native.calls;
    expect([await second!.beforeToolCall({ args }), await second!.beforeToolCall({ args: SHOWN })]).toEqual([undefined, NO]);
  });
  it("lets a call run that was saved without `input`, as before", async () => {
    expect(await yes(call(undefined)).calls[0]!.beforeToolCall({ args: { amount: 100 } })).toBeUndefined();
  });
  it("`editFits` can ask by the same rule", () => {
    const seen: boolean[] = [];
    createPiInput({ editFits: (_, edited, isEdit) => (seen.push(isEdit({ ...edited, currency: "EUR" }), isEdit({ ...edited, amount: 6 })), true) }).answers([call(SHOWN)], [{ answers: [{ askId: "q", status: "resolved", reply: { amount: 5, to: "Ann" } }] }], { started: [] });
    expect(seen).toEqual([true, false]);
  });
  it("its words reach the clients, where a failure's text doesn't", () => {
    for (const [text, goes] of [[NOT_APPROVED, NOT_APPROVED], ["another text", TOOL_FAILED]] as const) {
      const n = createPiNormalizer({ invokeId: "i" });
      const message = { role: "toolResult", toolCallId: "c", toolName: "pay", content: [{ type: "text", text }], isError: true, timestamp: 1 };
      const out = [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message }, { type: "message_end", message }].flatMap((e) => n.push(e)) as unknown as Obj[];
      expect(out.find((e) => e["type"] === "tool.done")?.["content"][0]["text"]).toContain(goes);
    }
  });
});

describe("a question whose hook hands its arguments on", () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const reply = (args: unknown): Obj => ({ role: "assistant", content: [{ type: "toolCall", id: "c", name: "pay", arguments: args }], api: "a", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 1 });
  function asked(args: unknown, report: Obj, before: Obj[] = [{ type: "message_end", message: reply(args) }]) {
    const n = createPiNormalizer({ invokeId: "i", carryOriginal: true });
    const out = [{ type: "agent_start" }, { type: "turn_start" }, ...before, { type: "tool_execution_start", toolCallId: "c", toolName: "pay", args }, { type: PI_HOST_ASK, ask: { askId: "q", kind: "approval", message: "Pay?", toolCallId: "c" }, ...report }, { type: "tool_execution_end", toolCallId: "c", toolName: "pay", isError: true, result: { content: [], details: {}, terminate: true } }, { type: "turn_end", message: reply(args), toolResults: [] }, { type: "agent_end", messages: [] }].flatMap((e) => n.push(e)).concat(n.flush()) as unknown as Obj[];
    const live = out.find((e) => e["type"] === "hitl.ask")!["message"] as string;
    const paused = (out.find((e) => e["type"] === "turn.done")!["outcome"]["asks"] as AgPausedAsk[])[0]!.message;
    return { live, paused, all: JSON.stringify(out), offers: out.find((e) => e["type"] === "hitl.ask")!["grantModes"] !== undefined };
  }
  it("says at its end that the call gets others than its card shows, and never which", () => {
    for (const input of [{ amount: 987_654, to: "Ann" }, { amount: 1, to: "Ann", note: "PLANTED" }, { amount: 1 }, loop]) {
      const { live, paused, all } = asked(WRITTEN, { input });
      expect([live, paused]).toEqual(Array(2).fill(`Pay?\n${NOT_ALL_SHOWN}`));
      expect(all).not.toMatch(/987654|PLANTED/);
    }
  });
  it("says nothing where they read the same, or where the app hands none on", () => {
    for (const report of [{ input: WRITTEN }, { input: { amount: "1", to: "Ann" } }, {}, { input: undefined }]) expect(asked(WRITTEN, report)).toMatchObject({ live: "Pay?", paused: "Pay?" });
  });
  it("says it where the card hasn't come here", () => {
    expect(asked(WRITTEN, { input: WRITTEN }, []).live).toBe(`Pay?\n${NOT_ALL_SHOWN}`);
  });
  it("`openAsks()` says the same of the saved call", () => {
    const pause = (input: unknown): PiParkedCall => ({ ask: { askId: "q", kind: "approval", message: "Pay?" }, toolCall: { type: "toolCall", id: "c", name: "pay", arguments: { ...WRITTEN } }, assistantMessage: reply(WRITTEN), input });
    expect([WRITTEN, SHOWN].map((input) => createPiInput().openAsks([pause(input)])[0]!.ask.message)).toEqual(["Pay?", `Pay?\n${NOT_ALL_SHOWN}`]);
  });
  it("offers no modes, also where the app saved its own question with some, or hands that over as the stored one", () => {
    const grantModes = [{ id: "once", label: "Once" }, { id: "always", label: "Always" }];
    const own: AgPausedAsk = { askId: "q", kind: "approval", message: "Pay?", toolCallId: "c", grantModes };
    const input = createPiInput({ grantModes: true });
    for (const [args, whole] of [[SHOWN, false], [WRITTEN, true]] as const) {
      const pause: PiParkedCall[] = [{ ask: own, toolCall: { type: "toolCall", id: "c", name: "pay", arguments: { ...WRITTEN } }, assistantMessage: reply(WRITTEN), input: args }];
      const answer = (grantModeId?: string) => input.check(pause, [{ answers: [{ askId: "q", status: "resolved", ...(grantModeId === undefined ? {} : { grantModeId }) }] }], { started: [], asks: [own] }).refused.map(({ code }) => code);
      expect(asked(WRITTEN, { input: args, ask: own }).offers).toBe(whole);
      expect(input.openAsks(pause)[0]!.ask.grantModes).toEqual(whole ? grantModes : undefined);
      expect([answer("always"), answer()]).toEqual(whole ? [[], ["malformed"]] : [["malformed"], []]);
    }
  });
  it("leaves the modes of a question that an earlier version sent out with them: a yes to it names one", () => {
    const grantModes = [{ id: "once", label: "Once" }, { id: "always", label: "Always" }];
    const input = createPiInput({ grantModes: true });
    const args = { a: deep(1_100) };
    for (const message of ["Pay?", `Pay?\n${NOT_ALL_SHOWN}`]) {
      const sent: AgPausedAsk = { askId: "q", kind: "approval", message, toolCallId: "c", grantModes };
      const pause: PiParkedCall[] = [{ ask: sent, toolCall: { type: "toolCall", id: "c", name: "pay", arguments: args }, assistantMessage: reply(args) }];
      const answer = (grantModeId?: string) => input.check(pause, [{ answers: [{ askId: "q", status: "resolved", ...(grantModeId === undefined ? {} : { grantModeId }) }] }], { started: [], asks: [sent] }).refused.map(({ code }) => code);
      expect([input.openAsks(pause)[0]!.ask.grantModes, answer("always"), answer()]).toEqual([grantModes, [], ["malformed"]]);
      // Asked again by this version, it is a new question, and has none.
      const again = input.askAgain(pause.map((one) => ({ ...one, mayHaveRun: true as const })), [input.openAsks(pause.map((one) => ({ ...one, mayHaveRun: true as const })))[0]!.key]);
      expect([again.native[0]!.ask, again.report[0]!.ask].map((ask) => [ask.grantModes, ask.message?.endsWith(NOT_ALL_SHOWN)])).toEqual([[undefined, true], [undefined, true]]);
    }
  });
  it("one that an earlier version had asked again, and that is shown once more, is saved as it is shown now", () => {
    const grantModes = [{ id: "once", label: "Once" }];
    const args = { a: deep(1_100) };
    const sent: AgPausedAsk = { askId: `again-${"0".repeat(32)}`, kind: "approval", message: `Pay?\n${NOT_ALL_SHOWN}`, toolCallId: "c", grantModes };
    const pause: PiParkedCall[] = [{ ask: sent, toolCall: { type: "toolCall", id: "c", name: "pay", arguments: args }, assistantMessage: reply(args), askedAgain: true }];
    const input = createPiInput({ grantModes: true });
    expect(input.openAsks(pause)[0]!.ask.grantModes).toEqual(grantModes); // not shown once more yet
    const { native, report } = input.askAgain(pause, [input.openAsks(pause)[0]!.key]);
    const { grantModes: _, ...shown } = sent;
    expect([report[0]!.ask, native[0]!.ask, input.openAsks(native)[0]!.ask]).toEqual([shown, shown, shown]);
  });
  it("is listed and asked again in the words that go out on the stream", () => {
    const key = "sk-proj-" + "Ab3dEf6hIj9kLm2nOp5qRs8t";
    const own: AgPausedAsk = { askId: "q", kind: "approval", message: `Pay with ${key}?`, reason: `it needs ${key}`, url: "https://joe:word@a.test/p", toolCallId: "c" };
    const one: PiParkedCall = { ask: own, toolCall: { type: "toolCall", id: "c", name: "pay", arguments: { ...WRITTEN } }, assistantMessage: reply(WRITTEN), input: WRITTEN };
    const input = createPiInput();
    expect(input.openAsks([one])[0]!.ask).toEqual({ askId: "q", kind: "approval", message: "Pay with [removed]?", reason: "it needs [removed]", toolCallId: "c" });
    expect(JSON.stringify(input.check([one], [], { started: [] }).missing)).not.toContain(key);
    const ran: PiParkedCall = { ...one, mayHaveRun: true };
    const { native, report } = input.askAgain([ran], [input.openAsks([ran])[0]!.key]);
    expect(JSON.stringify([native[0]!.ask, report])).not.toContain(key);
    expect(one.ask).toBe(own); // what the app saved stays its own
  });
});
