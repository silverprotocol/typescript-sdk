/**
 * Runs the approval example of the ADK package's README, as printed, on the real
 * `@google/adk` runner. An example that answers approvals is code that people copy, so a
 * change of it has to pass here. The model is scripted: no key, no network.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { AgentTool, BaseLlm, createEvent, type Event, FunctionTool, InMemoryRunner, InMemorySessionService, LlmAgent, type LlmRequest, type LlmResponse, LogLevel, LongRunningFunctionTool, ParallelAgent, Runner, SequentialAgent, setLogLevel } from "@google/adk";
import { type Content, type Part, Type } from "@google/genai";
import { type AgEvent, type AgGiven, type AgMessage, AgOutcome } from "@silverprotocol/core";
import { createAdkInput, createAdkNormalizer } from "@silverprotocol/google-adk";

setLogLevel(LogLevel.ERROR);

const readme = readFileSync(new URL("../../google-adk/README.md", import.meta.url), "utf8");
const printed = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes("function endPauses("));
if (printed.length !== 1) throw new Error(`${printed.length} README examples contain endPauses`);

type Request = { callId: string; name: string; args: unknown };
interface Example {
  savePause(sessionId: string, events: Event[]): { pauseId: string; requests: Request[] } | undefined;
  answerPause(sessionId: string, pauseId: string, callId: string, yes: boolean): Content | undefined;
  endPauses(sessions: InMemorySessionService, key: { appName: string; userId: string; sessionId: string }): Promise<Event[]>;
  pauses: Map<string, unknown>;
}
/** The example as printed, with a store of its own. */
function example(): Example {
  const code = stripTypeScriptTypes(printed[0] ?? "").replace(/^import .*$/gm, "").replace(/^export /gm, "");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const made: unknown = new Function("randomUUID", "createEvent", `${code}\nreturn { savePause, answerPause, endPauses, pauses };`)(randomUUID, createEvent);
  return made as Example;
}

const call = (id: string, amount: number, name = "pay"): Part => ({ functionCall: { id, name, args: { amount } } });
const text = (t: string): Content => ({ role: "user", parts: [{ text: t }] });

/** One app: a tool `pay` that asks, a tool `mail` that does not, and what ran. */
async function app(agents: Part[][][], { together = false, asTool = false }: { together?: boolean; asTool?: boolean } = {}) {
  const ran: string[] = [];
  const seen: Content[][] = [];
  const tools = ["pay", "mail"].map(
    (name) =>
      new FunctionTool({
        name,
        description: name,
        parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER } } },
        requireConfirmation: name === "pay",
        execute: (args: unknown) => {
          ran.push(`${name} ${String((args as { amount: number }).amount)}`);
          return { done: true };
        },
      }),
  );
  class Scripted extends BaseLlm {
    constructor(private readonly replies: Part[][]) {
      super({ model: "scripted" });
    }
    async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
      seen.push(structuredClone(request.contents));
      yield { content: { role: "model", parts: this.replies.shift() ?? [{ text: "ok" }] } };
    }
    connect(): never {
      throw new Error("not used");
    }
  }
  const list = agents.map((replies, n) => new LlmAgent({ name: `agent${n}`, model: new Scripted([...replies]), tools }));
  const outer = (): LlmAgent =>
    new LlmAgent({ name: "outer", model: new Scripted([[{ functionCall: { id: "t1", name: "agent0", args: { request: "x" } } }]]), tools: [new AgentTool({ agent: list[0]! })] });
  const agent = asTool ? outer() : list.length === 1 ? list[0]! : together ? new ParallelAgent({ name: "root", subAgents: list }) : new SequentialAgent({ name: "root", subAgents: list });
  const sessions = new InMemorySessionService();
  const { id: sessionId } = await sessions.createSession({ appName: "a", userId: "u" });
  const runner = new Runner({ appName: "a", agent, sessionService: sessions });
  const run = async (newMessage: Content): Promise<Event[]> => {
    const events: Event[] = [];
    for await (const event of runner.runAsync({ userId: "u", sessionId, newMessage })) events.push(event);
    return events;
  };
  return { ran, seen, run, runner, sessions, key: { appName: "a", userId: "u", sessionId } };
}

/** Whether every call in what the model reads has a result right after it. */
const complete = (contents: Content[]): boolean =>
  contents.every((content, n) => {
    const calls = (content.parts ?? []).filter((part) => part.functionCall).length;
    return calls === 0 || calls === (contents[n + 1]?.parts ?? []).filter((part) => part.functionResponse).length;
  });

