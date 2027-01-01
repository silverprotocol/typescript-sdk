/** A tool that asks the person: the question goes out by itself, and the answer is the tool's result. */
import { AgEvent, type AgGiven, AgInputRefusedError, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createVercelInput, createVercelNormalizer, type VercelNormalizerOptions, type VercelQuestionTools } from "./index.js";

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const ask = (input: JsonValue) => (typeof input === "object" && input !== null && !Array.isArray(input) && typeof input["q"] === "string" ? { message: input["q"], ...(input["schema"] !== undefined ? { schema: input["schema"] } : {}) } : undefined);
const questionTools: VercelQuestionTools = { ask };
const call = (input: unknown = { q: "Which one?" }, more: object = {}) => ({ type: "tool-call", toolCallId: "c", toolName: "ask", input, ...more });
const run = (held: object[], options: VercelNormalizerOptions = { questionTools }, finish: object = { finishReason: "tool-calls" }) => {
  const n = createVercelNormalizer({ invokeId: "i", ...options });
  const events = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...held, { type: "finish-step", usage, response: {}, ...finish }, { type: "finish", totalUsage: usage, ...finish }].flatMap((p) => n.push(p));
  return [...events, ...n.flush()];
};
const end = (events: AgEvent[]) => events.filter((e) => /^turn\.(done|error|abort)$/.test(e.type)).at(-1) as AgEvent & { outcome?: { asks?: { askId: string }[]; openCalls?: object[] } };
const asked = (events: AgEvent[]) => events.filter((e) => e.type === "hitl.ask");
const id = createVercelInput({ questionTools }).openAsks({ messages: [{ role: "assistant", content: [call()] }] })[0]!.ask.askId;
const question = { askId: id, kind: "text", toolCallId: "c", message: "Which one?" };

describe("the question", () => {
  it("goes out once and is listed in the paused turn, and not as an open call", () => {
    const events = run([call()]);
    expect(asked(events)).toEqual([{ type: "hitl.ask", turnId: "turn_i_1", seq: expect.any(Number), ...question }]);
    expect(end(events)).toMatchObject({ type: "turn.done", finishReason: "paused", outcome: { type: "paused", asks: [question] } });
    expect(end(events).outcome).not.toHaveProperty("openCalls");
    for (const e of events) expect(AgEvent.safeParse(e).success).toBe(true);
    expect(reduce(events).needsResync).toBe(false);
  });

  it("is the same event as the one that an app's own report gives", () => {
    const events = asked(run([call()]));
    const own = asked(run([call(), { type: "__host_ask__", ask: question }], {}));
    expect(events.map(({ seq: _, ...e }) => e)).toEqual(own.map(({ seq: _, ...e }) => e));
  });

  it("with a schema it is a form", () => {
    expect(asked(run([call({ q: "When?", schema: { type: "object" } })]))[0]).toMatchObject({ kind: "form", schema: { type: "object" } });
  });

  it("comes only for a call that has none, and that was left to the app", () => {
    const report = { type: "__host_ask__", ask: { ...question, askId: "own" } };
    expect(asked(run([call(), report])).map((e) => (e as { askId: string }).askId)).toEqual(["own"]);
    expect(asked(run([call(), { type: "tool-approval-request", approvalId: "a", toolCall: call() }])).map((e) => (e as { askId: string }).askId)).toEqual(["a"]);
    expect(asked(run([call(undefined, { providerExecuted: true })]))).toEqual([]);
    expect(asked(run([call(), { type: "tool-result", toolCallId: "c", toolName: "ask", input: {}, output: "x" }]))).toEqual([]);
    expect(asked(run([{ ...call(), toolName: "other" }]))).toEqual([]);
    expect(asked(run([call()], {}))).toEqual([]);
  });

  it("doesn't come if the run failed or broke off", () => {
    for (const finishReason of ["error", "interrupted"]) expect(asked(run([call()], { questionTools }, { finishReason }))).toEqual([]);
    const n = createVercelNormalizer({ questionTools });
    expect(asked([...[{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, call(), { type: "abort" }].flatMap((p) => n.push(p)), ...n.flush()])).toEqual([]);
  });

  it("without one, the call stays an open call", () => {
    const none: VercelQuestionTools[] = [
      { ask: () => undefined },
      { ask: () => ({ message: " " }) },
      { ask: () => ({ message: 7 }) as never },
      { ask: () => { throw new Error("no"); } },
      { ask: (async () => ({ message: "late" })) as never },
      { ask: (async () => { throw new Error("late"); }) as never },
      Object.create(questionTools) as VercelQuestionTools,
    ];
    for (const tools of none) {
      const events = run([call()], { questionTools: tools });
      expect(asked(events)).toEqual([]);
      expect(end(events).outcome?.openCalls).toEqual([{ toolCallId: "c" }]);
    }
    expect(asked(run([{ ...call(), toolName: "constructor" }]))).toEqual([]);
  });

  it("a schema nested too deep leaves the call open, and the turn ends as it should", () => {
    const deep = (levels: number) => JSON.parse(`${'{"a":'.repeat(levels)}1${"}".repeat(levels)}`) as JsonValue;
    let asks = 0;
    for (const levels of [900, 950, 1000, 1020, 1023, 1024, 1025, 1030, 1050, 1100, 3000]) {
      for (const [input, tools] of [[{ q: "When?", schema: deep(levels) }, questionTools], [{}, { ask: () => ({ message: "When?", schema: deep(levels) }) }]] as const) {
        const events = run([call(input)], { questionTools: tools });
        expect(events.filter((e) => e.type === "error")).toEqual([]);
        expect(end(events)).toMatchObject({ type: "turn.done", outcome: { type: "paused" } });
        expect((end(events).outcome?.asks?.length ?? 0) + (end(events).outcome?.openCalls?.length ?? 0)).toBe(1);
        asks += asked(events).length;
      }
    }
    expect(asks).toBeGreaterThan(0);
    expect(asks).toBeLessThan(22);
  });

  it("another question under the same call id has another id, and the same one after the messages were stored", () => {
    const ids = [{ q: "Which one?" }, { q: "Delete everything?" }, { q: "Which one?", schema: {} }].map((input) => (asked(run([call(input)]))[0] as { askId: string }).askId);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toMatch(/^question_c@[0-9a-f]{32}$/);
    for (const input of [{ q: "When?", at: new Date(0) }, { q: "How many?", n: 1e999 }, { q: "Which?", none: undefined }, JSON.parse('{"q":"Which?","__proto__":{"a":1}}') as object]) {
      const [event] = asked(run([call(input)]));
      const messages = [{ role: "assistant", content: [call(input)] }];
      for (const kept of [messages, JSON.parse(JSON.stringify(messages)) as typeof messages]) expect(createVercelInput({ questionTools }).openAsks({ messages: kept })[0]!.ask).toMatchObject({ askId: (event as { askId: string }).askId });
    }
  });

  it("the function can't change what goes out", () => {
    const events = run([call()], { questionTools: { ask: (input) => { (input as { q: string }).q = "changed"; return { message: "Mine" }; } } });
    expect(events.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: { q: "Which one?" } });
  });
});

