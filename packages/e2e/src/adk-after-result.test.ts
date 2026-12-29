/**
 * The server stops when our stream has just shown a tool's result. ADK's runner saves an event before it hands it over,
 * so the result is in the session by then. Run with ADK's session in memory and with the one that writes to a file.
 */
import { mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BaseLlm, type BaseSessionService, createEvent, FunctionTool, InMemorySessionService, LlmAgent, LogLevel, Runner, setLogLevel, SqliteSessionService, type BaseLlmConnection, type LlmRequest, type LlmResponse } from "@google/adk";
import { AgInputRefusedError, type JsonValue } from "@silverprotocol/core";
import { createAdkInput, createAdkNormalizer } from "@silverprotocol/google-adk";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { problemsAfterTheResult, type RestartSceneAfterTheResult, SAVED } from "./restart-cases.js";

setLogLevel(LogLevel.ERROR);
/** With the old yes, given to ADK past the converter, which refuses it. */
type Scene = RestartSceneAfterTheResult & { oldYes(): Promise<{ runs: number }> };
type Run = Pick<Parameters<Runner["runAsync"]>[0], "newMessage" | "invocationId">;
const KEY = { appName: "app", userId: "u", sessionId: "s" };
const folder = mkdtempSync(join(tmpdir(), "adk-after-result-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));
let files = 0;

/** A session service, and what a new server finds of it: a copy of what is saved at this moment. */
const STORES = {
  "in memory": () => {
    const service = new InMemorySessionService();
    return {
      service: service as BaseSessionService,
      saved: async (): Promise<BaseSessionService> => {
        const found = structuredClone(await service.getSession(KEY));
        const copy = new InMemorySessionService();
        await copy.createSession(KEY);
        for (const event of found?.events ?? []) await copy.appendEvent({ session: (await copy.getSession(KEY))!, event });
        return copy;
      },
    };
  },
  "in a file": () => {
    const file = join(folder, `${files++}.db`);
    return {
      service: new SqliteSessionService(file) as BaseSessionService,
      saved: async (): Promise<BaseSessionService> => {
        const copy = join(folder, `${files++}.db`);
        copyFileSync(file, copy);
        return new SqliteSessionService(copy);
      },
    };
  },
};

async function scene(store: keyof typeof STORES, resumable: boolean): Promise<Scene> {
  let [ran, seen] = [0, ""];
  class Scripted extends BaseLlm {
    constructor() {
      super({ model: "scripted" });
    }
    override async *generateContentAsync(request: LlmRequest): AsyncGenerator<LlmResponse, void> {
      seen = JSON.stringify(request.contents);
      yield { content: { role: "model", parts: [seen.includes("functionCall") ? { text: "Done." } : { functionCall: { id: "c1", name: "pay", args: { amount: 1 } } }] } };
    }
    override connect(): Promise<BaseLlmConnection> {
      throw new Error("not a live model");
    }
  }
  const runOn = (sessionService: BaseSessionService, args: Run) => {
    const pay = new FunctionTool({ name: "pay", description: "pay", parameters: z.object({ amount: z.number() }), requireConfirmation: true, execute: async () => (ran++, { text: SAVED }) });
    const agent = new LlmAgent({ name: "writer", model: new Scripted(), tools: [pay] });
    return new Runner({ appName: "app", sessionService, agent, ...(resumable ? { resumabilityConfig: { isResumable: true } } : {}) }).runAsync({ userId: "u", sessionId: "s", ...args });
  };
  const input = createAdkInput({ resumable });
  const { service, saved } = STORES[store]();
  await service.createSession(KEY);
  for await (const _ of runOn(service, { newMessage: { role: "user", parts: [{ text: "Go." }] } }));
  const before = (await service.getSession(KEY))!;
  const [asked] = input.openAsks(before);

  // The stop: our stream has the result, and nobody asks ADK for more.
  let after: BaseSessionService | undefined;
  let shown = "";
  const n = createAdkNormalizer({ hostCompletion: true });
  for await (const event of runOn(service, input.answers(before, [{ answers: [{ askId: asked!.ask.askId, status: "resolved" }] }], { started: [] }).native.run)) {
    const done = n.push(event).find((e) => e.type === "tool.done" && e.outcome === "ok");
    if (done === undefined) continue;
    shown = JSON.stringify(done).includes(SAVED) ? SAVED : "";
    after = await saved();
    break;
  }
  if (after === undefined || shown === "") throw new Error("the stream has to show the result before the stop");
  const [server, runs] = [after, ran];
  let session = (await server.getSession(KEY))!;
  const go = async (args: Run) => {
    const start = ran;
    const events = createAdkNormalizer({ hostCompletion: true });
    const outcomes: JsonValue[] = [];
    for await (const event of runOn(server, args)) for (const e of events.push(event)) if (e.type === "tool.done" && e.toolCallId === "c1") outcomes.push(e.outcome ?? null);
    session = (await server.getSession(KEY))!;
    const last = outcomes.at(-1);
    return { runs: ran - start, modelSaw: seen, closedAs: typeof last === "string" ? last : undefined };
  };
  const written = { newMessage: { role: "user", parts: [{ text: "Go on." }] } };
  return {
    before: { runs, shown },
    open: input.openAsks(session),
    saved: { text: SAVED },
    check: (given, host) => input.check(session, given, host),
    resume: async (given, host) => {
      // Nothing is open, so going on is a run of its own; a resumable runner resumes the one that was cut off.
      if (input.openAsks(session).length === 0 && given.length === 0) return go(resumable ? { invocationId: asked!.pause! } : written);
      const { native } = input.answers(session, given, host);
      for (const event of native.append) await server.appendEvent({ session, event: createEvent(event) });
      return go(native.run);
    },
    nextMessage: () => go(written),
    oldYes: async () => {
      expect(() => input.answers(session, [{ answers: [{ askId: asked!.ask.askId, status: "resolved" }] }], { started: [] })).toThrow(AgInputRefusedError);
      return go({ newMessage: { role: "user", parts: [{ functionResponse: { id: asked!.ask.toolCallId!, name: "adk_request_confirmation", response: { confirmed: true } } }] } });
    },
  };
}

describe.each(["in memory", "in a file"] as const)("the server stops when ADK's result has just been shown, with a session %s", (store) => {
  it.each([false, true])("nothing is open, and nothing runs again (resumable: %s)", async (resumable) => {
    expect((await scene(store, resumable)).open).toEqual([]);
    expect(await problemsAfterTheResult(() => scene(store, resumable))).toEqual([]);
  });

  it.each([false, true])("also not when the old yes goes to ADK past the converter (resumable: %s)", async (resumable) => {
    expect((await (await scene(store, resumable)).oldYes()).runs).toBe(0);
  });
});
