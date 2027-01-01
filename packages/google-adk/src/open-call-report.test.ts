/** ADK's `pauseOnToolCalls`: the app names the calls that wait for its client, by the README's example, on a real run of ADK. */
import * as adk from "@google/adk";
import { AgEvent, Reducer } from "@silverprotocol/core";
import { expect, it } from "vitest";
import { ADK_HOST_OPEN_CALL, createAdkInput, createAdkNormalizer } from "./index.js";

adk.setLogLevel(adk.LogLevel.ERROR);

class Scripted extends adk.BaseLlm {
  private calls = 0;
  read: unknown[] = [];
  constructor(private readonly first: string[]) {
    super({ model: "scripted" });
  }
  async *generateContentAsync(request: adk.LlmRequest): AsyncGenerator<adk.LlmResponse, void> {
    this.read = request.contents.flatMap((c) => (c.parts ?? []).flatMap((p) => (p.functionResponse !== undefined ? [p.functionResponse.response] : [])));
    const parts = this.calls++ === 0 ? this.first.map((id) => ({ functionCall: { id, name: "where", args: {} } })) : [{ text: "Done." }];
    yield { content: { role: "model", parts } };
  }
  async connect(): Promise<never> {
    throw new Error("not live");
  }
}

for (const streamingMode of [adk.StreamingMode.NONE, adk.StreamingMode.SSE])
  it(`the turn closes as paused with the named calls, and the client's result goes on (${streamingMode ?? "none"})`, async () => {
    let ran = 0;
    const where = new adk.FunctionTool({ name: "where", description: "where", execute: () => ({ ran: ++ran }) });
    const model = new Scripted(["c1", "c2"]);
    const runner = new adk.InMemoryRunner({ appName: "app", agent: new adk.LlmAgent({ name: "a", model, tools: [where] }) });
    const { id: sessionId } = await runner.sessionService.createSession({ appName: "app", userId: "u" });
    const run = async (newMessage: { role: string; parts: object[] }, name: boolean) => {
      const n = createAdkNormalizer({ hostCompletion: true });
      const events: AgEvent[] = [];
      const waiting = new Set<string>();
      for await (const native of runner.runAsync({ userId: "u", sessionId, newMessage, runConfig: { pauseOnToolCalls: true, streamingMode } })) {
        events.push(...n.push(native));
        for (const { functionCall, functionResponse } of native.partial ? [] : (native.content?.parts ?? [])) {
          if (functionCall?.id !== undefined) waiting.add(functionCall.id);
          if (functionResponse?.id !== undefined) waiting.delete(functionResponse.id);
        }
      }
      if (name) for (const toolCallId of waiting) events.push(...n.push({ type: ADK_HOST_OPEN_CALL, toolCallId }));
      events.push(...n.push({ type: "__host_complete__" }), ...n.flush());
      return events;
    };
    const events = await run({ role: "user", parts: [{ text: "Go." }] }, true);
    expect(ran).toBe(0);
    expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [], openCalls: [{ toolCallId: "c1" }, { toolCallId: "c2" }] }, finishReason: "paused" });
    const session = await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId });
    const input = createAdkInput({ clientTools: ["where"] });
    const results = ["c1", "c2"].map((toolCallId) => ({ toolCallId, content: [{ type: "text" as const, text: `of ${toolCallId}` }] }));
    const { native } = input.answers(session as adk.Session, [{ results }], { started: [] });
    for (const one of native.append) await runner.sessionService.appendEvent({ session: (await runner.sessionService.getSession({ appName: "app", userId: "u", sessionId })) as adk.Session, event: adk.createEvent(one) });
    await run(native.run.newMessage, false);
    expect(model.read).toEqual([{ result: "of c1" }, { result: "of c2" }]);
  });

const event = (id: string, parts: object[], more: object = {}) => ({ id, invocationId: "r", author: "a", timestamp: 1, content: { role: "model", parts }, ...more });
const call = (id: string) => ({ functionCall: { id, name: "where", args: {} } });

