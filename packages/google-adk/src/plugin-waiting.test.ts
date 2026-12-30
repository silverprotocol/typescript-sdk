/**
 * A tool that asks for a yes in its own code, called beside other tools. ADK sends the results of all of them first, with no
 * word on which call waits, and asks after that. The plugin says it, on ADK's own runner. The model is scripted.
 */
import * as adk from "@google/adk";
import { type AgEvent, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { type AdkNormalizerOptions, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";
import { WAITING } from "./plugin-note.js";

adk.setLogLevel(adk.LogLevel.ERROR);
type Part = NonNullable<NonNullable<adk.Event["content"]>["parts"]>[number];

/** `asks`: returns words of its own beside its request; `silent`: returns nothing; `throws`: fails after it asked. */
const TOOLS: { readonly [name: string]: (context: adk.Context) => unknown } = {
  asks: (context) => (context.toolConfirmation?.confirmed === true ? { paid: true } : (context.requestConfirmation({ hint: "Pay?" }), { note: "A-WORD" })),
  silent: (context) => (context.toolConfirmation?.confirmed === true ? { paid: true } : context.requestConfirmation({ hint: "Pay?" })),
  throws: (context) => {
    if (context.toolConfirmation?.confirmed === true) return { paid: true };
    context.requestConfirmation({ hint: "Pay?" });
    throw new Error("A-WORD");
  },
  plain: () => ({ plain: true }),
};

/** Metadata that another plugin of the app writes on every event with results. */
class Later extends adk.BasePlugin {
  readonly saw: number[] = [];
  override async onEventCallback({ event }: { event: adk.Event }): Promise<undefined> {
    this.saw.push(event.content?.parts?.length ?? 0);
    if (event.content?.parts?.some((p) => p.functionResponse !== undefined) === true) event.customMetadata = { ...event.customMetadata, mine: 1 };
  }
}

function server(calls: readonly string[], { ours = true, later, sse = false, options }: { ours?: boolean; later?: Later; sse?: boolean; options?: AdkNormalizerOptions } = {}) {
  class Scripted extends adk.BaseLlm {
    async *generateContentAsync(request: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
      await new Promise((go) => setTimeout(go, 1)); // so that runs side by side take turns
      const isFirst = !request.contents.some((c) => c.parts?.some((p) => p.functionResponse !== undefined));
      yield { content: { role: "model", parts: isFirst ? calls.map((name, i): Part => ({ functionCall: { id: `c${i}`, name, args: {} } })) : [{ text: "Done." }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const tools = Object.entries(TOOLS).map(([name, execute]) => new adk.FunctionTool({ name, description: name, execute: (_args: unknown, context?: adk.Context) => execute(context!) }));
  const plugins = [...(ours ? [createAdkPlugin({ secret: "s".repeat(32) })] : []), ...(later !== undefined ? [later] : [])];
  const runner = new adk.InMemoryRunner({ agent: new adk.LlmAgent({ name: "a", model: new Scripted({ model: "scripted" }), tools }), plugins });
  return async (name: string) => {
    const { id: sessionId } = await runner.sessionService.createSession({ appName: runner.appName, userId: "u" });
    const reader = new Reducer();
    let runs = 0;
    const run = async (parts: Part[]) => {
      const n = createAdkNormalizer({ invokeId: `${name}${++runs}`, hostCompletion: true, ...options });
      const natives: adk.Event[] = [];
      const out: AgEvent[] = [];
      for await (const native of runner.runAsync({ userId: "u", sessionId, newMessage: { role: "user", parts }, ...(sse ? { runConfig: { streamingMode: adk.StreamingMode.SSE } } : {}) })) {
        natives.push(native);
        out.push(...n.push(JSON.parse(JSON.stringify(native))));
      }
      out.push(...n.push({ type: "__host_complete__" }), ...n.flush());
      for (const e of out) reader.push(e);
      expect(reader.needsResync).toBe(false);
      return { natives, out, results: out.flatMap((e) => (e.type === "tool.done" ? [`${e.toolCallId} ${e.outcome}`] : [])) };
    };
    const yes = (natives: adk.Event[]): Part[] =>
      natives.flatMap((e) => e.content?.parts ?? []).flatMap(({ functionCall: c }) => (c?.name === "adk_request_confirmation" ? [{ functionResponse: { id: c.id!, name: c.name, response: { confirmed: true } } }] : []));
    return { run, yes, stored: () => reader.result().messages.flatMap((m) => m.content).flatMap((b) => (b.type === "tool-result" ? [b.toolCallId] : [])).sort() };
  };
}
const go: Part[] = [{ text: "Go." }];

describe.each([false, true])("a tool that asks in its own code, beside another; streamed: %s", (sse) => {
  it.each([
    [["asks", "plain"], ["c1 ok"]],
    [["plain", "asks"], ["c0 ok"]],
    [["silent", "plain"], ["c1 ok"]],
    [["asks", "silent", "plain"], ["c2 ok"]],
    [["asks", "asks"], []],
    [["throws", "plain"], ["c1 ok"]],
    [["asks"], []],
  ] as [string[], string[]][])("%j: the call has no result until the answer, and one after it", async (calls, before) => {
    const { run, yes, stored } = await server(calls, { sse })("s");
    const first = await run(go);
    expect(first.results).toEqual(before);
    expect(JSON.stringify(first.out)).not.toContain("A-WORD");
    expect(first.out.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: calls.flatMap((name, i) => (name === "plain" ? [] : [{ toolCallId: `c${i}` }])) } });
    const second = await run(yes(first.natives));
    expect(second.results).toEqual(calls.flatMap((name, i) => (name === "plain" ? [] : [`c${i} ok`])));
    expect(stored()).toEqual(calls.map((_, i) => `c${i}`));
  });

  it("limit: without the plugin, the call's card shows as finished while the person is asked", async () => {
    const { run } = await server(["asks", "plain"], { ours: false, sse })("s");
    const { out, results } = await run(go);
    expect(results).toEqual(["c0 ok", "c1 ok"]);
    expect(out.at(-1)).toMatchObject({ outcome: { type: "paused", asks: [{ toolCallId: "c0" }] } });
  });
});

describe("the word of the plugin", () => {
  it("goes to no client, also with what this version can't read; the app's own metadata stays, and its plugins after ours see every event", async () => {
    for (const options of [{}, { carryOriginal: true }]) {
      const later = new Later("later");
      const { run } = await server(["asks", "plain"], { later, options })("s");
      const { natives, out } = await run(go);
      expect(natives.flatMap((e) => (e.customMetadata?.[WAITING] !== undefined ? [e.customMetadata] : []))).toEqual([{ [WAITING]: ["c0"], mine: 1 }]);
      expect(JSON.stringify(out)).not.toContain(WAITING);
      expect(JSON.stringify(out)).toContain('"customMetadata":{"mine":1}');
      expect(later.saw.length).toBeGreaterThanOrEqual(natives.length);
    }
    const n = createAdkNormalizer({ carryOriginal: true });
    expect(JSON.stringify(n.push({ foreign: 1, customMetadata: { [WAITING]: ["c0"], mine: 1 } }))).not.toContain(WAITING);
  });

  it("is on no event of a run in which no tool asks", async () => {
    const { natives, results } = await (await server(["plain", "plain"])("s")).run(go);
    expect(natives.every((e) => e.customMetadata === undefined)).toBe(true);
    expect(results).toEqual(["c0 ok", "c1 ok"]);
  });

  it("is kept apart for sessions side by side whose calls have the same ids", async () => {
    const [asking, plain] = [server(["asks", "plain"]), server(["asks", "plain", "asks"])];
    const all = await Promise.all(Array.from({ length: 10 }, async (_, i) => (await (await (i % 2 === 0 ? asking : plain)(`s${i}`)).run(go)).results));
    expect(all).toEqual(Array.from({ length: 10 }, () => ["c1 ok"]));
  });

  it("holds nothing back for good: where the run does not pause for the call, its result goes out at the end", () => {
    const ev = (role: string, part: { [k: string]: unknown }, more = {}) => JSON.parse(JSON.stringify({ invocationId: "i", author: "a", content: { role, parts: [part] }, ...more }));
    for (const marked of [["c0"], ["c0", "another"], ["another"], "c0", { c0: true }, [1], null]) {
      const n = createAdkNormalizer({ hostCompletion: true });
      const out = [ev("model", { functionCall: { id: "c0", name: "t", args: {} } }), ev("user", { functionResponse: { id: "c0", name: "t", response: { a: 1 } } }, { customMetadata: { [WAITING]: marked } }), { type: "__host_complete__" }].flatMap((e) => n.push(e));
      expect(out.filter((e) => e.type === "tool.done")).toHaveLength(1);
      expect(out.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    }
  });
});
