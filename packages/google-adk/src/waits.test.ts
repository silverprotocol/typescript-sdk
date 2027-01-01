/**
 * Two waits on ADK's own runner with the input converter: a sign-in that the user refuses, and an approval with which the tool
 * asks for a value. The model is scripted: no key, no network.
 */
import * as adk from "@google/adk";
import { type AgEvent, type AgGiven, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkInput, createAdkNormalizer } from "./index.js";
import { createAdkPlugin } from "./plugin.js";

adk.setLogLevel(adk.LogLevel.ERROR);
const NOBODY = { started: [] };
type Part = NonNullable<NonNullable<adk.Event["content"]>["parts"]>[number];
const authConfig = { credentialKey: "k", authScheme: { type: "oauth2", flows: { authorizationCode: { authorizationUrl: "https://login.example.com/auth", tokenUrl: "https://login.example.com/token", scopes: {} } } }, rawAuthCredential: { authType: "oauth2", oauth2: { clientId: "x", clientSecret: "PLANTED", redirectUri: "https://app.example.com/cb" } } } as unknown as adk.AuthConfig;

async function app(tool: "mail" | "days", { resumable = false, withPlugin = false } = {}) {
  const seen: unknown[][] = [];
  const ran: unknown[] = [];
  class Scripted extends adk.BaseLlm {
    constructor() {
      super({ model: "scripted" });
    }
    async *generateContentAsync(request: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
      seen.push(request.contents.flatMap((c) => (c.parts ?? []).map((p) => p.text ?? p.functionCall?.name ?? p.functionResponse?.response)));
      yield { content: { role: "model", parts: [seen.length === 1 ? { functionCall: { id: "c1", name: tool, args: {} } } : { text: "Done." }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const mail = new adk.FunctionTool({
    name: "mail",
    description: "mail",
    execute: (_args: unknown, context) => {
      if (context?.getAuthResponse(authConfig) === undefined) {
        context?.requestCredential(authConfig);
        return { waiting: true };
      }
      return { sent: true };
    },
  });
  const days = new adk.FunctionTool({
    name: "days",
    description: "days",
    execute: (_args: unknown, context) => {
      if (context?.toolConfirmation === undefined) {
        context?.requestConfirmation({ hint: "How many days?", payload: { days: 0 } });
        return { waiting: true };
      }
      ran.push([context.toolConfirmation.confirmed, context.toolConfirmation.payload]);
      return { booked: context.toolConfirmation.confirmed };
    },
  });
  const plugin = withPlugin ? createAdkPlugin({ secret: "0123456789abcdef0123456789abcdef" }) : undefined;
  const agent = new adk.LlmAgent({ name: "a", model: new Scripted(), tools: [mail, days] });
  const runner = new adk.InMemoryRunner({ appName: "app", agent, ...(plugin !== undefined ? { plugins: [plugin] } : {}), ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) });
  const { id: sessionId } = await runner.sessionService.createSession({ appName: "app", userId: "u" });
  const session = async () => (await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId }))!;
  const input = createAdkInput({ resumable, ...(plugin !== undefined ? { plugin, editFits: () => true } : {}) });
  const reader = new Reducer();
  const run = async (args: { newMessage: { role: string; parts: Part[] }; invocationId?: string }, report: readonly unknown[] = []): Promise<AgEvent[]> => {
    const n = createAdkNormalizer({ hostCompletion: true });
    const events = report.flatMap((r) => n.push(r));
    for await (const native of runner.runAsync({ userId: "u", sessionId, ...args })) events.push(...n.push(native));
    events.push(...n.push({ type: "__host_complete__" }), ...n.flush());
    for (const e of events) reader.push(e);
    return events;
  };
  await run({ newMessage: { role: "user", parts: [{ text: "Go." }] } });
  const answer = async (given: AgGiven[]): Promise<AgEvent[]> => {
    const { native, report } = input.answers(await session(), given, NOBODY);
    for (const event of native.append) await runner.sessionService.appendEvent({ session: await session(), event: adk.createEvent(event) });
    return run(native.run, report);
  };
  return { seen, ran, input, session, answer, open: async () => input.openAsks(await session()), results: () => reader.result().messages.flatMap((m) => m.content).flatMap((b) => (b.type === "tool-result" ? [[b.toolCallId, b.outcome]] : [])), isWhole: () => !reader.needsResync };
}

describe.each([false, true])("on a resumable runner: %s", (resumable) => {
  it("a sign-in that the user refuses: the call has its result, the model goes on, and nothing stays open", async () => {
    const a = await app("mail", { resumable });
    const [one, ...more] = await a.open();
    expect(more).toEqual([]);
    expect(one?.ask).toMatchObject({ kind: "auth", toolCallId: "c1" });
    // A yes still needs the app: only it can finish the sign-in.
    expect(a.input.check(await a.session(), [{ answers: [{ askId: one?.ask.askId ?? "", status: "resolved" }] }], NOBODY).refused).toEqual([{ path: [0, "answers", 0], code: "not-offered" }]);
    const events = await a.answer([{ answers: [{ askId: one?.ask.askId ?? "", status: "declined", reason: "Not with this account." }] }]);
    expect(a.seen).toHaveLength(2);
    expect(a.seen[1]?.at(-1)).toEqual({ error: "Not with this account.", error_code: "CONFIRMATION_REJECTED" });
    expect(JSON.stringify(events)).not.toContain("this account");
    expect(a.results()).toEqual([["c1", "denied"]]);
    expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
    expect([await a.open(), a.isWhole()]).toEqual([[], true]);
    expect(JSON.stringify(events)).not.toContain("PLANTED");
    expect(adk.getPendingUserInputRequests((await a.session()).events)).toEqual([]);
  });

  it.each([false, true])("a value that the tool asked for with its approval reaches the tool; with the plugin: %s", async (withPlugin) => {
    const a = await app("days", { resumable, withPlugin });
    const [one] = await a.open();
    expect(one?.ask).toMatchObject({ kind: "approval", message: "How many days?", metadata: { payload: { days: 0 } } });
    await a.answer([{ answers: [{ askId: one?.ask.askId ?? "", status: "resolved", reply: { days: 3 } }], ...(withPlugin ? { messages: [{ id: "m", role: "user", content: [{ type: "text", text: "Thanks." }] }] } : {}) }]);
    expect(a.ran).toEqual([[true, { days: 3 }]]);
    expect(a.seen[1]?.includes("Thanks.")).toBe(withPlugin);
    expect([await a.open(), a.isWhole()]).toEqual([[], true]);
  });

  it("a yes without the value, and a no: the tool hears just that", async () => {
    for (const status of ["resolved", "declined"] as const) {
      const a = await app("days", { resumable });
      const [one] = await a.open();
      await a.answer([{ answers: [{ askId: one?.ask.askId ?? "", status }] }]);
      expect(a.ran).toEqual([[status === "resolved", undefined]]);
    }
  });
});