const SHAPES: ReadonlyArray<{ shape: string; agents: Part[][][]; together?: boolean; asks: number }> = [
  { shape: "one call, from a model that would call another tool next", agents: [[[call("c1", 1)], [call("m1", 5, "mail")]]], asks: 1 },
  { shape: "two calls", agents: [[[call("c1", 1), call("c2", 2)]]], asks: 2 },
  { shape: "two calls that differ under one id", agents: [[[call("c1", 1), call("c1", 2)]]], asks: 1 },
  { shape: "two agents, one after the other", agents: [[[call("c1", 1)]], [[call("c2", 2)]]], asks: 2 },
  { shape: "two agents at once", agents: [[[call("c1", 1)]], [[call("c2", 2)]]], together: true, asks: 2 },
];

describe("the approval example in the ADK README", () => {
  it("a yes runs its call once, and a no does not run it", async () => {
    const { savePause, answerPause } = example();
    const a = await app([[[call("c1", 1), call("c2", 2)]]]);
    const pause = savePause(a.key.sessionId, await a.run(text("go")));
    expect(pause?.requests).toMatchObject([{ name: "pay", args: { amount: 1 } }, { name: "pay", args: { amount: 2 } }]);
    const [first, second] = pause!.requests.map(({ callId }) => callId);
    expect(answerPause("another session", pause!.pauseId, first!, true)).toBeUndefined();
    await a.run(answerPause(a.key.sessionId, pause!.pauseId, first!, true)!);
    expect(a.ran).toEqual(["pay 1"]);
    expect(answerPause(a.key.sessionId, pause!.pauseId, first!, true)).toBeUndefined();
    await a.run(answerPause(a.key.sessionId, pause!.pauseId, second!, false)!);
    expect(a.ran).toEqual(["pay 1"]);
  });

  it.each(SHAPES)("after a stop nothing runs, and a later yes finds nothing: $shape", async ({ agents, together = false, asks }) => {
    const { savePause, answerPause, endPauses, pauses } = example();
    const a = await app(agents, { together });
    const pause = savePause(a.key.sessionId, await a.run(text("go")));
    expect(pause?.requests).toHaveLength(asks);
    const turns = a.seen.length;

    expect(await endPauses(a.sessions, a.key)).toHaveLength(asks);
    expect([a.seen.length - turns, a.ran, pauses.size]).toEqual([0, [], 0]);
    for (const { callId } of pause!.requests) expect(answerPause(a.key.sessionId, pause!.pauseId, callId, true)).toBeUndefined();

    await a.run(text("next"));
    expect(a.seen.length).toBeGreaterThan(turns);
    expect(complete(a.seen[turns] ?? [])).toBe(true);
    expect(JSON.stringify(a.seen[turns])).toContain("not approved");
    expect(a.ran.filter((tool) => tool.startsWith("pay"))).toEqual([]);
  });

  it("control: without endPauses, the model reads a call that has no result", async () => {
    const a = await app([[[call("c1", 1)]]]);
    await a.run(text("go"));
    await a.run(text("next"));
    expect(complete(a.seen.at(-1) ?? [])).toBe(false);
  });

  it("control: a no through a run lets the agent go on, and another tool runs", async () => {
    const { savePause, answerPause } = example();
    const a = await app([[[call("c1", 1)], [call("m1", 5, "mail")]]]);
    const pause = savePause(a.key.sessionId, await a.run(text("go")));
    await a.run(answerPause(a.key.sessionId, pause!.pauseId, pause!.requests[0]!.callId, false)!);
    expect(a.ran).toEqual(["mail 5"]);
  });

  it("a request that had its yes is not reported as refused", async () => {
    const { savePause, answerPause, endPauses } = example();
    const a = await app([[[call("c1", 1), call("c2", 2)]]]);
    const pause = savePause(a.key.sessionId, await a.run(text("go")));
    await a.run(answerPause(a.key.sessionId, pause!.pauseId, pause!.requests[0]!.callId, true)!);
    const ended = await endPauses(a.sessions, a.key);
    expect(ended.flatMap((event) => event.content?.parts ?? []).map((part) => part.functionResponse?.id)).toEqual(["c2"]);
  });

  it("a tool that asks, inside an agent used as a tool: it does not run, and no question comes", async () => {
    const { savePause } = example();
    const a = await app([[[call("c1", 1)]]], { asTool: true });
    expect(savePause(a.key.sessionId, await a.run(text("go")))).toBeUndefined();
    // The agent inside was asked for its answer, and called the tool.
    expect(a.seen).not.toEqual([]);
    expect(a.ran).toEqual([]);
  });

  it("a pause stored by an older form of the example is deleted, and the others are ended", async () => {
    const { savePause, endPauses, pauses } = example();
    const a = await app([[[call("c1", 1)]]]);
    pauses.set("old", { sessionId: a.key.sessionId, requests: [{ callId: "x", name: "pay", args: {} }] });
    savePause(a.key.sessionId, await a.run(text("go")));
    expect(await endPauses(a.sessions, a.key)).toHaveLength(1);
    expect(pauses.size).toBe(0);
  });
});

