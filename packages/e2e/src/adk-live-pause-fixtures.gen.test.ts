/**
 * adk-live-pause-fixtures.gen.test.ts — generator for ADK live sessions in which a tool asks a person.
 *
 * NOT part of the CI gate: runs only with GEN_ADK_LIVE_PAUSE=1. It drives runLive() of the REAL @google/adk engine
 * (the e2e pin) over a scripted connection: no key, no network, no live model. The connection asks for the tools, waits
 * until ADK has given it their responses, and says that it could not. The events are written as they are (a JSON
 * round-trip) to fixtures/adk-live-pause/.
 *
 * On a live session ADK does not wait for the person: it names the call as waiting, gives the model a first response for
 * it, and goes on.
 *  - approval: a tool with `requireConfirmation`.
 *  - asks-itself: a tool that calls `requestConfirmation()` and returns words of its own.
 *  - sign-in: a tool that calls `requestCredential()`.
 *  - approval-beside-sign-in: both in one answer of the model. The turn pauses for the sign-in, not for the approval.
 *  - approval-then-interrupted, approval-then-error: as `approval`, but the person speaks in between, or the connection
 *    reports an error, before the model has said anything.
 *
 *   GEN_ADK_LIVE_PAUSE=1 npx vitest run --config ../../vitest.config.ts src/adk-live-pause-fixtures.gen.test.ts
 *
 * adk-live-pause.test.ts asserts the stream facts over the committed output.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BaseLlm, type BaseLlmConnection, type BaseTool, FunctionTool, InMemoryRunner, LiveRequestQueue, LlmAgent, type LlmResponse } from "@google/adk";
import type { JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const DIR = join(import.meta.dirname, "..", "fixtures", "adk-live-pause");
const SIGN_IN = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" };

const TOOLS: { readonly [name: string]: () => BaseTool } = {
  pay: () => new FunctionTool({ name: "pay", description: "Pay.", parameters: z.object({}), requireConfirmation: true, execute: async () => ({ paid: true }) }),
  book: () =>
    new FunctionTool({
      name: "book",
      description: "Book.",
      parameters: z.object({}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      execute: async (_args: unknown, context: any) => {
        context.requestConfirmation({ hint: "Book it?" });
        return { status: "waiting" };
      },
    }),
  read_mail: () =>
    new FunctionTool({
      name: "read_mail",
      description: "Read the mail.",
      parameters: z.object({}),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      execute: async (_args: unknown, context: any) => {
        context.requestCredential(SIGN_IN);
        return { status: "pending auth" };
      },
    }),
};

const GOES_ON: readonly LlmResponse[] = [{ content: { role: "model", parts: [{ text: "I could not do it." }] } }, { turnComplete: true }];
const INTERRUPTED: readonly LlmResponse[] = [{ interrupted: true }, { turnComplete: true }];
const FAILS: readonly LlmResponse[] = [{ errorCode: "INTERNAL", errorMessage: "The connection failed." }, { turnComplete: true }];

class ScriptedLive extends BaseLlm {
  constructor(readonly names: readonly string[], readonly end: readonly LlmResponse[]) {
    super({ model: "stub-live" });
  }
  // eslint-disable-next-line require-yield
  override async *generateContentAsync(): AsyncGenerator<LlmResponse, void> {
    throw new Error("only live connections are scripted");
  }
  override async connect(): Promise<BaseLlmConnection> {
    const { names, end } = this;
    let answered = (): void => {};
    const responses = new Promise<void>((resolve) => (answered = resolve));
    return {
      sendHistory: async () => {},
      sendRealtime: async () => {},
      close: async () => {},
      sendContent: async (content) => {
        if (content.parts?.some((p) => p.functionResponse !== undefined)) answered();
      },
      async *receive(): AsyncGenerator<LlmResponse, void> {
        yield { content: { role: "model", parts: names.map((name) => ({ functionCall: { id: `call-${name}`, name, args: {} } })) } };
        await responses;
        yield* end;
      },
    };
  }
}

async function live(names: readonly string[], end: readonly LlmResponse[]): Promise<JsonValue[]> {
  const agent = new LlmAgent({ name: "agent", model: new ScriptedLive(names, end), tools: names.map((name) => TOOLS[name]!()) });
  const runner = new InMemoryRunner({ agent });
  const { id: sessionId } = await runner.sessionService.createSession({ appName: runner.appName, userId: "user-1" });
  const queue = new LiveRequestQueue();
  queue.sendContent({ role: "user", parts: [{ text: "Go." }] });
  const events: JsonValue[] = [];
  for await (const event of runner.runLive({ userId: "user-1", sessionId, liveRequestQueue: queue })) {
    events.push(JSON.parse(JSON.stringify(event)) as JsonValue);
    if (event.turnComplete === true) {
      queue.close();
      break;
    }
  }
  return events;
}

describe.runIf(process.env["GEN_ADK_LIVE_PAUSE"] === "1")("ADK live sessions in which a tool asks a person (real @google/adk, scripted connection)", () => {
  it("writes fixtures/adk-live-pause/*.native.json", async () => {
    mkdirSync(DIR, { recursive: true });
    const runs: [string, string[], readonly LlmResponse[]][] = [
      ["approval", ["pay"], GOES_ON],
      ["asks-itself", ["book"], GOES_ON],
      ["sign-in", ["read_mail"], GOES_ON],
      ["approval-beside-sign-in", ["pay", "read_mail"], GOES_ON],
      ["approval-then-interrupted", ["pay"], INTERRUPTED],
      ["approval-then-error", ["pay"], FAILS],
    ];
    for (const [name, tools, end] of runs) {
      const events = await live(tools, end);
      expect(events.length, name).toBeGreaterThan(3);
      writeFileSync(join(DIR, `${name}.native.json`), JSON.stringify(events, null, 2) + "\n");
    }
  }, 60_000);
});
