/**
 * Runs the approval example of the ADK package's README, as printed, on the real
 * `@google/adk` runner. An example that answers approvals is code that people copy, so a
 * change of it has to pass here. The model is scripted: no key, no network.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it } from "vitest";
import { AgentTool, BaseLlm, createEvent, type Event, FunctionTool, InMemorySessionService, LlmAgent, type LlmRequest, type LlmResponse, LogLevel, ParallelAgent, Runner, SequentialAgent, setLogLevel } from "@google/adk";
import { type Content, type Part, Type } from "@google/genai";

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
  return { ran, seen, run, sessions, key: { appName: "a", userId: "u", sessionId } };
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
