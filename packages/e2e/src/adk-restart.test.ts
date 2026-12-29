/** The shared table of cases for a call that had its yes when the server stopped, on ADK's own runner with a scripted model. */
import { BaseLlm, createEvent, FunctionTool, InMemorySessionService, LlmAgent, LogLevel, Runner, setLogLevel, type BaseLlmConnection, type LlmRequest, type LlmResponse } from "@google/adk";
import { type AgEvent, type AgGiven, type AgHostWord, type JsonValue, Reducer } from "@silverprotocol/core";
import { createAdkInput, createAdkNormalizer } from "@silverprotocol/google-adk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { problemsAfterANo, problemsOf, problemsWhenAskedAgain, problemsWithTwoPauses, RESTART_CASES, type RestartSceneAskedAgain, type RestartSceneWithTwoPauses, SAVED } from "./restart-cases.js";

setLogLevel(LogLevel.ERROR);

/** The yes is in ADK's session and the tool has no result: the server stopped while the tool ran. */
async function scene(resumable: boolean, withNewQuestion = false, answered: "resolved" | "declined" = "resolved"): Promise<RestartSceneWithTwoPauses & RestartSceneAskedAgain & { askId: string }> {
  let [ran, newRan, modelCalls, seen, stops] = [0, 0, 0, "", true];
  class Scripted extends BaseLlm {
    #asked = 0;
    constructor() {
      super({ model: "scripted" });
    }
    override async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
      modelCalls++;
      seen = JSON.stringify(request.contents);
      const next = this.#asked++ > 0 ? undefined : !seen.includes("functionCall") ? { id: "c1", amount: 1 } : seen.endsWith('"And another."}]}]') ? { id: "d1", amount: 2 } : undefined;
      yield { content: { role: "model", parts: [next === undefined ? { text: "Done." } : { functionCall: { id: next.id, name: "pay", args: { amount: next.amount } } }] } };
    }
    override connect(): Promise<BaseLlmConnection> {
      throw new Error("not a live model");
    }
  }
  const sessionService = new InMemorySessionService();
  const runner = () => {
    const pay = new FunctionTool({
      name: "pay",
      description: "pay",
      parameters: z.object({ amount: z.number() }),
      requireConfirmation: true,
      execute: async ({ amount }) => {
        if (amount === 1) ran++;
        else newRan++;
        if (stops) await new Promise(() => {}); // for ever
        return { paid: true };
      },
    });
    return new Runner({ appName: "app", sessionService, agent: new LlmAgent({ name: "writer", model: new Scripted(), tools: [pay] }), ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) });
  };
  const { id: sessionId } = await sessionService.createSession({ appName: "app", userId: "u" });
  const load = async () => (await sessionService.getSession({ appName: "app", userId: "u", sessionId }))!;
  const run = async (args: Pick<Parameters<Runner["runAsync"]>[0], "newMessage" | "invocationId">, report: readonly JsonValue[] = []): Promise<AgEvent[]> => {
    const n = createAdkNormalizer({ hostCompletion: true });
    const events = report.flatMap((r) => n.push(r));
    for await (const event of runner().runAsync({ userId: "u", sessionId, ...args })) events.push(...n.push(event));
    return [...events, ...n.push({ type: "__host_complete__" }), ...n.flush()];
  };
  const input = createAdkInput({ resumable });
  await run({ newMessage: { role: "user", parts: [{ text: "Go." }] } });
  const [asked] = input.openAsks(await load());
  const { native: first } = input.answers(await load(), [{ answers: [{ askId: asked!.ask.askId, status: answered }] }], { started: [] });
  if (answered === "resolved") {
    void run(first.run);
    await expect.poll(() => ran).toBe(1);
  } else await sessionService.appendEvent({ session: await load(), event: createEvent({ author: "user", invocationId: "next", content: first.run.newMessage }) }); // ADK saved the no, and the server stopped
  [ran, stops] = [0, false];
  if (withNewQuestion) await run({ newMessage: { role: "user", parts: [{ text: "And another." }] } });
  let session = await load();
  return {
    open: input.openAsks(session),
    openNow: () => input.openAsks(session),
    askId: asked!.ask.askId,
    state: () => JSON.stringify(session.events),
    stopsAgainAfter: async (given) => {
      const { native } = input.answers(await load(), given, { started: [] });
      [ran, stops] = [0, true];
      void run(native.run);
      await expect.poll(() => ran).toBe(1);
      [ran, stops] = [0, false];
      session = await load();
    },
    askAgain: async (keys) => {
      const before = [ran, modelCalls] as const;
      const { native, report } = input.askAgain(await load(), keys);
      for (const event of native.append) await sessionService.appendEvent({ session: await load(), event: createEvent(event) });
      session = await load();
      const n = createAdkNormalizer({ hostCompletion: true });
      const reader = new Reducer();
      for (const event of [...report.flatMap((r) => n.push(r)), ...n.flush()]) reader.push(event);
      const turn = reader.result().turns.at(-1);
      const outcome = turn?.outcome;
      return { turnId: turn!.turnId, asks: outcome?.type === "paused" ? outcome.asks : [], runs: ran - before[0], modelCalls: modelCalls - before[1] };
    },
    saved: { text: SAVED },
    check: (given: readonly AgGiven[], host: AgHostWord) => input.check(session, given, host),
    resume: async (given, host) => {
      // Nothing is open and nobody answers: the person writes on, and a resumable runner goes on with the run.
      if (given.length === 0 && input.openAsks(await load()).length === 0) {
        const before = ran;
        await run(resumable ? { invocationId: asked!.pause! } : { newMessage: { role: "user", parts: [{ text: "Go on." }] } });
        return { runs: ran - before, newRuns: 0, modelSaw: seen, closedAs: undefined };
      }
      const { native, report } = input.answers(await load(), given, host);
      for (const event of native.append) await sessionService.appendEvent({ session: await load(), event: createEvent(event) });
      const before = [ran, newRan] as const;
      const closed = (await run(native.run, report)).flatMap((e) => (e.type === "tool.done" && e.toolCallId === "c1" && typeof e.outcome === "string" ? [e.outcome] : []));
      session = await load();
      return { runs: ran - before[0], newRuns: newRan - before[1], modelSaw: seen, closedAs: closed.at(-1) };
    },
  };
}

describe.each([false, true])("a call of ADK that had its yes when the server stopped (resumable: %s)", (resumable) => {
  it.each(RESTART_CASES)("$title", async (one) => {
    expect(await problemsOf(one, await scene(resumable))).toEqual([]);
  });

  it("the call had not started: the person is asked again, and only the new answer counts", async () => {
    expect(await problemsWhenAskedAgain(() => scene(resumable))).toEqual([]);
  });

  it("the person had said no when the server stopped: it stays a no", async () => {
    const build = async () => {
      const one = await scene(resumable, false, "declined");
      return { scene: one, askId: one.askId };
    };
    expect(await problemsAfterANo(build)).toEqual([]);
  });

  it("the person wrote on, and that run asks too: each pause goes in as a step of its own, in either order", async () => {
    expect(await problemsWithTwoPauses(() => scene(resumable, true))).toEqual([]);
  });
});
