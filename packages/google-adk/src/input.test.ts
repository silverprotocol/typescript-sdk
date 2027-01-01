/**
 * The input converter of the ADK package on the installed ADK: what a client sends in goes through ADK's
 * own runner and session. The model is scripted: no key, no network.
 */
import * as adk from "@google/adk";
import { type AgEvent, type AgGiven, type AgHostWord, AgInputRefusedError, type AgMessage, type AgPendingAsk, AgPausedAsk, type JsonValue, Reducer } from "@silverprotocol/core";
import { type AdkInputSetup, createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";
import { describe, expect, it } from "vitest";

/** The id of ADK's own request behind a question, under which ADK takes the answer. */
const requestOf = (ask: AgPausedAsk | undefined): string => String(ask?.metadata?.["requestCallId"] ?? ask?.toolCallId ?? "");

adk.setLogLevel(adk.LogLevel.ERROR);
type Part = NonNullable<NonNullable<adk.Event["content"]>["parts"]>[number];
const NOBODY: AgHostWord = { started: [] };
const call = (id: string, name: string, args: Record<string, unknown> = {}): Part => ({ functionCall: { id, name, args } });
const say = (text: string): AgMessage => ({ id: "m1", role: "user", content: [{ type: "text", text }] });
const yes = (...asks: AgPendingAsk[]): AgGiven => ({ answers: asks.map(({ ask }) => ({ askId: ask.askId, status: "resolved" })) });
const no = (one: AgPendingAsk, reason?: string): AgGiven => ({ answers: [{ askId: one.ask.askId, status: "declined", ...(reason !== undefined ? { reason } : {}) }] });

/** The parts that the model reads, in short. */
const shown = (request: adk.LlmRequest): unknown[] =>
  request.contents.flatMap((c) => (c.parts ?? []).map((p) => p.text ?? (p.functionCall !== undefined ? `call ${p.functionCall.name}` : { [p.functionResponse?.name ?? ""]: p.functionResponse?.response })));

/** One app: `pay` asks for a yes, the client runs `pick`. */
async function app(first: Part[], setup: AdkInputSetup & { step?: boolean; asksItself?: boolean } = {}) {
  const { step = false, asksItself = false, ...given } = setup;
  const ran: number[] = [];
  const seen: unknown[][] = [];
  class Scripted extends adk.BaseLlm {
    private calls = 0;
    constructor() {
      super({ model: "scripted" });
    }
    async *generateContentAsync(request: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
      seen.push(shown(request));
      this.calls += 1;
      yield { content: { role: "model", parts: this.calls === 1 && first.length > 0 ? structuredClone(first) : [{ text: "Done." }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const pay = new adk.FunctionTool({
    name: "pay",
    description: "pay",
    ...(asksItself ? {} : { requireConfirmation: true }),
    execute: (args: unknown, context) => {
      if (asksItself && context?.toolConfirmation === undefined) {
        context?.requestConfirmation({ hint: "Pay?" });
        return { waiting: true };
      }
      if (asksItself && context?.toolConfirmation?.confirmed !== true) return { error: "The tool was told no." };
      ran.push((args as { amount: number }).amount);
      return { paid: true };
    },
  });
  const pick = new adk.LongRunningFunctionTool({ name: "pick", description: "pick", execute: () => undefined });
  const sign = new adk.LongRunningFunctionTool({ name: "sign", description: "sign", requireConfirmation: true, execute: () => undefined });
  const writer = new adk.LlmAgent({ name: "writer", model: new Scripted(), tools: [pay, pick, sign, adk.requestInputTool, adk.getUserChoiceTool] });
  const ask = new adk.FunctionNode("ask", (ctx) => (ctx.resumeInputs?.["size"] !== undefined ? { size: ctx.resumeInputs["size"] } : new adk.RequestInput({ interruptId: "size", message: "Which size?" })), { rerunOnResume: true });
  const agent = step ? new adk.Workflow({ name: "flow", edges: [["START", ask, writer]] }) : writer;
  const runner = new adk.InMemoryRunner({ appName: "app", agent, ...(given.resumable === true ? { resumabilityConfig: { isResumable: true } } : {}) });
  const { id: sessionId } = await runner.sessionService.createSession({ appName: "app", userId: "u" });
  const session = async () => {
    const found = await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId });
    if (found === undefined) throw new Error("no session");
    return found;
  };
  const input = createAdkInput({ clientTools: ["pick", "sign"], ...given });
  const reader = new Reducer();
  const asked: AgPausedAsk[] = [];
  let runs = 0;
  const run = async (args: { newMessage: { role: string; parts: Part[] }; invocationId?: string }, report: readonly JsonValue[] = []): Promise<void> => {
    runs += 1;
    const n = createAdkNormalizer({ invokeId: `run-${runs}`, hostCompletion: true });
    const events: AgEvent[] = report.flatMap((r) => n.push(r));
    for await (const native of runner.runAsync({ userId: "u", sessionId, ...args })) events.push(...n.push(native));
    events.push(...n.push({ type: "__host_complete__" }), ...n.flush());
    // What the converter reports is part of the run, which has one turn.
    expect(events.filter((e) => e.type === "turn.start").length).toBeLessThanOrEqual(1);
    for (const e of events) {
      reader.push(e);
      if (e.type === "hitl.ask") asked.push(AgPausedAsk.parse(e));
    }
  };
  await run({ newMessage: { role: "user", parts: [{ text: "Go." }] } });
  return {
    ran, seen, session, input, asked, run,
    open: async () => input.openAsks(await session()),
    check: async (from: AgGiven[], host = NOBODY) => input.check(await session(), from, host),
    /** As the README says: the events into the session, then the run. */
    answer: async (from: AgGiven[], host = NOBODY) => {
      const { native, report, notApplied } = input.answers(await session(), from, host);
      for (const event of native.append) await runner.sessionService.appendEvent({ session: await session(), event: adk.createEvent(event) });
      await run(native.run, report);
      return notApplied;
    },
    card: (id: string) => reader.result().messages.flatMap((m) => m.content).find((b) => b.type === "tool-result" && b.toolCallId === id),
    cards: () => {
      expect(reader.needsResync).toBe(false);
      return reader.result().messages.flatMap((m) => m.content).flatMap((b) => (b.type === "tool-result" ? [`${b.toolCallId} ${b.outcome ?? "none"}`] : []));
    },
  };
}

for (const resumable of [false, true])
  describe(`an input to ADK, ${resumable ? "a resumable" : "an ordinary"} runner`, () => {
    const setup = { resumable };
    const two = [call("c1", "pay", { amount: 1 }), call("c2", "pay", { amount: 2 })];

    it("the open questions are ADK's own, each as the stream gave it", async () => {
      const a = await app([...two, call("p1", "pick")], setup);
      const open = await a.open();
      const questions = open.filter(({ ask }) => ask.kind === "approval");
      const { events } = await a.session();
      expect(questions.map(({ ask }) => requestOf(ask))).toEqual(adk.getPendingUserInputRequests(events).map((p) => p.interruptId));
      expect(questions.map(({ ask }) => ask)).toEqual(a.asked);
      expect(open.flatMap(({ ask, runBy }) => (runBy === "client" ? [[ask.toolCallId, ask.kind]] : []))).toEqual([["p1", "form"]]);
      expect(new Set(open.map(({ key }) => key)).size).toBe(3);
      expect(open.map(({ toolCall }) => toolCall)).toEqual(expect.arrayContaining([{ name: "pay", input: { amount: 1 } }, { name: "pay", input: { amount: 2 } }, { name: "pick", input: {} }]));
      expect((await a.check([])).missing.some((one) => "toolCall" in one)).toBe(false); // that list can go on to a client
      // A key names its request by ids, also when the session comes back from a store.
      for (const { ask, key } of open) expect(key).toContain(requestOf(ask));
      const stored = { events: JSON.parse(JSON.stringify(events)) as unknown[] };
      expect(a.input.openAsks(stored)).toEqual(open);
    });

    it("a yes and a no: one call runs, the model hears of both, and nothing stays open", async () => {
      const a = await app(two, setup);
      const [first, second] = await a.open();
      if (first === undefined || second === undefined) throw new Error("two questions expected");
      expect(await a.check([yes(first)])).toMatchObject({ missing: [{ key: second.key }], refused: [] });
      expect(await a.answer([yes(first), no(second, "too much")])).toEqual([{ path: [1, "answers", 0, "reason"], reason: expect.any(String) as string }]);
      expect(a.ran).toEqual([1]);
      expect(a.seen.at(-1)).toEqual(["Go.", "call pay", "call pay", { pay: { paid: true } }, { pay: { error: "This tool call is rejected." } }]);
      expect(a.cards()).toEqual(["c1 ok", "c2 denied"]);
      expect(await a.open()).toEqual([]);
      expect((await a.check([yes(first)])).refused).toEqual([{ path: [0, "answers", 0, "askId"], code: "not-open" }]);
    });

    it("a client's result beside an approval reaches the model, and alone it does too", async () => {
      const result: AgGiven = { results: [{ toolCallId: "p1", content: [{ type: "text", text: "A file." }], uiData: { secret: 1 } }] };
      const a = await app([call("c1", "pay", { amount: 1 }), call("p1", "pick")], setup);
      const approval = (await a.open()).find(({ ask }) => ask.kind === "approval");
      if (approval === undefined) throw new Error("no approval");
      expect(await a.answer([result, yes(approval)])).toEqual([{ path: [0, "results", 0, "uiData"], reason: expect.any(String) as string }]);
      expect(a.ran).toEqual([1]);
      expect(a.seen.at(-1)).toEqual(expect.arrayContaining([{ pick: { result: "A file." } }, { pay: { paid: true } }]));
      expect(a.cards().sort()).toEqual(["c1 ok", "p1 ok"]);
      const b = await app([call("p1", "pick")], setup);
      await b.answer([result]);
      expect(b.seen.at(-1)).toEqual(["Go.", "call pick", { pick: { result: "A file." } }]);
      expect(b.cards()).toEqual(["p1 ok"]);
    });

    it("a client's result with a text and data: the model and the card get both, and what a failed one can't hold is named", async () => {
      const given = async (result: object) => {
        const a = await app([call("p1", "pick")], setup);
        const leftOut = await a.answer([{ results: [{ toolCallId: "p1", ...result }] } as AgGiven]);
        return { model: a.seen.at(-1)?.at(-1), card: a.card("p1"), leftOut: leftOut.map(({ path }) => path.slice(3).join(".")) };
      };
      const text = { type: "text", text: "Two files." };
      for (const structuredContent of [{ n: 2 }, 2, [1, 2]]) {
        const both = await given({ content: [text], structuredContent });
        expect(both.model).toEqual({ pick: { content: [text], structuredContent } });
        expect(both.card).toMatchObject({ outcome: "ok", content: [text], structuredContent });
        expect(both.leftOut).toEqual([]);
      }
      expect((await given({ content: [], structuredContent: { n: 2 } })).model).toEqual({ pick: { n: 2 } });
      expect((await given({ content: [], structuredContent: 2 })).model).toEqual({ pick: { result: 2 } });
      const failed = await given({ content: [text], structuredContent: { n: 2 }, outcome: "error", errorText: "No access." });
      expect(failed.model).toEqual({ pick: { error: "No access." } });
      expect(failed.leftOut).toEqual(["structuredContent", "content"]);
      expect(await given({ content: [text], outcome: "error" })).toMatchObject({ model: { pick: { error: "Two files." } }, leftOut: [] });
    });

    it("a call that the client runs says to the server when its card lacks a part, and ends with a refusal", async () => {
      for (const [args, partial] of [[{ a: 1, list: [{ b: null }] }, false], [{}, false], [{ at: new Date(0) }, false], [{ at: new Map([["k", 1]]) }, true]] as [Record<string, unknown>, boolean][]) {
        const a = await app([call("p1", "pick", args)], setup);
        const [one, ...more] = a.input.openAsks(await a.session());
        expect(more).toEqual([]);
        expect(one?.runBy).toBe("client");
        expect(one?.notAllShown).toBe(partial ? true : undefined);
        if (!partial) continue;
        await a.answer([], { started: [], deny: [one?.key ?? ""] });
        expect(a.seen.at(-1)?.at(-1)).toEqual({ pick: { error: "The user declined.", error_code: "CONFIRMATION_REJECTED" } });
        expect([await a.open(), a.cards()]).toEqual([[], ["p1 denied"]]);
      }
    });

    it("a person's no to a call that the client runs reads as refused, and the model has that person's words", async () => {
      const refused = async (given: AgGiven) => {
        const a = await app([call("p1", "pick")], setup);
        const leftOut = await a.answer([given]);
        expect(a.cards()).toEqual(["p1 denied"]);
        expect(await a.open()).toEqual([]);
        const card = a.card("p1");
        expect(card).toMatchObject({ content: [{ type: "data", data: { error: "The user declined.", error_code: "CONFIRMATION_REJECTED" } }] });
        for (const member of ["isError", "errorText", "errorCode"]) expect(card).not.toHaveProperty(member);
        return { model: a.seen.at(-1)?.at(-1), leftOut: leftOut.map(({ path }) => path.slice(3).join(".")) };
      };
      const text = { type: "text" as const, text: "Not this file." };
      const read = (error: string) => ({ pick: { error, error_code: "CONFIRMATION_REJECTED" } });
      expect(await refused({ results: [{ toolCallId: "p1", content: [text], outcome: "denied" }] })).toEqual({ model: read("Not this file."), leftOut: [] });
      expect(await refused({ results: [{ toolCallId: "p1", content: [], outcome: "denied", errorCode: "E1" }] })).toEqual({ model: read("The user declined."), leftOut: ["errorCode"] });
      for (const status of ["declined", "cancelled"] as const) {
        expect(await refused({ answers: [{ askId: "p1", status }] })).toEqual({ model: read("The user declined."), leftOut: [] });
        expect(await refused({ answers: [{ askId: "p1", status, reason: "Not today." }] })).toEqual({ model: read("Not today."), leftOut: [] });
      }
    });

    it("a call that may have run never runs again, and the model is told; one with a saved result has it", async () => {
      const a = await app(two, setup);
      const [first, second] = await a.open();
      if (first === undefined || second === undefined) throw new Error("two questions expected");
      expect(await a.answer([yes(first, second)], { started: [first.key] })).toHaveLength(1); // the app's word wins
      expect(a.ran).toEqual([2]);
      expect(a.seen.at(-1)).toEqual(["Go.", "call pay", "call pay", { pay: { error: expect.stringContaining("not known") as string } }, { pay: { paid: true } }]);
      expect(a.cards().sort()).toEqual(["c1 error", "c2 ok"]);
      expect(await a.open()).toEqual([]);
      const b = await app([call("c1", "pay", { amount: 1 })], setup);
      const [one] = await b.open();
      await b.answer([], { started: [], finished: [{ key: one?.key ?? "", outcome: { paid: true } }] });
      expect(b.ran).toEqual([]);
      expect(b.seen.at(-1)).toEqual(["Go.", "call pay", { pay: { paid: true } }]);
      expect(b.cards()).toEqual(["c1 ok"]);
    });

    it("a client's tool that needs a yes waits for the client only after it, and not after a no", async () => {
      const result: AgGiven = { results: [{ toolCallId: "s1", content: [{ type: "text", text: "Signed." }] }] };
      for (const agreed of [true, false]) {
        const a = await app([call("s1", "sign")], setup);
        const [approval, ...others] = await a.open();
        if (approval === undefined) throw new Error("no question");
        expect(others).toEqual([]);
        expect(approval.ask.kind).toBe("approval");
        expect((await a.check([result])).refused).toEqual([{ path: [0, "results", 0, "toolCallId"], code: "not-open" }]); // the question about it is open, and no result answers it
        await a.answer([agreed ? yes(approval) : no(approval)]);
        expect((await a.open()).map(({ ask }) => ask.toolCallId)).toEqual(agreed ? ["s1"] : []);
        if (!agreed) continue;
        await a.answer([result]);
        expect(a.seen.at(-1)).toEqual(expect.arrayContaining([{ sign: { result: "Signed." } }]));
        expect(await a.open()).toEqual([]);
      }
    });

    it("ADK's choice tool: the model reads the option that the person chose, or that he declined", async () => {
      for (const [answer, read] of [[{ status: "resolved", reply: "1" }, { result: "Blue" }], [{ status: "declined" }, { error: "The user declined.", error_code: "CONFIRMATION_REJECTED" }]] as const) {
        const a = await app([call("g1", "get_user_choice", { options: ["Red", "Blue"] })], setup);
        const [question, ...others] = await a.open();
        expect(others).toEqual([]);
        expect(question?.ask).toEqual({ askId: "g1", kind: "choice", toolCallId: "g1", choices: [{ id: "0", label: "Red" }, { id: "1", label: "Blue" }] });
        for (const reply of ["2", "Blue", 1, undefined]) expect((await a.check([{ answers: [{ askId: "g1", status: "resolved", ...(reply !== undefined ? { reply } : {}) }] }])).refused).toMatchObject([{ code: "reply-not-applicable" }]);
        await a.answer([{ answers: [{ askId: "g1", ...answer }] }]);
        expect(a.seen.at(-1)).toEqual(["Go.", "call get_user_choice", { get_user_choice: read }]);
        expect(a.cards()).toEqual([answer.status === "resolved" ? "g1 ok" : "g1 denied"]);
        expect(await a.open()).toEqual([]);
      }
    });

    it("two calls with one id: neither runs, whatever the answer says, and the model reads a refusal for each", async () => {
      const a = await app([call("c1", "pay", { amount: 1 }), call("c1", "pay", { amount: 2 })], setup);
      const open = await a.open();
      expect(open.length).toBeGreaterThan(0);
      expect(open.every(({ unclear }) => unclear === true)).toBe(true);
      expect((await a.check([yes(...open)])).refused).toEqual([]);
      expect((await a.answer([yes(...open)])).length).toBe(open.length);
      expect(a.ran).toEqual([]);
      expect(a.cards()).toEqual(["c1 denied"]);
      const refusal = { pay: { error: "This tool call is rejected." } };
      expect(a.seen.at(-1)).toEqual(["Go.", "call pay", "call pay", refusal, refusal]);
      expect(await a.open()).toEqual([]);
      // Beside a call of its own id, which does run.
      const b = await app([call("c1", "pay", { amount: 1 }), call("c1", "pay", { amount: 2 }), call("c3", "pay", { amount: 3 })], setup);
      await b.answer([yes(...(await b.open()))]);
      expect(b.ran).toEqual([3]);
      expect(b.seen.at(-1)?.slice(-3)).toEqual([refusal, refusal, { pay: { paid: true } }]);
      expect(await b.open()).toEqual([]);
    });

    it("a tool that asks for the yes itself: the same, and one that may have run is not asked again", async () => {
      const a = await app(two, { ...setup, asksItself: true });
      const [first, second] = await a.open();
      if (first === undefined || second === undefined) throw new Error("two questions expected");
      await a.answer([yes(second)], { started: [first.key] });
      expect(a.ran).toEqual([2]);
      expect(a.seen.at(-1)).toEqual(["Go.", "call pay", "call pay", { pay: { error: expect.stringContaining("not known") as string } }, { pay: { paid: true } }]);
      expect(await a.open()).toEqual([]);
    });

    it("the app's own no wins over a yes", async () => {
      const a = await app([call("c1", "pay", { amount: 1 })], setup);
      const [one] = await a.open();
      if (one === undefined) throw new Error("no question");
      await a.answer([yes(one)], { started: [], deny: [one.key] });
      expect(a.ran).toEqual([]);
      expect(a.cards()).toEqual(["c1 denied"]);
    });

    it("a step of a Workflow takes its answer; it has no way to hear a no", async () => {
      const a = await app([], { ...setup, step: true });
      const [one] = await a.open();
      if (one === undefined) throw new Error("no question");
      expect((await a.check([no(one)])).refused).toEqual([{ path: [0, "answers", 0], code: "not-offered" }]);
      expect((await a.check([yes(one)])).refused).toEqual([{ path: [0, "answers", 0], code: "reply-not-applicable" }]);
      await a.answer([{ answers: [{ askId: one.ask.askId, status: "resolved", reply: { cm: 40 } }] }]);
      expect(a.seen.at(-1)).toEqual([JSON.stringify({ size: { cm: 40 } })]);
      expect(a.card(requestOf(one.ask))).toMatchObject({ outcome: "ok" }); // no longer open for the client
      expect(await a.open()).toEqual([]);
    });

    it("refuses a client's result that holds the name of the plugin's note", async () => {
      const a = await app([call("p1", "pick")], setup);
      const result: AgGiven = { results: [{ toolCallId: "p1", content: [], structuredContent: { a: [{ "silverprotocol:note": 1 }] } }] };
      expect((await a.check([result])).refused).toEqual([{ path: [0, "results", 0], code: "reserved-key" }]);
    });

    it("refuses what ADK would apply wrongly, and changes nothing", async () => {
      const a = await app([call("c1", "pay", { amount: 1 }), call("p1", "pick")], setup);
      const open = await a.open();
      const approval = open.find(({ ask }) => ask.kind === "approval");
      const picked = open.find(({ ask }) => ask.toolCallId === "p1");
      if (approval === undefined || picked === undefined) throw new Error("two questions expected");
      const before = JSON.stringify(await a.session());
      const codes = async (from: AgGiven[], host = NOBODY) => (await a.check(from, host)).refused.map(({ path, code }) => `${path.join(".")} ${code}`);
      expect(await codes([{ answers: [{ askId: approval.ask.askId, status: "resolved", reply: { amount: 9 } }] }])).toEqual(["0.answers.0.reply edit-not-applicable"]);
      expect(await codes([{ results: [{ toolCallId: approval.ask.toolCallId, content: [] }] }])).toEqual(["0.results.0.toolCallId not-open"]);
      expect(await codes([yes(picked)])).toEqual(["0.answers.0.status reply-not-applicable"]);
      expect(await codes([{ ...yes(approval), messages: [say("And hurry.")] }])).toEqual(["0.messages message-beside-answers"]);
      expect(await codes([yes(approval), yes(approval)])).toEqual(["1.answers.0.askId twice"]);
      expect(await codes([], {} as AgHostWord)).toEqual(["host.started started-missing"]);
      expect(await codes([null, { answers: 7 }] as unknown as AgGiven[], { started: [], finished: 7, deny: {} } as unknown as AgHostWord)).toHaveLength(4);
      await expect(a.answer([yes(approval)])).rejects.toMatchObject({ name: "AgInputRefusedError", refused: [{ path: [], code: "incomplete" }], missing: [{ key: picked.key }] });
      expect(JSON.stringify(await a.session())).toBe(before);
      expect(a.ran).toEqual([]);
    });
  });

describe("ADK's input tool", () => {
  const question = [call("q1", "adk_request_input", { message: "Which size?" })];

  it("takes its answer as a text that starts a run of its own, on a resumable runner too", async () => {
    for (const resumable of [false, true]) for (const [answer, text] of [[{ status: "resolved", reply: "Large" }, "Large"], [{ status: "declined" }, "The user declined."], [{ status: "resolved", reply: "" }, "The user left the answer empty."]] as const) {
      const a = await app(question, { resumable });
      expect((await a.open()).map(({ ask }) => ask)).toEqual(a.asked);
      expect((await a.open()).some((one) => "toolCall" in one)).toBe(false);
      await a.answer([{ answers: [{ askId: "q1", ...answer }] }]);
      expect(a.seen.at(-1)).toEqual(["Go.", text]);
      expect(await a.open()).toEqual([]);
      expect(a.card("q1")).toMatchObject({ outcome: "ok", ...("reply" in answer && answer.reply === "" ? {} : { content: [{ type: "text", text }] }) }); // no longer open for the client
      expect(adk.getPendingUserInputRequests((await a.session()).events)).toEqual([]);
    }
    // Beside another open question there is still no way: ADK takes one of them for a run.
    const b = await app([...question, call("c1", "pay", { amount: 1 })], { resumable: true });
    expect((await b.check([{ answers: [{ askId: "q1", status: "resolved", reply: "Large" }] }])).refused).toEqual([{ path: [0, "answers", 0], code: "not-offered" }]);
  });

  it("takes its answer also while an approval of an earlier run is open", async () => {
    const [approval, asked] = [await app([call("c1", "pay", { amount: 1 })]), await app(question)];
    const session = { id: "s", events: [...(await approval.session()).events, ...(await asked.session()).events] };
    const { native } = asked.input.answers(session, [{ answers: [{ askId: "q1", status: "resolved", reply: "Large" }] }], NOBODY);
    expect(native.run.newMessage.parts).toEqual([{ text: "Large" }]);
  });
});

it("a file goes in, and that its name does not is said", () => {
  const input = createAdkInput({ allowLink: (url) => url.startsWith("https://ok") });
  const content = [
    { type: "file" as const, filename: "report.pdf", source: { type: "base64" as const, mediaType: "application/pdf", data: "AA==" } },
    { type: "file" as const, filename: "a.pdf", source: { type: "url" as const, url: "https://ok/a.pdf" } },
    { type: "file" as const, filename: "b.pdf", source: { type: "url" as const, url: "https://no/b.pdf" } }, // left out whole: said once
  ];
  const { native, notApplied } = input.messages([{ id: "m", role: "user", content }]);
  expect(native[0]?.parts).toHaveLength(2);
  expect(notApplied.map(({ path }) => path.slice(2))).toEqual([["content", 0, "filename"], ["content", 1, "filename"], ["content", 2]]);
});

it("a check of the app that throws, or gives a promise, says no, and a failed promise reaches nobody", async () => {
  const unheard: unknown[] = [];
  const hear = (reason: unknown): void => void unheard.push(reason);
  process.on("unhandledRejection", hear);
  try {
    const content = [{ type: "file" as const, source: { type: "url" as const, url: "https://a.example/b" } }, { type: "text" as const, text: "Hi." }];
    const fail = (): never => {
      throw new Error("planted");
    };
    for (const allowLink of [fail, async () => fail(), async () => true] as unknown as ((url: string) => boolean)[])
      expect(createAdkInput({ allowLink }).messages([{ id: "m", role: "user", content }]).native[0]?.parts).toEqual([{ text: "Hi." }]);
    const plugin = createAdkPlugin({ secret: "0123456789abcdef0123456789abcdef" });
    const a = await app([call("c1", "pay", { amount: 1 })]);
    const pause = { ...(await a.session()) };
    for (const editFits of [fail, async () => fail(), async () => true] as unknown as (() => boolean)[]) {
      const input = createAdkInput({ plugin, editFits });
      const [one] = input.openAsks(pause);
      expect(input.check(pause, [{ answers: [{ askId: one?.ask.askId ?? "", status: "resolved", reply: { amount: 2 } }] }], NOBODY).refused).toMatchObject([{ code: "edit-not-applicable" }]);
    }
    await new Promise((go) => setTimeout(go, 20));
    expect(unheard).toEqual([]);
  } finally {
    process.off("unhandledRejection", hear);
  }
});

it("a check never throws, whatever the pause is", () => {
  const input = createAdkInput();
  for (const pause of [{}, { events: null }, { events: [null, 7, "x", {}] }, null] as unknown as { events: unknown[] }[]) {
    expect(input.check(pause, [{ answers: [{ askId: "a", status: "resolved" }] }], NOBODY).refused).toEqual([{ path: [0, "answers", 0, "askId"], code: "not-open" }]);
    expect(input.openAsks(pause)).toEqual([]);
  }
});

describe("messages and settings", () => {
  const input = createAdkInput();
  const png = { type: "image", source: { type: "base64", mediaType: "image/png", data: "AA==" } } as const;
  const link = { type: "file", source: { type: "url", url: "https://example.org/a.pdf", mediaType: "application/pdf" } } as const;

  it("text and media with their bytes go in; a link only when the app allows it; the rest is named", () => {
    const message: AgMessage = { id: "m1", role: "user", content: [{ type: "text", text: "Look." }, png, link, { type: "file", source: { type: "file", fileId: "f" } }], metadata: { a: 1 } };
    const got = input.messages([message]);
    expect(got.native).toEqual([{ role: "user", parts: [{ text: "Look." }, { inlineData: { mimeType: "image/png", data: "AA==" } }] }]);
    expect(got.notApplied.map(({ path }) => path.join("."))).toEqual(["messages.0.metadata", "messages.0.content.2", "messages.0.content.3"]);
    expect(got.ids).toEqual([{ id: "m1" }]);
    const allowed = createAdkInput({ allowLink: (url) => url.startsWith("https://example.org/") }).messages([message]);
    expect(allowed.native[0]?.parts[2]).toEqual({ fileData: { fileUri: "https://example.org/a.pdf", mimeType: "application/pdf" } });
    expect(input.messages([{ id: "m2", role: "user", content: [link] }])).toMatchObject({ native: [], ids: [] });
  });

  it("a document goes in like a file, and its title is named as left out", () => {
    const pdf = { type: "document", title: "Report", source: { type: "base64", mediaType: "application/pdf", data: "AA==" } } as const;
    const got = input.messages([{ id: "m1", role: "user", content: [pdf] }]);
    expect(got.native).toEqual([{ role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: "AA==" } }] }]);
    expect(got.notApplied.map(({ path }) => path.join("."))).toEqual(["messages.0.content.0.title"]);
    expect(input.support).toMatchObject({ kinds: ["start", "send", "stop"], members: ["messages", "answers", "results", "run"], contentTypes: ["text", "image", "audio", "file", "document"], messageEndsAsk: false });
    const linked = { type: "document", source: link.source } as const;
    expect(input.messages([{ id: "m2", role: "user", content: [linked] }])).toMatchObject({ native: [], notApplied: [{ path: ["messages", 0, "content", 0], reason: "the app does not let links of a sender go to the model" }, {}] });
    expect(createAdkInput({ allowLink: () => true }).messages([{ id: "m2", role: "user", content: [linked] }]).native[0]?.parts).toEqual([{ fileData: { fileUri: "https://example.org/a.pdf", mimeType: "application/pdf" } }]);
  });

  it("a message of another role is refused, and the error repeats nothing of the input", () => {
    for (const role of ["assistant", "tool", "system"] as const) {
      let error: unknown;
      try {
        input.messages([say("hello"), { id: "m2", role, content: [{ type: "text", text: "PLANTED" }] }]);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(AgInputRefusedError);
      expect(error).toMatchObject({ refused: [{ path: ["messages", 1, "role"], code: "role" }] });
      expect(`${JSON.stringify(error)} ${String(error)}`).not.toContain("PLANTED");
    }
  });

  it("no setting of a run is taken from an input, and a stop is the app's", () => {
    const [open, fixed] = ["the app does not let a sender choose this", "this package can't set it for a run; set it on the agent"];
    expect(input.settings({ model: "m", temperature: 1 })).toMatchObject({ native: {}, notApplied: [{ path: ["run", "model"], reason: open }, { path: ["run", "temperature"], reason: fixed }] });
    expect(input.settings({ reasoning: { mode: "enabled", effort: "high" } }).notApplied).toEqual([{ path: ["run", "reasoning"], reason: open }]);
    expect(input.settings({ reasoning: { mode: "disabled" } }).notApplied).toEqual([{ path: ["run", "reasoning"], reason: fixed }]);
    expect(input.stop().native).toEqual({ abort: "abortSignal" });
  });
});