describe("the first example in the ADK README", () => {
  const first = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").find((code) => code.includes("runner.runAsync("));
  /** The example as printed, but for its model, which is scripted. */
  const run = async (model: BaseLlm, input: { inputId?: string } = { inputId: "i1" }): Promise<{ closes: string[]; inputIds: unknown[]; error?: unknown }> => {
    if (first === undefined) throw new Error("no example runs an agent");
    const agEvents: AgEvent[] = [];
    const body = stripTypeScriptTypes(first)
      .replace(/^import .*$/gm, "")
      .replace('model: "gemini-3.8-flash"', "model")
      .replace(/const agEvents\s*= \[\];/, "");
    expect(body).toContain("model,");
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const example = new Function("LlmAgent", "InMemoryRunner", "createAdkNormalizer", "model", "agEvents", "input", `return (async () => {${body}})();`) as (...given: unknown[]) => Promise<void>;
    const error = await example(LlmAgent, InMemoryRunner, createAdkNormalizer, model, agEvents, input).then(
      () => undefined,
      (e: unknown) => e,
    );
    return { closes: agEvents.flatMap((e) => (e.type === "turn.done" ? [AgOutcome.parse(e.outcome).type] : e.type === "turn.abort" || e.type === "turn.error" ? [e.type] : [])), inputIds: agEvents.flatMap((e) => (e.type === "turn.start" ? [e.inputIds] : [])), ...(error !== undefined ? { error } : {}) };
  };
  class Replies extends BaseLlm {
    constructor(private readonly reply: () => LlmResponse) {
      super({ model: "scripted" });
    }
    async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
      yield this.reply();
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }

  it("closes a run that returned as a success, also one whose answer has no finish reason", async () => {
    expect(await run(new Replies(() => ({ content: { role: "model", parts: [{ text: "Hi." }] } })))).toEqual({ closes: ["success"], inputIds: [["i1"]] });
  });

  it("closes a run that threw, and not as a success", async () => {
    const { closes } = await run(new Replies(() => { throw new Error("the model failed"); }));
    expect(closes).toHaveLength(1);
    expect(closes).not.toContain("success");
  });

  it("puts an id of its own on the turn when the input has none", async () => {
    const { inputIds } = await run(new Replies(() => ({ content: { role: "model", parts: [{ text: "Hi." }] } })), {});
    expect(inputIds).toEqual([[expect.stringMatching(/^[0-9a-f-]{36}$/)]]);
  });
});

describe("the README's tool that saves a file", () => {
  it("gives the client a link to it, and the server can load the file", async () => {
    const code = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((one) => one.includes("saveArtifact("));
    expect(code).toHaveLength(1);
    const z = { object: () => ({ type: Type.OBJECT, properties: { text: { type: Type.STRING } } }), string: () => undefined };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const tool = new Function("FunctionTool", "z", `${stripTypeScriptTypes(code[0] ?? "").replace(/^import .*$/gm, "")}\nreturn makeReport;`)(FunctionTool, z) as FunctionTool;
    class Scripted extends BaseLlm {
      private calls = 0;
      async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
        yield { content: { role: "model", parts: this.calls++ === 0 ? [{ functionCall: { id: "c1", name: "make_report", args: { text: "Hi." } } }] : [{ text: "Done." }] } };
      }
      async connect(): Promise<never> {
        throw new Error("not live");
      }
    }
    const runner = new InMemoryRunner({ agent: new LlmAgent({ name: "a", model: new Scripted({ model: "scripted" }), tools: [tool] }) });
    const { id: sessionId } = await runner.sessionService.createSession({ appName: runner.appName, userId: "u" });
    const n = createAdkNormalizer({ hostCompletion: true });
    const out: AgEvent[] = [];
    for await (const native of runner.runAsync({ userId: "u", sessionId, newMessage: text("Go.") })) out.push(...n.push(native));
    expect(out.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "text", text: "Saved report.txt." }, { type: "resource-link", uri: `https://app.example/conversations/${sessionId}/files/report.txt?version=0`, name: "report.txt" }] });
    const file = await runner.artifactService?.loadArtifact({ appName: runner.appName, userId: "u", sessionId, filename: "report.txt", version: 0 });
    expect(Buffer.from(file?.inlineData?.data ?? "", "base64").toString()).toBe("Hi.");
  });
});

