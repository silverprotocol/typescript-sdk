/**
 * What the converter never does with an odd or hostile input: it gives back nothing of a sign-in's secrets, takes no
 * yes but the user's, and throws nothing but its own error. And the plugin's example in the README, as printed.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as adk from "@google/adk";
import { type AgGiven, type AgHostWord, AgInputRefusedError, type AgPendingAsk, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkInput } from "./index.js";
import { createAdkPlugin } from "./plugin.js";

type Obj = { [k: string]: JsonValue };
const NOBODY: AgHostWord = { started: [] };
const ev = (id: string, author: string, part: Obj, extra: Obj = {}): Obj => ({ id, invocationId: "i", author, content: { role: author === "user" ? "user" : "model", parts: [part] }, ...extra });
const made = (id: string, name: string, args: Obj = {}): Obj => ({ functionCall: { id, name, args } });
const answer = (response: Obj, name = "adk_request_confirmation"): Obj => ({ functionResponse: { id: "r1", name, response } });
const PAY = [ev("e1", "a", made("c1", "pay", { amount: 1 })), ev("e2", "a", made("r1", "adk_request_confirmation", { originalFunctionCall: { id: "c1", name: "pay", args: { amount: 1 } }, toolConfirmation: { confirmed: false, hint: "Pay?" } }), { longRunningToolIds: ["r1"] })];
const session = (...events: Obj[]) => ({ id: "s1", events });
const plugin = createAdkPlugin({ secret: "s".repeat(32) });
const INPUTS = [["alone", createAdkInput({ clientTools: ["pick"] })], ["with the plugin", createAdkInput({ clientTools: ["pick"], plugin, editFits: () => true })]] as const;
const errorOf = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return undefined;
};

describe.each(INPUTS)("the converter %s", (_name, input) => {
  const yes = (more: Obj = {}): AgGiven[] => [{ answers: [{ askId: input.openAsks(session(...PAY))[0]!.ask.askId, status: "resolved", ...more }] }];

  it("a value that JSON can't hold takes no question away, and each can be answered", () => {
    const asks = (id: string, args: Record<string, unknown>) => {
      const request = ev(`e-${id}`, "a", made(`r-${id}`, "adk_request_confirmation", { toolConfirmation: { hint: "Pay?", confirmed: false } }), { longRunningToolIds: [`r-${id}`] });
      Object.assign((request["content"] as { parts: { functionCall: { args: object } }[] }).parts[0]!.functionCall.args, { originalFunctionCall: { id, name: "pay", args } });
      return request;
    };
    const pause = session(asks("c1", { amount: 1 }), asks("c2", { amount: 10n }), asks("c3", { amount: 3 }));
    const open = input.openAsks(pause);
    expect(open.map(({ toolCall }) => toolCall)).toEqual([{ name: "pay", input: { amount: 1 } }, { name: "pay", input: { amount: "10" } }, { name: "pay", input: { amount: 3 } }]);
    expect(open.map(({ ask }) => ask.message)).toEqual(["Pay?", "Pay?", "Pay?"]);
    const given: AgGiven[] = [{ answers: open.map(({ ask }, i) => ({ askId: ask.askId, status: i === 1 ? "declined" : "resolved" })) }];
    const { parts } = input.answers(pause, given, NOBODY).native.run.newMessage;
    expect(parts).toMatchObject([{ functionResponse: { id: "r-c1", response: { confirmed: true } } }, { functionResponse: { id: "r-c2", response: { confirmed: false } } }, { functionResponse: { id: "r-c3", response: { confirmed: true } } }]);
  });
  it("gives back no secret of a sign-in: not as open, missing or waiting, and not on its error", () => {
    const SECRETS = ["PLANTEDSECRET", "PLANTEDACCESS", "PLANTEDREFRESH"];
    const config = { credentialKey: "k", authScheme: { type: "oauth2" }, rawAuthCredential: { authType: "oauth2", oauth2: { clientId: "id", clientSecret: SECRETS[0]! } }, exchangedAuthCredential: { authType: "oauth2", oauth2: { authUri: "https://x.example/a", accessToken: SECRETS[1]!, refreshToken: SECRETS[2]! } } };
    const asked = session(ev("e1", "a", made("c1", "mail")), ev("e2", "a", made("r1", "adk_request_credential", { functionCallId: "c1", authConfig: config }), { longRunningToolIds: ["r1"] }));
    const open = input.openAsks(asked);
    const { missing, waiting } = input.check(asked, [], NOBODY);
    const error = errorOf(() => input.answers(asked, [], NOBODY));
    expect(error).toBeInstanceOf(AgInputRefusedError);
    // The same public form everywhere, which an app shows to a client.
    expect(open).toHaveLength(1);
    expect([missing, waiting, (error as AgInputRefusedError).missing]).toEqual([open, open, open]);
    for (const secret of SECRETS) expect(JSON.stringify([open, missing, waiting, error, Object.entries(error as object), String(error)])).not.toContain(secret);
  });

  it("an answer and a result beside a value that JSON can't hold still count", () => {
    const paid = (result: unknown): object => ({ ...ev("e4", "a", {}), content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "pay", response: { result } } }] } });
    const after = (...events: object[]) => input.openAsks({ id: "s1", events: [...PAY, ...events] });
    expect(after()).toHaveLength(1);
    expect(after({ ...ev("e3", "user", answer({ confirmed: false })), customMetadata: { at: 10n } }, paid("no"))).toEqual([]);
    expect(after({ ...ev("e3", "user", answer({ confirmed: true })), customMetadata: { at: 10n } })).toMatchObject([{ mayHaveRun: true }]);
    expect(after(ev("e3", "user", answer({ confirmed: true })), paid(10n))).toEqual([]);
  });

  it("asks again with the arguments as ADK's session holds them, since ADK compares them with its own call", () => {
    const args = { amount: 10n, on: new Date(0) };
    const request = { ...PAY[1]!, content: { role: "model", parts: [{ functionCall: { id: "r1", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c1", name: "pay", args }, toolConfirmation: { hint: "Pay?", confirmed: false } } } }] } };
    const pause = { id: "s1", events: [PAY[0], request, ev("e3", "user", answer({ confirmed: true }))] };
    const { native, report } = input.askAgain(pause, [input.openAsks(pause)[0]!.key]);
    expect(native.append[0]!.content.parts).toMatchObject([{ functionCall: { args: { originalFunctionCall: { id: "c1", name: "pay", args }, toolConfirmation: { confirmed: false } } } }]);
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
    expect(JSON.stringify(report)).toContain('"args":{"amount":"10","on":"1970-01-01T00:00:00.000Z"}');
    expect(request.content.parts[0]!.functionCall.args.toolConfirmation.hint).toBe("Pay?");
  });

  it("takes an answer to ADK's question from the user alone, as ADK does", () => {
    const open = input.openAsks(session(...PAY));
    for (const confirmed of [true, false]) {
      const said = session(...PAY, ev("e3", "a", answer({ confirmed })), ev("e4", "remote", answer({ confirmed })));
      expect(input.openAsks(said)).toEqual(open);
      expect(input.answers(said, yes(), NOBODY).native.run.newMessage.parts).toMatchObject([{ functionResponse: { id: "r1", response: { confirmed: true } } }]);
    }
    // The user's own yes: the call may have run, and it is no question any more.
    expect(input.openAsks(session(...PAY, ev("e3", "user", answer({ confirmed: true }))))).toMatchObject([{ mayHaveRun: true }]);
    // ADK closes the questions of an aborted run in the agent's name. That is never a yes.
    for (const response of [{ error: "aborted" }, { confirmed: true }] as Obj[]) expect(input.openAsks(session(...PAY, ev("e3", "a", answer(response), { errorCode: "INVOCATION_ABORTED" })))).toEqual([]);
  });

  it("keeps the call of a client's tool open whose id begins like one of its own questions", () => {
    const pause = session(ev("e1", "a", { functionCall: { id: "again-1", name: "pick", args: {} } }, { longRunningToolIds: ["again-1"] }), ev("e2", "a", made("again-2", "pick"), { longRunningToolIds: ["again-2"] }));
    expect(input.openAsks(pause).map(({ ask }) => ask.toolCallId)).toEqual(["again-1", "again-2"]);
    expect(input.check(pause, [{ results: [{ toolCallId: "again-1", content: [] }] }], NOBODY).missing).toHaveLength(1);
  });

  it("throws nothing for a wide, deep or empty input, and refuses what it can't read", () => {
    let deep: JsonValue = 1;
    for (let i = 0; i < 20_000; i++) deep = [deep];
    const pick = session(ev("e1", "a", made("p1", "pick"), { longRunningToolIds: ["p1"] }));
    const many = (length: number, one: JsonValue): JsonValue[] => Array.from({ length }, () => one);
    const codes = (pause: ReturnType<typeof session>, given: unknown, host: unknown = NOBODY): string[] => [...new Set(input.check(pause, given as AgGiven[], host as AgHostWord).refused.map(({ code }) => code))];
    expect(codes(session(...PAY), yes({ reply: many(130_000, 1) }))).toEqual(["edit-not-applicable"]);
    expect(codes(session(...PAY), yes({ reply: deep }))).toEqual(["malformed"]);
    expect(() => codes(session(...PAY), [{ messages: many(200_000, 1) }])).not.toThrow();
    expect(codes(pick, [{ results: [{ toolCallId: "p1", content: [], structuredContent: deep }] }])).toEqual(["malformed"]);
    const key = input.openAsks(session(...PAY))[0]!.key;
    for (const outcome of [undefined, () => 1, deep]) expect(codes(session(...PAY), [], { started: [], finished: [{ key, outcome }] })).toEqual(["malformed"]);
    expect(codes(session(...PAY), [], { started: [], finished: [{ key, outcome: null }] })).toEqual([]);
    expect(errorOf(() => input.messages(null as unknown as []))).toMatchObject({ refused: [{ path: ["messages"], code: "malformed" }] });
    expect(input.settings(undefined as unknown as Parameters<typeof input.settings>[0])).toEqual({ native: {}, notApplied: [], report: [] });
  });
});

it("the plugin's example in the README: changed arguments that fit run in place of the model's, and others are refused", async () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const [printed, ...more] = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? "").filter((code) => code.includes("createAdkPlugin("));
  expect(more).toEqual([]);
  const ran: unknown[] = [];
  class Scripted extends adk.BaseLlm {
    private calls = 0;
    constructor() {
      super({ model: "scripted" });
    }
    async *generateContentAsync(): AsyncGenerator<adk.LlmResponse, void> {
      yield { content: { role: "model", parts: this.calls++ === 0 ? [{ functionCall: { id: "c1", name: "pay", args: { amount: 1 } } }] : [{ text: "ok" }] } };
    }
    async connect(): Promise<never> {
      throw new Error("not live");
    }
  }
  const pay = new adk.FunctionTool({ name: "pay", description: "pay", requireConfirmation: true, execute: (args: unknown) => (ran.push(args), { paid: true }) });
  const names = {
    InMemoryRunner: adk.InMemoryRunner, createAdkInput, createAdkPlugin, secret: "s".repeat(32),
    agent: new adk.LlmAgent({ name: "a", model: new Scripted(), tools: [pay] }),
    schemas: { pay: { safeParse: (args: { amount?: unknown }) => ({ success: typeof args.amount === "number" }) } },
  };
  const body = stripTypeScriptTypes(printed ?? "").replace(/^import .*$/gm, "");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const example = new Function(...Object.keys(names), `${body}\nreturn { runner, input };`) as (...given: unknown[]) => { runner: adk.InMemoryRunner; input: ReturnType<typeof createAdkInput> };
  const { runner, input } = example(...Object.values(names));
  const { id: sessionId } = await runner.sessionService.createSession({ appName: runner.appName, userId: "u" });
  const run = async (given: object): Promise<void> => {
    for await (const _ of runner.runAsync({ userId: "u", sessionId, ...given } as Parameters<typeof runner.runAsync>[0]));
  };
  await run({ newMessage: { role: "user", parts: [{ text: "go" }] } });
  const stored = (await runner.sessionService.getSession({ appName: runner.appName, userId: "u", sessionId }))!;
  const [asked] = input.openAsks(stored) as AgPendingAsk[];
  const reply = (amount: JsonValue): AgGiven[] => [{ answers: [{ askId: asked!.ask.askId, status: "resolved", reply: { amount } }] }];
  expect(input.check(stored, reply("much"), NOBODY).refused).toMatchObject([{ code: "edit-not-applicable" }]);
  await run(input.answers(stored, reply(7), NOBODY).native.run);
  expect(ran).toEqual([{ amount: 7 }]);
});