describe("the answer", () => {
  const input = createVercelInput({ questionTools });
  const stored = (parts: object[] = [call()], more: object[] = []) => ({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: parts }, ...more] });
  const given = (answer: object, askId = id): AgGiven[] => [{ answers: [{ askId, ...answer }] } as AgGiven];
  const refusal = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      if (e instanceof AgInputRefusedError) return e.refused;
      throw e;
    }
    return "taken";
  };
  const last = (reply: JsonValue, pause = stored()) => input.answers(pause, given({ status: "resolved", reply }, input.openAsks(pause)[0]?.ask.askId), { started: [] });

  it("the open question is the one that went out", () => {
    const [open] = input.openAsks(stored());
    expect(open?.ask).toEqual(question);
    expect(open).not.toHaveProperty("runBy");
  });

  it("is the tool's result: a text as it is, anything else as JSON, and the card gets it", () => {
    const { native, report, notApplied } = last("the red one");
    expect(native.messages.at(-1)).toEqual({ role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "ask", output: { type: "text", value: "the red one" } }] });
    expect(notApplied).toEqual([]);
    const n = createVercelNormalizer({ questionTools });
    expect(report.flatMap((r) => n.push(r)).find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "c", outcome: "ok", content: [{ type: "text", text: "the red one" }] });
    const form = stored([call({ q: "When?", schema: {} })]);
    for (const reply of [{ day: 3 }, ["a"], 0, false, null]) expect(last(reply, form).native.messages.at(-1)).toMatchObject({ content: [{ output: { type: "json", value: reply } }] });
  });

  it("without a reply, with another kind of reply, or with a mode it is refused, and nothing is taken", () => {
    const answers = (answer: object) => refusal(() => input.answers(stored(), given(answer), { started: [] }));
    expect(answers({ status: "resolved" })).toMatchObject([{ path: [0, "answers", 0, "reply"], code: "malformed" }]);
    expect(answers({ status: "resolved", reply: { a: 1 } })).toMatchObject([{ path: [0, "answers", 0, "reply"], code: "malformed" }]);
    expect(answers({ status: "resolved", reply: "x", grantModeId: "always" })).not.toBe("taken");
    expect(refusal(() => input.answers(stored(), [], { started: [] }))).toMatchObject([{ code: "incomplete" }]);
    expect(refusal(() => input.answers(stored(), [...given({ status: "resolved", reply: "a" }), ...given({ status: "resolved", reply: "b" })], { started: [] }))).toMatchObject([{ code: "twice" }]);
  });

  it("the answer to an earlier question doesn't count for another one under the same call id", () => {
    const later = stored([call()], [{ role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "ask", output: { type: "text", value: "red" } }] }, { role: "assistant", content: [call({ q: "Delete everything?" })] }]);
    const old = given({ status: "resolved", reply: "red" });
    expect(input.check(later, old, { started: [] })).toMatchObject({ refused: [{ code: "not-open" }], missing: [{ ask: { message: "Delete everything?" } }] });
    expect(refusal(() => input.answers(later, old, { started: [] }))).not.toBe("taken");
  });

  it("a no, and an end without an answer, refuse the call", () => {
    for (const status of ["declined", "cancelled"]) expect(input.answers(stored(), given({ status }), { started: [] }).native.messages.at(-1)).toMatchObject({ content: [{ type: "tool-result", output: { type: "execution-denied" } }] });
    expect(input.close(stored(), { started: [] }).native.messages.at(-1)).toMatchObject({ content: [{ type: "tool-result", output: { type: "execution-denied" } }] });
  });

  it("counts for no other call: of the provider, of a tool without a question, with a result, or with a request", () => {
    for (const parts of [[call(undefined, { providerExecuted: true })], [{ ...call(), toolName: "pay" }], [call({})]]) expect(refusal(() => last("x", stored(parts)))).not.toBe("taken");
    expect(refusal(() => last("x", stored([call()], [{ role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "ask", output: { type: "text", value: "y" } }] }])))).toEqual(expect.arrayContaining([expect.objectContaining({ code: "not-open" })]));
    const both = stored([call(), { type: "tool-approval-request", approvalId: "a", toolCallId: "c" }]);
    expect(refusal(() => input.answers(both, given({ status: "resolved", reply: "x" }), { started: [] }))).toEqual(expect.arrayContaining([expect.objectContaining({ code: "not-open" })]));
    for (const answer of [{ status: "resolved" }, { status: "resolved", reply: "x" }]) expect(refusal(() => input.answers(both, [{ answers: [{ askId: "a", ...answer }] } as AgGiven], { started: [] }))).toMatchObject([{ path: [0, "answers", 0, "status"], code: "reply-not-applicable" }]);
  });

  it("an app that signs its approvals: a question is answered as before, and a yes to a request for such a tool is still refused", () => {
    const signed = createVercelInput({ questionTools, signedApprovals: true, checkEdit: (_name, v) => v });
    expect(signed.answers(stored(), given({ status: "resolved", reply: "red" }), { started: [] }).native.messages.at(-1)).toMatchObject({ content: [{ output: { type: "text", value: "red" } }] });
    const both = stored([call(), { type: "tool-approval-request", approvalId: "a", toolCallId: "c", signature: "s" }]);
    for (const reply of [undefined, { q: "x" }]) expect(signed.check(both, given({ status: "resolved", ...(reply !== undefined ? { reply } : {}) }, "a"), { started: [] }).refused).toEqual([{ path: [0, "answers", 0, "status"], code: "reply-not-applicable" }]);
    expect(signed.answers(both, given({ status: "declined" }, "a"), { started: [] }).native.messages.at(-1)).toMatchObject({ content: [{ type: "tool-approval-response", approved: false }] });
  });

  it("two calls with one id: nobody can tell which is meant, so both are refused", () => {
    const twice = stored([call(), call({ q: "Another?" })]);
    const { native } = input.answers(twice, given({ status: "resolved", reply: "x" }), { started: [] });
    expect(JSON.stringify(native.messages.slice(2))).not.toContain('"x"');
  });

  it("a client's result isn't taken for a question, and is for a call without one", () => {
    const both = createVercelInput({ questionTools, clientTools: ["ask"] });
    const result = [{ results: [{ toolCallId: "c", content: [{ type: "text", text: "r" }] }] }] as AgGiven[];
    expect(refusal(() => both.answers(stored(), result, { started: [] }))).toEqual(expect.arrayContaining([expect.objectContaining({ code: "not-open" })]));
    expect(refusal(() => both.answers(stored([call({})]), result, { started: [] }))).toBe("taken");
  });
});