describe("the example for an input in the ADK README", () => {
  const blockWith = (word: string): string => {
    const found = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes(word));
    if (found.length !== 1) throw new Error(`${found.length} README examples contain ${word}`);
    return stripTypeScriptTypes(found[0] ?? "").replace(/^import .*$/gm, "");
  };
  const AsyncFunction = (async () => undefined).constructor as new (...given: string[]) => (...given: unknown[]) => Promise<Record<string, unknown>>;
  /** The example as printed, with the names that stand for the reader's own app. */
  const printedRun = (word: string, names: Record<string, unknown>, back: string): Promise<Record<string, unknown>> =>
    new AsyncFunction(...Object.keys(names), `${blockWith(word)}\nreturn { ${back} };`)(...Object.values(names));

  it("the answers: the step is noted before anything is stored, the call runs once, and the turn ends well", async () => {
    const log: string[] = [];
    const pay = new FunctionTool({ name: "pay", description: "pay", parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER } } }, requireConfirmation: true, execute: () => (log.push("pay"), { done: true }) });
    const pick = new LongRunningFunctionTool({ name: "pick_file", description: "pick", parameters: { type: Type.OBJECT, properties: {} }, execute: () => null });
    class Model extends BaseLlm {
      calls = 0;
      constructor() {
        super({ model: "scripted" });
      }
      async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
        yield { content: { role: "model", parts: this.calls++ === 0 ? [call("c1", 1), { functionCall: { id: "p1", name: "pick_file", args: {} } }] : [{ text: "ok" }] }, finishReason: "STOP" } as LlmResponse;
      }
      connect(): never {
        throw new Error("not used");
      }
    }
    const sessionService = new InMemorySessionService();
    const { id: sessionId } = await sessionService.createSession({ appName: "a", userId: "u" });
    const runner = new Runner({ appName: "a", agent: new LlmAgent({ name: "a", model: new Model(), tools: [pay, pick] }), sessionService });
    for await (const _ of runner.runAsync({ userId: "u", sessionId, newMessage: text("go") }));
    const append = sessionService.appendEvent.bind(sessionService);
    sessionService.appendEvent = (request) => (log.push("append"), append(request));
    const session = await sessionService.getSession({ appName: "a", userId: "u", sessionId });
    const asked = createAdkInput({ clientTools: ["pick_file"] }).openAsks(session!).find(({ ask }) => ask.kind === "approval");
    const messages: AgMessage[] = [{ id: "m1", role: "user", content: [{ type: "text", text: "Hello" }] }];
    const saved: AgGiven[] = [{ answers: [{ askId: asked!.ask.askId, status: "resolved" }] }, { results: [{ toolCallId: "p1", content: [{ type: "text", text: "a.txt" }] }] }];
    const names = { createEvent, createAdkInput, createAdkNormalizer, messages, sessionService, runner, appName: "a", userId: "u", sessionId, saved, started: [], noteStepBegun: () => log.push("begun"), noteStepDone: () => log.push("done") };
    const { events, missing, newMessage } = await printedRun("noteStepBegun(", names, "events, missing, newMessage");
    expect([missing, newMessage]).toEqual([[], { role: "user", parts: [{ text: "Hello" }] }]);
    expect((events as AgEvent[]).flatMap((e) => (e.type === "turn.done" ? [AgOutcome.parse(e.outcome).type] : []))).toEqual(["success"]);
    expect([log[0], log[1], log.at(-1)]).toEqual(["begun", "append", "done"]);
    expect(log.filter((one) => one === "pay")).toHaveLength(1);
  });
});

