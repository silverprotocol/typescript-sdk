/** The shared cases of a call that had its yes when the server stopped (restart-cases.ts), with the real AI SDK. */
import { type LanguageModel, type ModelMessage, stepCountIs, streamText, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { AgPausedAsk, JsonValue } from "@silverprotocol/core";
import { createVercelInput, createVercelNormalizer } from "@silverprotocol/vercel-ai";
import { problemsAfterANo, problemsAfterTheResult, problemsOf, problemsWhenAskedAgain, problemsWithNewQuestion, RESTART_CASES, RESTART_CASES_WITH_NEW_QUESTION, type RestartScene, type RestartSceneAfterTheResult, type RestartSceneAskedAgain, type RestartSceneWithNewQuestion, SAVED } from "./restart-cases.js";

type Part = { type: string; [k: string]: unknown };
const finish = (unified: string): Part => ({ type: "finish", finishReason: { unified, raw: unified }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } });
const input = createVercelInput();

/** `stopAtResult`: the server stops right after our stream has shown the call's result, and nothing more is saved. */
async function run(messages: ModelMessage[], reply: Part[], report: readonly JsonValue[] = [], stopAtResult = false, secret?: string): Promise<{ runs: number; newRuns: number; prompt: string; stored: ModelMessage[]; closedAs: string | undefined; shown: string }> {
  let runs = 0;
  let newRuns = 0;
  let prompt = "";
  const doStream = async (options: { prompt: unknown }) => {
    prompt = JSON.stringify(options.prompt);
    return { stream: new ReadableStream({ start(c) { for (const p of [{ type: "stream-start", warnings: [] }, ...reply]) c.enqueue(p); c.close(); } }) };
  };
  const model = { specificationVersion: "v3", provider: "scripted", modelId: "scripted", supportedUrls: {}, doStream } as unknown as LanguageModel;
  const pay = tool({ inputSchema: z.object({}), needsApproval: true, execute: async (_, { toolCallId }) => (toolCallId === "c" ? `run ${++runs}` : `new run ${++newRuns}`) });
  const result = streamText({ model, messages, tools: { pay }, stopWhen: stepCountIs(1), onError() {}, ...(secret !== undefined ? { experimental_toolApprovalSecret: secret } : {}) });
  const n = createVercelNormalizer();
  const events = report.flatMap((r) => n.push(r as never));
  const done = () => events.filter((e) => e.type === "tool.done" && e.toolCallId === "c" && e.outcome === "ok").at(-1) as { content: { text?: string }[] } | undefined;
  const shown = () => done()?.content.map(({ text }) => text).join("") ?? "";
  for await (const part of result.fullStream) {
    events.push(...n.push(part));
    if (stopAtResult && done() !== undefined) return { runs, newRuns, prompt, closedAs: "ok", stored: messages, shown: shown() };
  }
  events.push(...n.flush());
  const closedAs = events.flatMap((e) => (e.type === "tool.done" && e.toolCallId === "c" ? [e.outcome as string] : [])).at(-1);
  const made = (await result.responseMessages) ?? (await result.response).messages; // ai 7, ai 6
  return { runs, newRuns, prompt, closedAs, shown: shown(), stored: JSON.parse(JSON.stringify([...messages, ...made])) as ModelMessage[] };
}