it("names only a call that waits, once, and says so when it can't", () => {
  const run = (report: unknown[], natives = [event("e", [call("c1"), call("c2")])]) => {
    const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true });
    const events = [...natives, ...report, { type: "__host_complete__" }].flatMap((one) => n.push(one));
    const reader = new Reducer();
    for (const one of events) reader.push(AgEvent.parse(one));
    expect(reader.needsResync).toBe(false);
    return { outcome: reader.result().turns.at(-1)?.outcome, notices: events.flatMap((one) => (one.type === "ext.google.unparsed" ? [one] : [])) };
  };
  const names = (...ids: unknown[]) => ids.map((toolCallId) => ({ type: ADK_HOST_OPEN_CALL, toolCallId }));
  expect(run(names("c2", "c1", "c2"))).toEqual({ outcome: { type: "paused", asks: [], openCalls: [{ toolCallId: "c1" }, { toolCallId: "c2" }] }, notices: [] });
  expect(run(names("c2")).outcome).toMatchObject({ openCalls: [{ toolCallId: "c2" }] });
  for (const id of ["zz", "", 1, null, undefined, {}]) {
    const { outcome, notices } = run(names(id));
    expect(outcome).toMatchObject({ type: "success" });
    expect(notices).toMatchObject([{ unit: "event", reason: id === "zz" ? "unplaced" : "malformed", name: ADK_HOST_OPEN_CALL }]);
  }
  const answered = event("f", [{ functionResponse: { id: "c1", name: "where", response: { ok: true } } }]);
  expect(run(names("c1"), [event("e", [call("c1")]), answered])).toMatchObject({ outcome: { type: "success" }, notices: [{ reason: "unplaced" }] });
  // A result that comes after it was named ends the wait.
  expect(run([...names("c1"), answered], [event("e", [call("c1")])]).outcome).toMatchObject({ type: "success" });
  expect(run(names("c1"), [])).toMatchObject({ notices: [{ reason: "unplaced" }] });
});

it("doesn't name a call whose details can't all be shown, also when only a part of its stream holds them", () => {
  const made = (args: unknown) => event("e", [{ functionCall: { id: "c1", name: "where", args } }]);
  const end = (natives: unknown[]) => {
    const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true });
    const events = [...natives, { type: ADK_HOST_OPEN_CALL, toolCallId: "c1" }, { type: "__host_complete__" }].flatMap((one) => n.push(one));
    return { outcome: events.flatMap((one) => (one.type === "turn.done" ? [one.outcome] : [])), notices: events.flatMap((one) => (one.type === "ext.google.unparsed" ? [one] : [])) };
  };
  const hidden = { at: new Map([["k", 1]]) };
  const refused = { outcome: [{ type: "success" }], notices: [expect.objectContaining({ unit: "event", reason: "unplaced", name: ADK_HOST_OPEN_CALL })] };
  expect(end([made(hidden)])).toEqual(refused);
  expect(end([{ ...made(hidden), partial: true }, made({ at: 1 })])).toEqual(refused);
  expect(end([made({ at: new Date(0), list: [1, null], text: "x" })])).toEqual({ outcome: [{ type: "paused", asks: [], openCalls: [{ toolCallId: "c1" }] }], notices: [] });
});

it("says it beside a long-running call that the client runs, which stays named", () => {
  const end = (...calls: [string, unknown][]) => {
    const n = createAdkNormalizer({ invokeId: "i", hostCompletion: true });
    const natives = calls.map(([id, args]) => event(`e-${id}`, [{ functionCall: { id, name: "pick", args } }], { longRunningToolIds: [id] }));
    const events = [...natives, { type: "__host_complete__" }].flatMap((one) => n.push(one));
    const reader = new Reducer();
    for (const one of events) reader.push(AgEvent.parse(one));
    expect(reader.needsResync).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [], openCalls: calls.map(([toolCallId]) => ({ toolCallId })) } });
    return events.flatMap((one) => (one.type === "ext.google.unparsed" ? [[one.unit, one.reason, one.name]] : []));
  };
  const hidden = { at: new Map([["k", 1]]) };
  const sign = ["member", "malformed", "args"];
  expect(end(["c1", { a: 1 }])).toEqual([]);
  expect(end(["c1", hidden])).toEqual([sign]);
  expect(end(["c1", hidden], ["c2", { a: 1 }], ["c3", hidden])).toEqual([sign, sign]);
});
