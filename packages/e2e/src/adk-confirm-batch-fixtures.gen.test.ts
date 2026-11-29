/**
 * adk-confirm-batch-fixtures.gen.test.ts — generator for the ADK mixed
 * confirmation batch fixtures.
 *
 * NOT part of the CI gate: runs only with GEN_ADK_CONFIRM_BATCH=1. It drives
 * the REAL @google/adk engine (the e2e pin) with a STUB model — no key, no
 * network — and writes each invoke's events verbatim (JSON round-trip, the
 * same plain-JSON boundary the capture agent uses) to
 * fixtures/adk-confirm-batch/. The function responses, the stand-in for a call
 * that waits on a confirmation, and the adk_request_* calls are built by the
 * engine, not the model, so a stub model that asks for every tool at once is
 * enough to exercise them.
 *
 *  - gated-beside-plain: one model response calls a tool that requires
 *    confirmation (`delete_file`) and a plain tool (`list_files`). The host
 *    answers the `adk_request_confirmation` call with `{"confirmed": true}`
 *    in a second invoke on the same session.
 *  - credential-beside-gated: one model response calls a tool that requests
 *    an API-key credential (`read_mail`) and a tool that requires
 *    confirmation (`delete_file`). The host answers the
 *    `adk_request_credential` call with a placeholder key and the
 *    `adk_request_confirmation` call with `{"confirmed": true}`, both in the
 *    second invoke's message.
 *
 * Each run is two files, `<name>.invoke1.native.json` (the invoke that pauses)
 * and `<name>.invoke2.native.json` (the invoke whose message answers it).
 *
 *   GEN_ADK_CONFIRM_BATCH=1 npx vitest run --config ../../vitest.config.ts src/adk-confirm-batch-fixtures.gen.test.ts
 *
 * adk-confirm-batch.test.ts asserts the stream facts over the committed output.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BaseLlm, FunctionTool, InMemoryRunner, LlmAgent } from "@google/adk";
import { z } from "zod";
import type { JsonValue } from "@silverprotocol/core";

export const ADK_CONFIRM_BATCH_DIR = join(import.meta.dirname, "..", "fixtures", "adk-confirm-batch");

type Call = { id: string; name: string; args: Record<string, unknown> };

/** Asks for every call in one response; once the last content holds a functionResponse, answers "Done." */
class BatchStubModel extends BaseLlm {
  readonly #calls: Call[];
  constructor(calls: Call[]) {
    super({ model: "stub" });
    this.#calls = calls;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async *generateContentAsync(req: any): AsyncGenerator<any, void> {
    const last = (req.contents ?? []).at(-1) as { parts?: Array<{ functionResponse?: unknown }> } | undefined;
    const answered = (last?.parts ?? []).some((p) => p.functionResponse !== undefined);
    yield answered
      ? { content: { role: "model", parts: [{ text: "Done." }] }, turnComplete: true, finishReason: "STOP" }
      : { content: { role: "model", parts: this.#calls.map((functionCall) => ({ functionCall })) }, turnComplete: true };
  }
  async connect(): Promise<never> {
    throw new Error("BatchStubModel: live connections are not supported");
  }
}

const empty = z.object({});

const gatedTool = (): FunctionTool =>
  new FunctionTool({
    name: "delete_file",
    description: "Delete a file.",
    parameters: empty,
    requireConfirmation: true,
    execute: async () => ({ deleted: true }),
  });

const plainTool = (): FunctionTool =>
  new FunctionTool({
    name: "list_files",
    description: "List the files.",
    parameters: empty,
    execute: async () => ({ files: ["a.txt", "b.txt"] }),
  });

const API_KEY_AUTH = { authScheme: { type: "apiKey", in: "header", name: "X-Key" }, credentialKey: "mail-key" };

const credentialTool = (): FunctionTool =>
  new FunctionTool({
    name: "read_mail",
    description: "Read the mail.",
    parameters: empty,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    execute: async (_a: unknown, toolContext: any) => {
      const credential = toolContext.getAuthResponse(API_KEY_AUTH);
      if (credential === undefined) {
        toolContext.requestCredential(API_KEY_AUTH);
        return { status: "pending auth" };
      }
      return { messages: ["hello"] };
    },
  });

const plain = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

type Part = { functionCall?: { id?: string; name?: string; args?: Record<string, unknown> } };

/** The adk_request_* calls an invoke yielded, by name. */
function requests(events: JsonValue[], name: string): Array<{ id: string; args: Record<string, unknown> }> {
  const out: Array<{ id: string; args: Record<string, unknown> }> = [];
  for (const e of events) {
    const parts = ((e as { content?: { parts?: Part[] } }).content?.parts ?? []) as Part[];
    for (const p of parts) if (p.functionCall?.name === name && typeof p.functionCall.id === "string") out.push({ id: p.functionCall.id, args: p.functionCall.args ?? {} });
  }
  return out;
}

async function pair(calls: Call[], tools: FunctionTool[], answer: (invoke1: JsonValue[]) => Array<Record<string, unknown>>): Promise<[JsonValue[], JsonValue[]]> {
  const agent = new LlmAgent({ name: "agent", model: new BatchStubModel(calls), instruction: "Use the tools.", tools });
  const runner = new InMemoryRunner({ agent });
  const s = await runner.sessionService.createSession({ appName: runner.appName, userId: "user-1" });
  const go = async (parts: Array<Record<string, unknown>>): Promise<JsonValue[]> => {
    const out: JsonValue[] = [];
    for await (const ev of runner.runAsync({ userId: "user-1", sessionId: s.id, newMessage: { role: "user", parts }, runConfig: { maxLlmCalls: 8 } })) {
      out.push(plain(ev));
    }
    return out;
  };
  const invoke1 = await go([{ text: "Go." }]);
  const parts = answer(invoke1);
  expect(parts.length).toBeGreaterThan(0);
  const invoke2 = await go(parts);
  return [invoke1, invoke2];
}

const confirmAnswers = (invoke1: JsonValue[]) =>
  requests(invoke1, "adk_request_confirmation").map((r) => ({ functionResponse: { id: r.id, name: "adk_request_confirmation", response: { confirmed: true } } }));

/** The host's answer to each credential request: the requested auth config with the exchanged credential added. */
const credentialAnswers = (invoke1: JsonValue[]) =>
  requests(invoke1, "adk_request_credential").map((r) => ({
    functionResponse: {
      id: r.id,
      name: "adk_request_credential",
      response: { ...(r.args["auth_config"] as Record<string, unknown>), exchangedAuthCredential: { authType: "apiKey", apiKey: "SEED_api_key_value" } },
    },
  }));

function write(name: string, [invoke1, invoke2]: [JsonValue[], JsonValue[]]): void {
  writeFileSync(join(ADK_CONFIRM_BATCH_DIR, `${name}.invoke1.native.json`), JSON.stringify(invoke1, null, 2) + "\n");
  writeFileSync(join(ADK_CONFIRM_BATCH_DIR, `${name}.invoke2.native.json`), JSON.stringify(invoke2, null, 2) + "\n");
}

describe.runIf(process.env["GEN_ADK_CONFIRM_BATCH"] === "1")("ADK mixed confirmation batch fixtures (real @google/adk, stub model)", () => {
  it("writes fixtures/adk-confirm-batch/*.native.json", async () => {
    mkdirSync(ADK_CONFIRM_BATCH_DIR, { recursive: true });
    const gp = await pair(
      [
        { id: "call-delete", name: "delete_file", args: {} },
        { id: "call-list", name: "list_files", args: {} },
      ],
      [gatedTool(), plainTool()],
      confirmAnswers,
    );
    const cg = await pair(
      [
        { id: "call-mail", name: "read_mail", args: {} },
        { id: "call-delete", name: "delete_file", args: {} },
      ],
      [credentialTool(), gatedTool()],
      (i1) => [...credentialAnswers(i1), ...confirmAnswers(i1)],
    );
    for (const [a, b] of [gp, cg]) {
      expect(a.length).toBeGreaterThan(0);
      expect(b.length).toBeGreaterThan(0);
    }
    write("gated-beside-plain", gp);
    write("credential-beside-gated", cg);
  }, 120_000);
});