/** The app stored the messages with the yes, and its server stopped before the result was there. */
async function scene(before: ModelMessage[] = [], after: ModelMessage[] = [], secret?: string, status = "resolved"): Promise<RestartSceneWithNewQuestion & RestartSceneAskedAgain> {
  const { stored } = await run([...before, { role: "user", content: "Pay." }], [{ type: "tool-call", toolCallId: "c", toolName: "pay", input: "{}" }, finish("tool-calls")], [], false, secret);
  const [ask] = input.openAsks({ messages: stored });
  const yes = input.answers({ messages: stored }, [{ answers: [{ askId: ask!.ask.askId, status }] }], { started: [] });
  let messages = [...(JSON.parse(JSON.stringify(yes.native.messages)) as ModelMessage[]), ...after];
  return {
    open: input.openAsks({ messages }),
    check: (given, host) => input.check({ messages }, given, host),
    resume: async (given, host) => {
      const { native, report } = input.answers({ messages }, given, host as never);
      const { runs, newRuns, prompt, closedAs, stored } = await run(native.messages, [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", delta: "ok" }, { type: "text-end", id: "0" }, finish("stop")], report, false, secret);
      messages = stored;
      return { runs, newRuns, modelSaw: prompt, closedAs };
    },
    saved: { type: "text", value: SAVED },
    openNow: () => input.openAsks({ messages }),
    stopsAgainAfter: async (given) => {
      const { native, report } = input.answers({ messages }, given, { started: [] });
      messages = JSON.parse(JSON.stringify(native.messages)) as ModelMessage[];
      expect((await run(messages, ANSWER, report, true, secret)).runs).toBe(1); // stops right after the result
    },
    state: () => JSON.stringify(messages),
    // No SDK here: `askAgain()` starts no run.
    askAgain: async (keys) => {
      const { native, report } = input.askAgain({ messages }, keys);
      messages = JSON.parse(JSON.stringify(native.messages)) as ModelMessage[];
      const n = createVercelNormalizer();
      const events = [...report.flatMap((r) => n.push(r as never)), ...n.flush()];
      const asks = events.flatMap((e) => (e.type === "turn.done" ? [e.outcome as { type: string; asks?: AgPausedAsk[] }] : [])).flatMap((o) => (o.type === "paused" ? (o.asks ?? []) : []));
      return { asks, turnId: events.flatMap((e) => (e.type === "turn.done" ? [e.turnId] : [])).join(), runs: 0, modelCalls: 0 };
    },
  };
}

describe("AI SDK: a call that had its yes when the server stopped", () => {
  it.each(RESTART_CASES)("$title", async (one) => {
    expect(await problemsOf(one, await scene())).toEqual([]);
  });
});

/** After the yes the person wrote on, and that run asked again. Up to ai 7.0 the SDK goes on although the old call has no result. */
const withNewQuestion = async (): Promise<RestartSceneWithNewQuestion & RestartSceneAskedAgain> => {
  const { stored } = await run([{ role: "user", content: "And the other one." }], [{ type: "tool-call", toolCallId: "d", toolName: "pay", input: "{}" }, finish("tool-calls")]);
  return scene([], stored);
};

describe("AI SDK: such a call, and a new question beside it", () => {
  it.each(RESTART_CASES_WITH_NEW_QUESTION)("$title", async (one) => {
    expect(await problemsWithNewQuestion(one, await withNewQuestion())).toEqual([]);
  });

  it("the person can't be asked again about the old one: the SDK would run it and put its result behind the later messages", async () => {
    const { askAgain, open } = await withNewQuestion();
    await expect(askAgain([open[0]!.key])).rejects.toMatchObject({ refused: [{ path: ["keys", 0], code: "not-offered" }] });
  });
});

const ANSWER: Part[] = [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", delta: "ok" }, { type: "text-end", id: "0" }, finish("stop")];
/** The app saved the messages with the yes before the run, and saves the run's own at its end, which never came. */
const pausedAndAnswered = async () => {
  const { stored: pause } = await run([{ role: "user", content: "Pay." }], [{ type: "tool-call", toolCallId: "c", toolName: "pay", input: "{}" }, finish("tool-calls")]);
  const yes = [{ answers: [{ askId: input.openAsks({ messages: pause })[0]!.ask.askId, status: "resolved" }] }];
  return { pause, yes, withYes: JSON.parse(JSON.stringify(input.answers({ messages: pause }, yes, { started: [] }).native.messages)) as ModelMessage[] };
};
const afterTheResult = async (): Promise<RestartSceneAfterTheResult> => {
  const { withYes } = await pausedAndAnswered();
  const before = await run(withYes, ANSWER, [], true);
  let messages = before.stored;
  return {
    before: { runs: before.runs, shown: before.shown },
    open: input.openAsks({ messages }),
    check: (given, host) => input.check({ messages }, given, host),
    resume: async (given, host) => {
      const { native, report } = input.answers({ messages }, given, host as never);
      const { runs, prompt, closedAs, stored } = await run(native.messages, ANSWER, report);
      messages = stored;
      return { runs, modelSaw: prompt, closedAs };
    },
    saved: { type: "text", value: SAVED },
    // The README: first what `close()` gives, then the message.
    nextMessage: async () => {
      const { runs, prompt } = await run([...(input.close({ messages }, { started: [] }).native.messages as ModelMessage[]), { role: "user", content: "And now?" }], ANSWER);
      expect(prompt).toContain("And now?");
      return { runs };
    },
  };
};

describe("AI SDK: the server stops right after the stream has shown the result", () => {
  it("the call is open and marked, and the tool never runs a second time", async () => {
    const scene = await afterTheResult();
    expect([scene.before, scene.open.map(({ mayHaveRun }) => mayHaveRun)]).toEqual([{ runs: 1, shown: "run 1" }, [true]]);
    expect(await problemsAfterTheResult(afterTheResult)).toEqual([]);
  });

  it("control: past the converter, or with the pause's own messages in the store, it does run again", async () => {
    const { pause, yes, withYes } = await pausedAndAnswered();
    expect((await run(withYes, ANSWER, [], true)).runs).toBe(1);
    expect((await run(withYes, ANSWER)).runs).toBe(1); // a second time: each run counts from 0
    expect((await run(input.answers({ messages: pause }, yes, { started: [] }).native.messages as ModelMessage[], ANSWER)).runs).toBe(1);
  });

  it("a new message without `close()` doesn't run it either: the SDK refuses the run, or goes on without the result (up to ai 7.0)", async () => {
    const { withYes } = await pausedAndAnswered();
    const next = await run([...withYes, { role: "user", content: "And now?" }], ANSWER).then(({ runs }) => runs, () => "refused");
    expect([0, "refused"]).toContain(next);
  });
});

describe.each([["without a secret", undefined], ["with signed approvals", "s3cret"]])("AI SDK: the app knows that the call had not started, %s", (_, secret) => {
  it("the person is asked again, and the old yes is not used", async () => {
    expect(await problemsWhenAskedAgain(() => scene([], [], secret))).toEqual([]);
  });

  it("the SDK itself refuses the old yes, and runs nothing without an answer", async () => {
    const one = await scene([], [], secret);
    const old = one.open[0]!.ask.askId;
    await one.askAgain([one.open[0]!.key]);
    const stored = JSON.parse(one.state()) as ModelMessage[];
    const past = async (...more: ModelMessage[]) => {
      let ran = 0;
      const names: string[] = [];
      const model = { specificationVersion: "v3", provider: "scripted", modelId: "scripted", supportedUrls: {}, doStream: async () => { throw new Error("no model is asked"); } } as unknown as LanguageModel;
      const pay = tool({ inputSchema: z.object({}), needsApproval: true, execute: async () => ++ran });
      await streamText({ model, messages: [...stored, ...more], maxRetries: 0, tools: { pay }, onError: ({ error }) => void names.push((error as Error).name), ...(secret !== undefined ? { experimental_toolApprovalSecret: secret } : {}) }).consumeStream();
      return [ran, names[0]];
    };
    expect(await past({ role: "tool", content: [{ type: "tool-approval-response", approvalId: old, approved: true }] })).toEqual([0, "AI_InvalidToolApprovalError"]);
    expect(await past()).toEqual([0, "AI_MissingToolResultsError"]);
  });

  it("a no that was saved before the stop stays a no", async () => {
    expect(await problemsAfterANo(async () => {
      const one = await scene([], [], secret, "declined");
      const asked = (JSON.parse(one.state()) as ModelMessage[]).flatMap((m) => (Array.isArray(m.content) ? (m.content as Part[]) : [])).find((p) => p.type === "tool-approval-request");
      return { scene: one, askId: asked!["approvalId"] as string };
    })).toEqual([]);
  });
});