describe("the README's tool that asks in its own code", () => {
  const code = readme.split("### A tool that asks in its own code")[1]?.match(/```ts\n([\s\S]*?)```/)?.[1] ?? "";
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const pay = new Function(`${stripTypeScriptTypes(code).replace(/^import .*$/gm, "").replace(/^export /gm, "")}\nreturn pay;`)() as (args: unknown, context: unknown, transfer: (amount: number) => Promise<object>) => Promise<object>;

  it.each([[true, "ok", [5]], [false, "error", []]] as [boolean, string, number[]][])("asks once and changes nothing before a yes; the answer: %s", async (confirmed, outcome, moved) => {
    const transferred: number[] = [];
    class Scripted extends BaseLlm {
      async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
        yield { content: { role: "model", parts: request.contents.some((c) => c.parts?.some((p) => p.functionResponse !== undefined)) ? [{ text: "Done." }] : [call("c1", 5)] } };
      }
      async connect(): Promise<never> {
        throw new Error("not live");
      }
    }
    const tool = new FunctionTool({ name: "pay", description: "pay", parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER } } }, execute: (args: unknown, context: unknown) => pay(args, context, async (amount) => (transferred.push(amount), { paid: amount })) });
    const runner = new InMemoryRunner({ agent: new LlmAgent({ name: "a", model: new Scripted({ model: "scripted" }), tools: [tool] }) });
    const { id: sessionId } = await runner.sessionService.createSession({ appName: runner.appName, userId: "u" });
    const run = async (newMessage: Content): Promise<AgEvent[]> => {
      const n = createAdkNormalizer({ hostCompletion: true });
      const out: AgEvent[] = [];
      for await (const native of runner.runAsync({ userId: "u", sessionId, newMessage })) out.push(...n.push(native));
      return [...out, ...n.push({ type: "__host_complete__" }), ...n.flush()];
    };
    const asked = (await run(text("Pay."))).flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
    expect(asked).toMatchObject([{ toolCallId: "c1", message: "Pay 5?" }]);
    expect(transferred).toEqual([]);
    const after = await run({ role: "user", parts: [{ functionResponse: { id: String(Reflect.get(Object(asked[0]?.metadata), "requestCallId")), name: "adk_request_confirmation", response: { confirmed } } }] });
    expect(after.filter((e) => e.type === "hitl.ask")).toEqual([]);
    expect(after.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "c1", outcome }]);
    expect(transferred).toEqual(moved);
  });
});

describe("the README's report for a run that stops at its step limit", () => {
  const code = [...readme.replace(/^> ?/gm, "").matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((one) => one.includes("const endOf"));
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const endOf = new Function(`${stripTypeScriptTypes(code[0] ?? "").replace(/^import .*$/gm, "").replace(/^export /gm, "")}\nreturn endOf;`)() as (last: Event | undefined) => Parameters<ReturnType<typeof createAdkNormalizer>["push"]>[0];

  it.each([[2, "turn.error"], [10, "turn.done"]] as [number, string][])("a limit of %s calls for a run that needs three: %s", async (maxLlmCalls, close) => {
    let calls = 0;
    class Scripted extends BaseLlm {
      async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
        yield { content: { role: "model", parts: ++calls < 3 ? [call(`c${calls}`, 1, "look")] : [{ text: "Done." }] } };
      }
      async connect(): Promise<never> {
        throw new Error("not live");
      }
    }
    const look = new FunctionTool({ name: "look", description: "look", parameters: { type: Type.OBJECT, properties: { amount: { type: Type.NUMBER } } }, execute: () => ({ ok: true }) });
    const runner = new InMemoryRunner({ agent: new LlmAgent({ name: "a", model: new Scripted({ model: "scripted" }), tools: [look] }) });
    const { id: sessionId } = await runner.sessionService.createSession({ appName: runner.appName, userId: "u" });
    const n = createAdkNormalizer({ hostCompletion: true });
    const out: AgEvent[] = [];
    let last: Event | undefined;
    for await (const native of runner.runAsync({ userId: "u", sessionId, newMessage: text("Go."), runConfig: { maxLlmCalls } })) out.push(...n.push((last = native)));
    out.push(...n.push(endOf(last)), ...n.flush());
    const closes = out.filter((e) => /^turn\.(done|error|abort)$/.test(e.type));
    expect(closes).toMatchObject([close === "turn.error" ? { type: close, code: "step_limit", message: "The assistant stopped at its step limit." } : { type: close, outcome: { type: "success" } }]);
  });
});
