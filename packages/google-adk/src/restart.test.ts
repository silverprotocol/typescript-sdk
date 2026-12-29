/**
 * A server that stops while an approved tool runs, on ADK's own runner: ADK has the yes in its session and no
 * result. The model is scripted: no key, no network.
 */
import * as adk from "@google/adk";
import { ASKED_AGAIN, type AgEvent, type AgGiven, type AgHostWord, AgInputRefusedError, type AgPausedAsk, type AgPendingAsk, type JsonValue, Reducer, RESULT_UNKNOWN } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";

/** The id of ADK's own request behind a question, under which ADK takes the answer. */
const requestOf = (ask: AgPausedAsk | undefined): string => String(ask?.metadata?.["requestCallId"] ?? ask?.toolCallId ?? "");

adk.setLogLevel(adk.LogLevel.ERROR);
type Part = NonNullable<NonNullable<adk.Event["content"]>["parts"]>[number];
type Args = { readonly [k: string]: unknown };
type Word = AgHostWord<{ readonly [k: string]: JsonValue }>;

/** A pause for some calls. `stop` answers them and stops the server while a tool runs; after that, `next` is another server. */
async function app(calls: readonly { id: string; amount: number }[], { resumable = false, withPlugin = false }: { resumable?: boolean; withPlugin?: boolean } = {}) {
  const ran: Args[] = [];
  const seen: unknown[][] = [];
  let stops = false;
  const asks: { id: string; amount: number }[][] = [[...calls]]; // what the model calls, answer by answer; then a text
  class Scripted extends adk.BaseLlm {
    constructor() {
      super({ model: "scripted" });
    }
    async *generateContentAsync(request: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
      seen.push(request.contents.flatMap((c) => (c.parts ?? []).map((p) => p.text ?? p.functionCall?.args ?? p.functionResponse?.response)));
      const next = asks.shift();
      yield { content: { role: "model", parts: next !== undefined ? next.map(({ id, amount }): Part => ({ functionCall: { id, name: "pay", args: { amount } } })) : [{ text: "Done." }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const tool = new adk.FunctionTool({
    name: "pay",
    description: "pay",
    requireConfirmation: true,
    execute: async (args: unknown) => {
      ran.push(args as Args);
      if (stops) await new Promise(() => {}); // for ever
      return { paid: true };
    },
  });
  const plugin = createAdkPlugin({ secret: "0123456789abcdef0123456789abcdef" });
  const sessionService = new adk.InMemorySessionService();
  const server = () => new adk.Runner({ appName: "app", sessionService, agent: new adk.LlmAgent({ name: "writer", model: new Scripted(), tools: [tool] }), plugins: withPlugin ? [plugin] : [], ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) });
  const { id: sessionId } = await sessionService.createSession({ appName: "app", userId: "u" });
  const session = async () => {
    const found = await sessionService.getSession({ appName: "app", userId: "u", sessionId });
    if (found === undefined) throw new Error("no session");
    return found;
  };
  const input = createAdkInput({ resumable, ...(withPlugin ? { plugin, editFits: () => true } : {}) });
  const reader = new Reducer();
  const run = async (args: { newMessage: { role: string; parts: Part[] }; invocationId?: string }, report: readonly JsonValue[] = []): Promise<void> => {
    const n = createAdkNormalizer({ hostCompletion: true });
    const events: AgEvent[] = report.flatMap((r) => n.push(r));
    for await (const native of server().runAsync({ userId: "u", sessionId, ...args })) events.push(...n.push(native));
    for (const e of [...events, ...n.push({ type: "__host_complete__" }), ...n.flush()]) reader.push(e);
  };
  await run({ newMessage: { role: "user", parts: [{ text: "Go." }] } });
  return {
    ran, seen, session, input, run, asks,
    /** What the converter reports without a run, through the package's normalizer to the client. */
    tell: (report: readonly JsonValue[]): AgEvent[] => {
      const n = createAdkNormalizer({ hostCompletion: true });
      const events = [...report.flatMap((r) => n.push(r)), ...n.flush()];
      for (const e of events) reader.push(e);
      return events;
    },
    /** The app writes an event into ADK's session. */
    put: async (event: Partial<adk.Event>): Promise<void> => void (await sessionService.appendEvent({ session: await session(), event: adk.createEvent(event) })),
    open: async () => input.openAsks(await session()),
    stop: async (given: AgGiven[]): Promise<void> => {
      const { native } = input.answers(await session(), given, { started: [] });
      stops = true;
      const before = ran.length;
      void run(native.run).catch(() => {});
      await expect.poll(() => ran.length).toBeGreaterThan(before);
      stops = false;
    },
    next: async (given: AgGiven[], host: Word): Promise<void> => {
      const { native, report } = input.answers(await session(), given, host);
      for (const event of native.append) await sessionService.appendEvent({ session: await session(), event: adk.createEvent(event) });
      await run(native.run, report);
    },
    /** What an app can do on a resumable runner after a restart. */
    goOn: async (key: string): Promise<void> => {
      for await (const _ of server().runAsync({ userId: "u", sessionId, invocationId: (JSON.parse(key) as string[])[0] ?? "" }));
    },
    cards: () => {
      expect(reader.needsResync).toBe(false);
      return reader.result().messages.flatMap((m) => m.content).flatMap((b) => (b.type === "tool-result" ? [`${b.toolCallId} ${b.outcome ?? "none"}`] : [])).sort();
    },
  };
}
const yes = (...asks: readonly AgPendingAsk[]): AgGiven => ({ answers: asks.map(({ ask }) => ({ askId: ask.askId, status: "resolved" })) });
const NONE: Word = { started: [] };
const AgPaused = (outcome: unknown): readonly AgPausedAsk[] => (typeof outcome === "object" && outcome !== null ? (Reflect.get(outcome, "asks") as readonly AgPausedAsk[]) : []);
const NOT_KNOWN = { error: expect.stringContaining("not known") as string };

for (const resumable of [false, true])
  describe(`a server that stopped while an approved tool ran, ${resumable ? "a resumable" : "an ordinary"} runner`, () => {
    it("the call stays open under its key, marked, until the app says what became of it, and never runs again", async () => {
      for (const [word, model, card] of [["started", NOT_KNOWN, "error"], ["finished", { paid: 7 }, "ok"], ["deny", NOT_KNOWN, "error"]] as const) {
        const a = await app([{ id: "c1", amount: 1 }], { resumable });
        const asked = await a.open();
        await a.stop([yes(...asked)]);
        const left = await a.open();
        expect(left).toEqual(asked.map((one) => ({ ...one, mayHaveRun: true })));
        const key = left[0]?.key ?? "";
        await a.next([], word === "finished" ? { started: [], finished: [{ key, outcome: { paid: 7 } }] } : word === "deny" ? { started: [], deny: [key] } : { started: [key] });
        expect(a.ran, word).toEqual([{ amount: 1 }]);
        expect(a.seen.at(-1), word).toEqual(["Go.", { amount: 1 }, model]);
        expect(a.cards(), word).toEqual([`c1 ${card}`]);
        expect(await a.open(), word).toEqual([]);
        // Nor later, in a new run or in one that goes on with the invocation.
        await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
        if (resumable) await a.goOn(asked[0]?.key ?? "");
        expect(a.ran, word).toHaveLength(1);
      }
    });

    it("nothing that a sender says settles it, and without the app's word the set is incomplete", async () => {
      const a = await app([{ id: "c1", amount: 1 }], { resumable });
      const [asked] = await a.open();
      if (asked === undefined) throw new Error("a question expected");
      await a.stop([yes(asked)]);
      const session = await a.session();
      for (const given of [yes(asked), { answers: [{ askId: asked.ask.askId, status: "declined" }] }, { answers: [{ askId: asked.ask.askId, status: "resolved", reply: { amount: 9 } }] }] as AgGiven[]) {
        expect(a.input.check(session, [given], NONE)).toMatchObject({ refused: [{ path: [0, "answers", 0, "askId"], code: "not-open" }], missing: [{ key: asked.key }] });
        expect(() => a.input.answers(session, [given], NONE)).toThrow();
      }
      expect(a.input.check(session, [{ results: [{ toolCallId: "c1", content: [] }] }], NONE)).toMatchObject({ refused: [{ code: "not-open" }], missing: [{ key: asked.key }] });
      expect(() => a.input.answers(session, [], NONE)).toThrow("incomplete");
      expect(a.ran).toHaveLength(1);
    });

    it("two calls that ran at once: each needs a word, and the model reads a result for each", async () => {
      const a = await app([{ id: "c1", amount: 1 }, { id: "c2", amount: 2 }], { resumable });
      await a.stop([yes(...(await a.open()))]);
      const [first, second] = await a.open();
      expect(a.input.check(await a.session(), [], { started: [first?.key ?? ""] }).missing.map(({ key }) => key)).toEqual([second?.key]);
      await a.next([], { started: [first?.key ?? ""], finished: [{ key: second?.key ?? "", outcome: { paid: true } }] });
      expect(a.seen.at(-1)).toEqual(["Go.", { amount: 1 }, { amount: 2 }, NOT_KNOWN, { paid: true }]);
      expect(a.cards()).toEqual(["c1 error", "c2 ok"]);
      expect(a.ran.length).toBeLessThanOrEqual(2);
    });

    it("a no beside it, that ADK had not passed on yet: the model hears of it with the app's word", async () => {
      const a = await app([{ id: "c1", amount: 1 }, { id: "c2", amount: 2 }], { resumable });
      const [first, second] = await a.open();
      if (first === undefined) throw new Error("a question expected");
      await a.stop([yes(first), { answers: [{ askId: second?.ask.askId, status: "declined" }] }]);
      expect((await a.open()).map(({ key }) => key)).toEqual([first.key]);
      await a.next([], { started: [first.key] });
      expect(a.ran).toEqual([{ amount: 1 }]);
      expect(a.seen.at(-1)).toHaveLength(5);
      expect(a.seen.at(-1)).toEqual(expect.arrayContaining([NOT_KNOWN, { error: "This tool call is rejected." }]));
      expect(a.cards()).toEqual(["c1 error", "c2 denied"]);
      expect(await a.open()).toEqual([]);
    });

    it("also when the user has written since, and with arguments that a person changed", async () => {
      const a = await app([{ id: "c1", amount: 1 }], { resumable, withPlugin: true });
      const [asked] = await a.open();
      await a.stop([{ answers: [{ askId: asked?.ask.askId, status: "resolved", reply: { amount: 5 } }] } as AgGiven]);
      expect(a.ran).toEqual([{ amount: 5 }]);
      await a.run({ newMessage: { role: "user", parts: [{ text: "Hello?" }] } });
      expect(await a.open()).toMatchObject([{ key: asked?.key, mayHaveRun: true }]);
      await a.next([], { started: [asked?.key ?? ""] });
      expect(a.ran).toEqual([{ amount: 5 }]);
      expect(a.seen.at(-1)).toContainEqual(NOT_KNOWN);
      expect(await a.open()).toEqual([]);
    });

    describe("the user wrote on, and the next run asks about another call: each run gets a step of its own", () => {
      const both = async () => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable });
        await a.stop([yes(...(await a.open()))]);
        a.asks.push([{ id: "d1", amount: 2 }]);
        await a.run({ newMessage: { role: "user", parts: [{ text: "And another." }] } });
        const [old, later, ...more] = await a.open();
        if (old === undefined || later === undefined || more.length > 0) throw new Error("two questions expected");
        a.ran.length = 0;
        return { a, old, later };
      };
      const lastResults = (seen: readonly unknown[] | undefined) => seen?.filter((p) => typeof p === "object" && p !== null && ("paid" in p || "error" in p));
      const words: readonly [string, (key: string) => Word, unknown, number][] = [
        ["started", (key) => ({ started: [key] }), NOT_KNOWN, 0],
        ["finished", (key) => ({ started: [], finished: [{ key, outcome: { paid: 7 } }] }), { paid: 7 }, 0],
      ];

      it.each(words.flatMap(([word, say, reads, runs]) => ([["old", word, say, reads, runs], ["new", word, say, reads, runs]] as const)))("the %s one first, and the word is %s: the model reads one result at each call", async (order, _, say, reads, runs) => {
        const { a, old, later } = await both();
        expect([old.mayHaveRun, later.mayHaveRun, old.pause === later.pause]).toEqual([true, undefined, false]);
        const settleOld = async () => a.next([], say(old.key));
        const answerNew = async () => a.next([yes(later)], NONE);
        if (order === "old") {
          await settleOld();
          expect(a.ran).toHaveLength(runs);
          expect((await a.open()).map(({ key }) => key)).toEqual([later.key]);
          await answerNew();
        } else {
          await answerNew();
          expect(a.ran).toEqual([{ amount: 2 }]);
          expect((await a.open()).map(({ key, mayHaveRun }) => [key, mayHaveRun])).toEqual([[old.key, true]]);
          expect(a.input.check(await a.session(), [yes(old)], NONE).refused.map(({ code }) => code)).toEqual(["not-open"]);
          await settleOld();
        }
        expect(a.ran).toHaveLength(runs + 1);
        expect(await a.open()).toEqual([]);
        await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
        expect(lastResults(a.seen.at(-1))).toEqual([reads, { paid: true }]);
      });

      it("one step for both is refused, and a check says what each still needs", async () => {
        const { a, old, later } = await both();
        const session = await a.session();
        expect(() => a.input.answers(session, [yes(later)], { started: [old.key] })).toThrow("two-pauses");
        const check = a.input.check(session, [yes(later)], NONE);
        expect([check.missing, check.waiting, check.refused].map((list) => list?.length)).toEqual([1, 0, 0]);
        expect(a.input.check(session, [], NONE).waiting).toHaveLength(2);
        expect(() => a.input.answers(session, [], NONE)).toThrow("incomplete");
      });

      it("a no that ADK had not passed on goes with its own run", async () => {
        const a = await app([{ id: "c1", amount: 1 }, { id: "c2", amount: 2 }], { resumable });
        const [first, second] = await a.open();
        if (first === undefined) throw new Error("a question expected");
        await a.stop([yes(first), { answers: [{ askId: second?.ask.askId, status: "declined" }] }]);
        a.asks.push([{ id: "d1", amount: 3 }]);
        await a.run({ newMessage: { role: "user", parts: [{ text: "And another." }] } });
        const [old, later] = await a.open();
        if (old === undefined || later === undefined) throw new Error("two questions expected");
        const session = await a.session();
        expect(a.input.answers(session, [yes(later)], NONE).report).toEqual([]);
        expect(a.input.answers(session, [], { started: [old.key] }).report).toHaveLength(2);
      });

      it("questions with one id in each of two runs: every run gets its no in a step of its own", async () => {
        const pair = [{ id: "same", amount: 1 }, { id: "same", amount: 2 }];
        const a = await app(pair, { resumable });
        a.asks.push(structuredClone(pair));
        await a.run({ newMessage: { role: "user", parts: [{ text: "Again." }] } });
        const open = await a.open();
        const runs = [...new Set(open.map(({ pause }) => pause))];
        expect([open.length, runs.length]).toEqual([2, 2]);
        const { native } = a.input.answers(await a.session(), [], NONE);
        expect(new Set(native.append.map(({ invocationId }) => invocationId))).toEqual(new Set([runs[0]]));
        await a.next([], NONE);
        expect(new Set((await a.open()).map(({ pause }) => pause))).toEqual(new Set([runs[1]]));
        await a.next([], NONE);
        expect(await a.open()).toEqual([]);
        expect(a.ran).toEqual([]);
      });

      it("a resumed run is the one that the answered question belongs to", async () => {
        const { a, old, later } = await both();
        const session = await a.session();
        for (const [step, one] of [[a.input.answers(session, [], { started: [old.key] }), old], [a.input.answers(session, [yes(later)], NONE), later]] as const) {
          expect(step.native.run.invocationId).toBe(resumable ? one.pause : undefined);
          expect(step.native.append.map(({ invocationId }) => invocationId)).toEqual(one === old ? [old.pause] : []);
        }
      });
    });

    describe("with the plugin, a yes to a closed question runs nothing, also when it goes straight to ADK", () => {
      const answer = (confirmed: boolean, ...ids: string[]) => ({ newMessage: { role: "user", parts: ids.map((id): Part => ({ functionResponse: { id, name: "adk_request_confirmation", response: { confirmed } } })) } });
      /** The server stopped, closed the old question with a no and put a new one for the same call beside it. */
      const askedAgain = async (edited?: Args) => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable, withPlugin: true });
        const [asked] = await a.open();
        const old = requestOf(asked?.ask);
        if (asked === undefined || old === undefined) throw new Error("a question expected");
        const given = edited === undefined ? yes(asked) : ({ answers: [{ askId: asked.ask.askId, status: "resolved", reply: edited }] } as AgGiven);
        await a.stop([given]);
        a.ran.length = 0;
        const question = (await a.session()).events.find((e) => e.content?.parts?.some((p) => p.functionCall?.id === old));
        const part = structuredClone(question?.content?.parts?.find((p) => p.functionCall?.id === old));
        if (part?.functionCall === undefined) throw new Error("ADK's question expected");
        part.functionCall.id = "again";
        const invocationId = asked.pause ?? "";
        const oldYes = (await a.session()).events.flatMap((e) => e.content?.parts ?? []).find((p) => p.functionResponse?.id === old);
        await a.put({ invocationId, author: "user", ...{ content: answer(false, old).newMessage } });
        await a.put({ invocationId, author: "writer", content: { role: "user", parts: [part] }, longRunningToolIds: ["again"] });
        return { a, old, sendOld: () => a.run({ newMessage: { role: "user", parts: oldYes === undefined ? [] : [structuredClone(oldYes)] } }) };
      };

      it.each([["the plain yes", undefined], ["one with changed arguments", { amount: 5 }]] as const)("%s: refused with an error, and the new yes runs the call once", async (_, edited) => {
        const { a, old, sendOld } = await askedAgain(edited);
        for (let i = 0; i < 2; i++) {
          const error = await sendOld().then(() => "", (e: Error) => e.message);
          expect(error).toContain(old); // which question, and nothing of the call
          expect(error).not.toMatch(/amount|pay\b/);
        }
        expect(a.ran).toEqual([]);
        await a.run(answer(true, "again"));
        expect(a.ran).toEqual([{ amount: 1 }]);
        await sendOld();
        expect(a.ran).toHaveLength(1);
      });

      it("a person's no to the new question after an old yes: a plain no, and no error", async () => {
        const { a, sendOld } = await askedAgain();
        await sendOld().catch(() => {});
        await a.run(answer(false, "again"));
        expect(a.ran).toEqual([]);
        expect(a.seen.at(-1)).toContainEqual({ error: "This tool call is rejected." });
      });

      it("both in one message: the new one counts, once", async () => {
        const { a, old } = await askedAgain();
        await a.run(answer(true, old, "again"));
        expect(a.ran).toEqual([{ amount: 1 }]);
      });

      it("a person's own no, and a yes to the same question after it: nothing runs", async () => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable, withPlugin: true });
        const [asked] = await a.open();
        await a.run(answer(false, requestOf(asked?.ask)));
        await a.run(answer(true, requestOf(asked?.ask))).catch(() => {});
        expect(a.ran).toEqual([]);
      });
    });

    describe("ADK itself takes no old yes any more once the app has settled the call", () => {
      const oldYes = (one: AgPendingAsk) => ({ newMessage: { role: "user", parts: [{ functionResponse: { id: requestOf(one.ask), name: "adk_request_confirmation", response: { confirmed: true } } }] } });
      const settle = async (host: (key: string) => Word) => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable });
        const [asked] = await a.open();
        if (asked === undefined) throw new Error("a question expected");
        await a.stop([yes(asked)]);
        a.ran.length = 0;
        await a.next([], host(asked.key));
        return { a, asked };
      };
      const words: readonly [string, (key: string) => Word, unknown][] = [
        ["not known", (key) => ({ started: [key] }), NOT_KNOWN],
        ["a saved result", (key) => ({ started: [], finished: [{ key, outcome: { paid: 7 } }] }), { paid: 7 }],
      ];

      it.each(words)("%s: the old yes, given to ADK past the converter, runs nothing, nor does a resume or a later message", async (_, host, reads) => {
        const { a, asked } = await settle(host);
        await a.run(oldYes(asked));
        if (resumable) await a.goOn(asked.key);
        await a.run({ newMessage: { role: "user", parts: [{ text: "Thanks." }] } });
        await a.run(oldYes(asked));
        expect(a.ran).toEqual([]);
        expect(await a.open()).toEqual([]);
        for (const seen of a.seen.slice(1)) {
          expect(seen.filter((p) => typeof p === "object" && p !== null && ("error" in p || "paid" in p))).toEqual([reads]); // once, and no refusal
          expect(JSON.stringify(seen)).not.toMatch(/reject|declin|denied|not by a person/i);
        }
      });

      it("which results end a call: not ADK's own first one, that it waits, and not one in the user's name, after which ADK takes the yes again", async () => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable });
        const [asked] = await a.open();
        if (asked === undefined) throw new Error("a question expected");
        const { id, events } = await a.session();
        const said = (author: string, name: string, forId: string, response: Args, actions = {}) => adk.createEvent({ author, invocationId: asked.pause ?? "", content: { role: "user", parts: [{ functionResponse: { id: forId, name, response } }] }, ...actions });
        const theYes = () => said("user", "adk_request_confirmation", requestOf(asked.ask), { confirmed: true });
        const openAfter = (...more: adk.Event[]) => a.input.openAsks({ id, events: [...events, ...more] }).map(({ mayHaveRun }) => mayHaveRun);
        const waits = "This tool call requires confirmation, please approve or reject.";
        expect(openAfter(said("writer", "pay", "c1", { error: waits }), theYes())).toEqual([true]);
        expect(openAfter(said("writer", "pay", "c1", { waiting: true }, { actions: adk.createEventActions({ requestedToolConfirmations: { c1: new adk.ToolConfirmation({ confirmed: false }) } }) }), theYes())).toEqual([true]);
        expect(openAfter(theYes(), said("user", "pay", "c1", { paid: true }), theYes())).toEqual([true]);
        expect(openAfter(theYes(), said("writer", "pay", "c1", { paid: true }), theYes())).toEqual([]);
      });

      it("a later question for the same tool is asked as usual, and its yes runs it", async () => {
        const { a } = await settle((key) => ({ started: [key] }));
        a.asks.push([{ id: "c2", amount: 2 }]);
        await a.run({ newMessage: { role: "user", parts: [{ text: "Again, please." }] } });
        const [again, ...more] = await a.open();
        expect([again?.ask.kind, again?.mayHaveRun, more.length]).toEqual(["approval", undefined, 0]);
        await a.next([yes(...(again !== undefined ? [again] : []))], NONE);
        expect(a.ran).toEqual([{ amount: 2 }]);
      });

      it("ADK's session says that no person wrote the no, and the client hears of none", async () => {
        const { a } = await settle((key) => ({ started: [key] }));
        const nos = (await a.session()).events.flatMap((e) => e.content?.parts ?? []).flatMap((p) => (p.functionResponse?.response?.["confirmed"] === false ? [p.functionResponse.response] : []));
        expect(nos).toEqual([{ confirmed: false, hint: "Written by the server, not by a person. The call had its yes, and the app has said what became of it: see its result." }]);
        expect(a.cards()).toEqual(["c1 error"]);
      });
    });

    describe("the app knows that the call had not started: the person is asked again", () => {
      const again = async (calls = [{ id: "c1", amount: 1 }], options: { withPlugin?: boolean } = {}) => {
        const a = await app(calls, { resumable, ...options });
        const [asked] = await a.open();
        if (asked === undefined) throw new Error("a question expected");
        await a.stop([yes(...(await a.open()))]);
        a.ran.length = 0; // as if the server had stopped just before
        const marked = await a.open();
        return { a, old: marked[0]!, marked };
      };
      const ask = async (a: Awaited<ReturnType<typeof app>>, ...keys: string[]) => {
        const { native, report } = a.input.askAgain(await a.session(), keys);
        for (const event of native.append) await a.put(event);
        return { native, events: a.tell(report) };
      };
      const oldYes = (one: AgPendingAsk) => ({ newMessage: { role: "user", parts: [{ functionResponse: { id: requestOf(one.ask), name: "adk_request_confirmation", response: { confirmed: true } } }] } });

      it("the old question had no words: the new one names the tool", async () => {
        const { a, old } = await again();
        const session = JSON.parse(JSON.stringify(await a.session()).replaceAll(JSON.stringify(old.ask.message), '""')) as Awaited<ReturnType<typeof a.session>>;
        const { native, report } = a.input.askAgain(session, [old.key]);
        expect(JSON.stringify(native.append[0])).toContain(`${ASKED_AGAIN} Do you want pay to run now?`);
        expect(JSON.stringify(a.tell(report))).toContain(`"message":"${ASKED_AGAIN} Do you want pay to run now?"`);
      });

      it("the client gets the new question, whose message says first why it comes and then what it asks, and ADK's session says who closed the old one", async () => {
        const { a, old } = await again();
        const { events, native } = await ask(a, old.key);
        const [now, ...more] = await a.open();
        expect(more).toEqual([]);
        expect(now?.ask).toMatchObject({ kind: "approval", message: `${ASKED_AGAIN} Do you want pay to run now?`, toolCallId: old.ask.toolCallId, metadata: { ...old.ask.metadata, requestCallId: expect.not.stringMatching(requestOf(old.ask)) } });
        expect([old.ask.reason, now?.ask.reason]).toEqual([undefined, undefined]);
        expect([now?.mayHaveRun, now?.pause === old.pause, now?.key === old.key]).toEqual([undefined, true, false]);
        expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [now?.ask] } });
        expect(native.append[1]).toMatchObject({ author: "user", content: { parts: [{ functionResponse: { id: requestOf(old.ask), response: { confirmed: false, hint: expect.stringContaining("not by a person") as string } } }] } });
        expect(JSON.stringify(events)).not.toMatch(/not by a person|declin|denied|is rejected/);
      });

      it("a yes runs it once, a no refuses it, and until then the model hears nothing", async () => {
        for (const [status, ran, reads] of [["resolved", 1, { paid: true }], ["declined", 0, { error: "This tool call is rejected." }]] as const) {
          const { a, old } = await again();
          const asked = a.seen.length;
          await ask(a, old.key);
          expect(a.seen).toHaveLength(asked);
          await a.run({ newMessage: { role: "user", parts: [{ text: "Well?" }] } });
          expect(JSON.stringify(a.seen.at(-1))).not.toMatch(/reject|declin|not known|error/);
          const [now] = await a.open();
          await a.next([{ answers: [{ askId: now?.ask.askId, status }] } as AgGiven], NONE);
          expect(a.ran).toHaveLength(ran);
          expect(a.seen.at(-1)).toContainEqual(reads);
          expect(await a.open()).toEqual([]);
        }
      });

      it("the old yes runs nothing through the converter, by a resume, or by the plugin; the new one still counts", async () => {
        const { a, old } = await again(undefined, { withPlugin: true });
        await ask(a, old.key);
        const session = await a.session();
        expect(a.input.check(session, [yes(old)], NONE).refused.map(({ code }) => code)).toEqual(["not-open"]);
        await expect(a.run(oldYes(old))).rejects.toThrow(requestOf(old.ask));
        const [now, ...more] = await a.open();
        expect([now?.mayHaveRun, more.length]).toEqual([undefined, 0]);
        await a.next([yes(now!)], NONE);
        expect(a.ran).toEqual([{ amount: 1 }]);
        if (!resumable) return;
        const b = await again();
        await ask(b.a, b.old.key);
        await b.a.goOn(b.old.key).catch(() => {});
        expect(b.a.ran).toEqual([]);
      });

      it("without the plugin, an old yes given straight to ADK is a call that may have run: the new question waits until the app has settled that", async () => {
        const { a, old } = await again();
        await ask(a, old.key);
        const session = await a.session();
        session.events.push(adk.createEvent({ author: "user", invocationId: "next", content: oldYes(old).newMessage }));
        expect(a.input.openAsks(session).map(({ mayHaveRun }) => mayHaveRun)).toEqual([true]);
        expect(a.input.check(session, [{ answers: [{ askId: (await a.open())[0]?.ask.askId, status: "resolved" }] } as AgGiven], NONE).refused.map(({ code }) => code)).toEqual(["not-open"]);
      });

      it("the server stops between the two events: the call stays marked, and is asked again", async () => {
        const { a, old } = await again();
        const [first] = a.input.askAgain(await a.session(), [old.key]).native.append;
        await a.put(first!);
        expect((await a.open()).map(({ key, mayHaveRun }) => [key, mayHaveRun])).toEqual([[old.key, true]]);
        await ask(a, old.key);
        const [now, ...more] = await a.open();
        expect([now?.mayHaveRun, more.length]).toEqual([undefined, 0]);
        await a.next([yes(now!)], NONE);
        expect(a.ran).toEqual([{ amount: 1 }]);
        expect(await a.open()).toEqual([]);
      });

      it("the server stops between the two events, and the app settles the call: the new question, which nobody saw, is not open", async () => {
        for (const word of [(key: string): Word => ({ started: [key] }), (key: string): Word => ({ started: [], finished: [{ key, outcome: { paid: 7 } }] })]) {
          const { a, old } = await again();
          await a.put(a.input.askAgain(await a.session(), [old.key]).native.append[0]!);
          await a.next([], word(old.key));
          expect(await a.open()).toEqual([]);
          expect(a.ran).toEqual([]);
        }
      });

      it("two servers ask again at the same moment: only the newest question is open, and the other's yes finds nothing", async () => {
        const { a, old } = await again();
        const before = await a.session();
        const [one, two] = [a.input.askAgain(before, [old.key]), a.input.askAgain(before, [old.key])];
        for (const event of [...one.native.append, ...two.native.append]) await a.put(event);
        const [now, ...more] = await a.open();
        expect(more).toEqual([]);
        const ids = [one, two].map(({ native }) => native.append.flatMap((e) => ("longRunningToolIds" in e ? e.longRunningToolIds : []))[0]);
        expect(requestOf(now?.ask)).toBe(ids[1]);
        expect(a.input.check(await a.session(), [{ answers: [{ askId: `approval_${ids[0]}`, status: "resolved" }] }], NONE).refused.map(({ code }) => code)).toEqual(["not-open"]);
        await a.next([yes(now!)], NONE);
        expect(a.ran).toEqual([{ amount: 1 }]);
        expect(await a.open()).toEqual([]);
      });

      it("one of two calls of a pause: the other keeps its place, and the pause waits for both", async () => {
        const { a, marked } = await again([{ id: "c1", amount: 1 }, { id: "c2", amount: 2 }]);
        expect(marked).toHaveLength(2);
        await ask(a, marked[1]!.key);
        const open = await a.open();
        expect(open.map(({ mayHaveRun }) => mayHaveRun)).toEqual([true, undefined]);
        expect(a.input.check(await a.session(), [yes(open[1]!)], NONE).waiting?.map(({ key }) => key)).toEqual([marked[0]!.key]);
        await a.next([yes(open[1]!)], { started: [marked[0]!.key] });
        expect(a.ran).toEqual([{ amount: 2 }]);
        expect(a.seen.at(-1)).toEqual(expect.arrayContaining([NOT_KNOWN, { paid: true }]));
        expect(await a.open()).toEqual([]);
      });

      it("two calls in one go, one of them asked again before and never shown: only the other's events are written, and the client gets both", async () => {
        const { a, marked } = await again([{ id: "c1", amount: 1 }, { id: "c2", amount: 2 }]);
        await ask(a, marked[0]!.key);
        const saved = (await a.open()).find(({ mayHaveRun }) => mayHaveRun === undefined)!;
        const { native, report } = a.input.askAgain(await a.session(), [saved.key, marked[1]!.key]);
        expect(native.append).toHaveLength(2);
        expect(JSON.stringify(native.append)).not.toMatch(/"c1"/);
        for (const event of native.append) await a.put(event);
        const end = a.tell(report).at(-1);
        const open = await a.open();
        expect(open).toHaveLength(2);
        expect(end).toMatchObject({ type: "turn.done", outcome: { type: "paused" } });
        expect(end?.type === "turn.done" && AgPaused(end.outcome).map(({ askId }) => askId).sort()).toEqual(open.map(({ ask: { askId } }) => askId).sort());
        await a.next([yes(...open)], NONE);
        expect(a.ran).toHaveLength(2);
      });

      it("two calls with one id are not asked again: ADK could not tell which of them is meant", async () => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable });
        const { id, events } = await a.session();
        const [asked] = await a.open();
        const theCall = events.find((e) => e.content?.parts?.some((p) => p.functionCall?.name === "pay"))!;
        const theYes = adk.createEvent({ author: "user", invocationId: "next", content: oldYes(asked!).newMessage });
        const twice = { id, events: [adk.createEvent({ ...theCall, id: "other" }), ...events, theYes] };
        const [marked] = a.input.openAsks(twice);
        expect(marked?.mayHaveRun).toBe(true);
        expect(() => a.input.askAgain(twice, [marked!.key])).toThrow("not-offered");
      });

      it("ADK asked more than once for the call, on a branch: one new question on that branch, and each old one is closed", async () => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable });
        const { id, events } = await a.session();
        const [asked] = await a.open();
        const at = events.findIndex((e) => e.content?.parts?.some((p) => p.functionCall?.name === "adk_request_confirmation"));
        const question = { ...events[at]!, branch: "both.writer", isolationScope: "scope" };
        const repeat = structuredClone(question);
        repeat.id = "repeat";
        repeat.content!.parts![0]!.functionCall!.id = "second";
        const yeses = adk.createEvent({ author: "user", invocationId: "next", content: { role: "user", parts: [...oldYes(asked!).newMessage.parts, { functionResponse: { id: "second", name: "adk_request_confirmation", response: { confirmed: true } } }] } });
        const session = { id, events: [...events.slice(0, at), question, repeat, ...events.slice(at + 1), yeses] };
        const keys = a.input.openAsks(session).map(({ key }) => key);
        expect(keys).toHaveLength(2);
        for (const named of [keys, keys.slice(0, 1)]) {
          const { native, report } = a.input.askAgain(session, named);
          expect([native.append.length, report.length]).toEqual([2, 1]);
          expect(native.append[1]!.content.parts).toHaveLength(2);
          expect(native.append[0]).toMatchObject({ branch: "both.writer", isolationScope: "scope", author: "writer" });
          expect(a.input.openAsks({ id, events: [...session.events, ...native.append.map((e) => adk.createEvent(e))] }).map(({ mayHaveRun }) => mayHaveRun)).toEqual([undefined]);
        }
      });

      it("it can stop again: the new yes is then one that may have run, and the person can be asked once more", async () => {
        const { a, old } = await again();
        await ask(a, old.key);
        await a.stop([yes(...(await a.open()))]);
        a.ran.length = 0;
        const [second, ...more] = await a.open();
        expect([second?.mayHaveRun, more.length]).toEqual([true, 0]);
        await ask(a, second!.key);
        const [third, ...others] = await a.open();
        expect([third?.mayHaveRun, others.length, third?.ask.message]).toEqual([undefined, 0, `${ASKED_AGAIN} Do you want pay to run now?`]);
        await a.next([yes(third!)], NONE);
        expect(a.ran).toEqual([{ amount: 1 }]);
      });

      it("refused: calls that share an id, a question nobody answered, and an unknown key", async () => {
        const a = await app([{ id: "c1", amount: 1 }], { resumable });
        const [plain] = await a.open();
        const codes = async (...keys: string[]) => {
          try {
            a.input.askAgain(await a.session(), keys);
            return [];
          } catch (error) {
            return error instanceof AgInputRefusedError ? error.refused.map(({ code }) => code) : [String(error)];
          }
        };
        expect([await codes(plain?.key ?? ""), await codes("x"), await codes()]).toEqual([["reply-not-applicable"], ["not-open"], ["incomplete"]]);
      });
    });

    it("the client hears only that it is not known; the model is told what to do", async () => {
      const a = await app([{ id: "c1", amount: 1 }], { resumable });
      const [asked] = await a.open();
      if (asked === undefined) throw new Error("a question expected");
      await a.stop([yes(asked)]);
      const { report } = a.input.answers(await a.session(), [], { started: [asked.key] });
      const events = createAdkNormalizer({}).push({ ...(report[0] as object), invocationId: "i" });
      expect(events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "error", errorText: RESULT_UNKNOWN });
    });

    it("a call that has its result, or got a no, is not open", async () => {
      const a = await app([{ id: "c1", amount: 1 }, { id: "c2", amount: 2 }], { resumable });
      const [first, second] = await a.open();
      await a.next([yes(...(first !== undefined ? [first] : [])), { answers: [{ askId: second?.ask.askId, status: "declined" }] }], NONE);
      expect(await a.open()).toEqual([]);
    });

    it("the app's no to calls that share an id: neither runs, and ADK does not throw", async () => {
      const a = await app([{ id: "c1", amount: 1 }, { id: "c1", amount: 2 }], { resumable });
      await a.next([], { started: [], deny: (await a.open()).map(({ key }) => key) });
      expect(a.ran).toEqual([]);
      expect(a.seen.at(-1)?.slice(3)).toEqual([{ error: "This tool call is rejected." }, { error: "This tool call is rejected." }]);
    });
  });
