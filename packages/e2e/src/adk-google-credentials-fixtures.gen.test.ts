/**
 * adk-google-credentials-fixtures.gen.test.ts — generator for the ADK Google
 * credential resume fixture.
 *
 * NOT part of the CI gate: runs only with GEN_ADK_GOOGLE_CREDENTIALS=1. It
 * drives the REAL @google/adk engine (the e2e pin) with a STUB model — no key,
 * no network — and writes each invoke's events verbatim (JSON round-trip, the
 * same plain-JSON boundary the capture agent uses) to
 * fixtures/adk-google-credentials/.
 *
 *  - oauth-exchange: a `GoogleTool` with an OAuth client asks for a
 *    credential; the host answers the `adk_request_credential` call with an
 *    authorization response, and ADK exchanges it at Google's token endpoint
 *    and stores the resulting credential in session state, under a key ADK
 *    reserves for itself, before the tool runs. The token endpoint is the one
 *    request this file answers itself (a stubbed `fetch`); every value it
 *    returns, and every client value, is a visibly synthetic `SYNTHETIC_…`
 *    string. Nothing here is, or was derived from, a real credential.
 *
 * Each run is two files, `<name>.invoke1.native.json` (the invoke that pauses)
 * and `<name>.invoke2.native.json` (the invoke whose message answers it).
 *
 *   GEN_ADK_GOOGLE_CREDENTIALS=1 npx vitest run --config ../../vitest.config.ts src/adk-google-credentials-fixtures.gen.test.ts
 *
 * adk-google-credentials.test.ts asserts the stream facts over the committed
 * output.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BaseGoogleCredentialsConfig, BaseLlm, GoogleTool, InMemoryRunner, LlmAgent } from "@google/adk";
import { z } from "zod";
import type { JsonValue } from "@silverprotocol/core";

export const ADK_GOOGLE_CREDENTIALS_DIR = join(import.meta.dirname, "..", "fixtures", "adk-google-credentials");

export const SYNTHETIC = {
  clientId: "SYNTHETIC_client_id",
  clientSecret: "SYNTHETIC_client_secret",
  authCode: "SYNTHETIC_auth_code",
  accessToken: "SYNTHETIC_access_token",
  refreshToken: "SYNTHETIC_refresh_token",
} as const;

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

/** Calls the tool once; once the last content holds its result, answers "Done." */
class OneCallStubModel extends BaseLlm {
  constructor() {
    super({ model: "stub" });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async *generateContentAsync(req: any): AsyncGenerator<any, void> {
    const last = (req.contents ?? []).at(-1) as { parts?: Array<{ functionResponse?: { name?: string } }> } | undefined;
    const answered = (last?.parts ?? []).some((p) => p.functionResponse?.name === "list_files");
    yield answered
      ? { content: { role: "model", parts: [{ text: "Done." }] }, turnComplete: true, finishReason: "STOP" }
      : { content: { role: "model", parts: [{ functionCall: { id: "call-list", name: "list_files", args: {} } }] }, turnComplete: true };
  }
  async connect(): Promise<never> {
    throw new Error("OneCallStubModel: live connections are not supported");
  }
}

const plain = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

type Part = { functionCall?: { id?: string; name?: string; args?: Record<string, unknown> } };
type Obj = Record<string, unknown>;

/** The host's answer: the requested auth config with the authorization response the OAuth callback would carry. */
function credentialAnswer(invoke1: JsonValue[]): Obj {
  const call = invoke1
    .flatMap((e) => ((e as { content?: { parts?: Part[] } }).content?.parts ?? []) as Part[])
    .map((p) => p.functionCall)
    .find((c) => c?.name === "adk_request_credential");
  expect(call?.id).toBeTypeOf("string");
  const authConfig = (call!.args!["authConfig"] ?? call!.args!["auth_config"]) as Obj;
  const requested = (authConfig["exchangedAuthCredential"] ?? authConfig["exchanged_auth_credential"]) as Obj;
  const oauth2 = requested["oauth2"] as Obj;
  const state = oauth2["state"];
  expect(state).toBeTypeOf("string");
  const authResponseUri = `https://localhost/callback?code=${SYNTHETIC.authCode}&state=${encodeURIComponent(String(state))}`;
  return {
    functionResponse: {
      id: call!.id,
      name: "adk_request_credential",
      response: { ...authConfig, exchangedAuthCredential: { ...requested, oauth2: { ...oauth2, authResponseUri } } },
    },
  };
}

describe.runIf(process.env["GEN_ADK_GOOGLE_CREDENTIALS"] === "1")("ADK Google credential resume fixtures (real @google/adk, stub model)", () => {
  const realFetch = globalThis.fetch;
  let tokenRequests = 0;
  beforeAll(() => {
    globalThis.fetch = async (url: string | URL | Request): Promise<Response> => {
      if (String(url).startsWith(TOKEN_ENDPOINT)) {
        tokenRequests++;
        const body = { access_token: SYNTHETIC.accessToken, refresh_token: SYNTHETIC.refreshToken, expires_in: 3600, token_type: "Bearer" };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`adk-google-credentials generator: unexpected request to ${String(url)}`);
    };
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  it("writes fixtures/adk-google-credentials/*.native.json", async () => {
    mkdirSync(ADK_GOOGLE_CREDENTIALS_DIR, { recursive: true });
    const tool = new GoogleTool({
      name: "list_files",
      description: "List the files.",
      parameters: z.object({}),
      credentialsConfig: new BaseGoogleCredentialsConfig({
        clientId: SYNTHETIC.clientId,
        clientSecret: SYNTHETIC.clientSecret,
        scopes: ["https://www.googleapis.com/auth/drive.readonly"],
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      execute: async ({ credentials }: any) => ({ files: ["a.txt"], authorized: typeof credentials?.token === "string" }),
    });
    const runner = new InMemoryRunner({ agent: new LlmAgent({ name: "agent", model: new OneCallStubModel(), instruction: "Use the tools.", tools: [tool] }) });
    const s = await runner.sessionService.createSession({ appName: runner.appName, userId: "user-1" });
    const go = async (parts: Obj[]): Promise<JsonValue[]> => {
      const out: JsonValue[] = [];
      for await (const ev of runner.runAsync({ userId: "user-1", sessionId: s.id, newMessage: { role: "user", parts }, runConfig: { maxLlmCalls: 8 } })) {
        out.push(plain(ev));
      }
      return out;
    };
    const invoke1 = await go([{ text: "List my files." }]);
    const invoke2 = await go([credentialAnswer(invoke1)]);
    expect(tokenRequests).toBe(1);
    expect(invoke1.length).toBeGreaterThan(0);
    expect(invoke2.length).toBeGreaterThan(0);
    writeFileSync(join(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke1.native.json"), JSON.stringify(invoke1, null, 2) + "\n");
    writeFileSync(join(ADK_GOOGLE_CREDENTIALS_DIR, "oauth-exchange.invoke2.native.json"), JSON.stringify(invoke2, null, 2) + "\n");
  }, 120_000);
});
