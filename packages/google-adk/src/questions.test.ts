/**
 * What a client sees of ADK's questions (spec §8.0 item 26). An approval and a sign-in are about a tool call that waits: the
 * question names it, and the call with which ADK asks is no tool of the stream. A choice is ADK's own tool, which is a card
 * and a question.
 */
import { AgEvent, type JsonValue, reduce } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
const ev = (parts: Obj[], more: Obj = {}): Obj => ({ invocationId: "i", author: "a", content: { role: "model", parts }, ...more });
const call = (id: string, name: string, args: Obj = {}): Obj => ({ functionCall: { id, name, args } });
const reply = (id: string, name: string, response: Obj, more: Obj = {}): Obj => ({ ...ev([{ functionResponse: { id, name, response } }]), content: { role: "user", parts: [{ functionResponse: { id, name, response } }] }, ...more });
const COMPLETE: Obj = { type: "__host_complete__" };
const waiting = { id: "c1", name: "pay", args: { amount: 5 } };
const approval = ev([call("k1", "adk_request_confirmation", { originalFunctionCall: waiting, toolConfirmation: { hint: "Pay?", confirmed: false } })], { longRunningToolIds: ["k1"] });
const scheme = { authScheme: { type: "apiKey", in: "header", name: "X" }, credentialKey: "k" };
const signIn = ev([call("s1", "adk_request_credential", { functionCallId: "c1", authConfig: { ...scheme, exchangedAuthCredential: { authType: "apiKey", apiKey: "a-planted-key" } } })], { longRunningToolIds: ["s1"] });

function drive(natives: Obj[]): AgEvent[] {
  const n = createAdkNormalizer({ invokeId: "v", hostCompletion: natives.includes(COMPLETE) });
  const out = [...natives.flatMap((native) => n.push(structuredClone(native))), ...n.flush()];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  expect(reduce(out).needsResync).toBe(false);
  return out;
}
const cards = (out: AgEvent[]): string[] => out.flatMap((e) => (e.type === "tool.start" ? [String(Reflect.get(e, "name"))] : []));
const asksOf = (out: AgEvent[]): unknown[] =>
  out.flatMap((e) => {
    if (e.type !== "hitl.ask") return [];
    const { type: _type, seq: _seq, turnId: _turn, ...ask } = e;
    return [ask];
  });
const closeOf = (out: AgEvent[]): unknown => out.filter((e) => e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error").at(-1);

describe("an approval and a sign-in", () => {
  it.each<[string, Obj, Obj]>([
    ["an approval", approval, { askId: "approval_k1", kind: "approval", toolCallId: "c1", message: "Pay?", metadata: { requestCallId: "k1", confirmed: false, originalFunctionCall: waiting } }],
    ["a sign-in", signIn, { askId: "auth_s1", kind: "auth", toolCallId: "c1", authConfig: { scheme: "apiKey" }, metadata: { requestCallId: "s1", authConfig: { ...scheme, exchangedAuthCredential: { authType: "apiKey" } } } }],
  ])("%s names the call that waits, and ADK's own call is nowhere but in its metadata", (_name, request, ask) => {
    const out = drive([ev([{ functionCall: waiting }]), request, COMPLETE]);
    expect(cards(out)).toEqual(["pay"]);
    expect(asksOf(out)).toMatchObject([ask]);
    expect(closeOf(out)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [ask] } });
    const id = String(Reflect.get(Object(ask["metadata"]), "requestCallId"));
    for (const e of out) if (e.type.startsWith("tool.")) expect(JSON.stringify(e)).not.toContain(id);
    expect(JSON.stringify(out)).not.toContain("a-planted-key");
  });

  it("the answer to it is no tool's result, and ends the question", () => {
    for (const [request, id, name] of [[approval, "k1", "adk_request_confirmation"], [signIn, "s1", "adk_request_credential"]] as const) {
      const out = drive([ev([{ functionCall: waiting }]), request, reply(id, name, { confirmed: false }), COMPLETE]);
      expect(out.filter((e) => e.type === "tool.done")).toEqual([]);
      expect(closeOf(out)).not.toMatchObject({ outcome: { type: "paused" } });
    }
  });

  it("the result of the call that waits does not end it, while ADK's question has no answer", () => {
    const out = drive([ev([{ functionCall: waiting }]), signIn, reply("c1", "pay", { status: "pending" }, { actions: { requestedAuthConfigs: { c1: scheme } } }), COMPLETE]);
    expect(closeOf(out)).toMatchObject({ outcome: { type: "paused", asks: [{ toolCallId: "c1" }] } });
  });

  it("a question that names no call has no toolCallId", () => {
    const [ask] = asksOf(drive([ev([call("k1", "adk_request_confirmation", {})], { longRunningToolIds: ["k1"] }), COMPLETE]));
    expect(ask).toEqual({ askId: "approval_k1", kind: "approval", metadata: { requestCallId: "k1" } });
  });

  it("ADK asks twice about one call: two questions, each with a request of its own", () => {
    const again = ev([call("k2", "adk_request_confirmation", { originalFunctionCall: waiting })], { longRunningToolIds: ["k2"] });
    expect(asksOf(drive([ev([{ functionCall: waiting }]), approval, again, COMPLETE]))).toMatchObject([{ askId: "approval_k1", toolCallId: "c1" }, { askId: "approval_k2", toolCallId: "c1" }]);
  });
});

describe("ADK's choice tool", () => {
  const choose = (args: Obj, more: Obj = { longRunningToolIds: ["g1"] }): Obj => ev([call("g1", "get_user_choice", args)], more);
  const ask = { askId: "g1", kind: "choice", toolCallId: "g1", choices: [{ id: "0", label: "Red" }, { id: "1", label: "Blue" }] };

  it("its call is a card and a question with its options, and the turn waits", () => {
    const out = drive([choose({ options: ["Red", "Blue"] }), COMPLETE]);
    expect(cards(out)).toEqual(["get_user_choice"]);
    expect(asksOf(out)).toEqual([ask]);
    expect(closeOf(out)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [ask] } });
  });

  it("with its result the question is over", () => {
    const out = drive([choose({ options: ["Red", "Blue"] }), reply("g1", "get_user_choice", { result: "Red" }), ev([{ text: "Red it is." }], { turnComplete: true, finishReason: "STOP" }), COMPLETE]);
    expect(closeOf(out)).toMatchObject({ outcome: { type: "success" } });
  });

  it("a tool of the app with this name is an ordinary call: it is not long-running, or its options are no texts", () => {
    for (const native of [choose({ options: ["Red"] }, {}), choose({ options: [1] }), choose({ options: "Red" }), choose({})]) expect(asksOf(drive([native]))).toEqual([]);
  });
});

describe("what a question shows", () => {
  const ev = (more: Obj): Obj => ({ invocationId: "i", author: "a", ...more });
  const signIn = (oauth2: Obj): Obj => ev({ longRunningToolIds: ["k"], content: { role: "user", parts: [{ functionCall: { id: "k", name: "adk_request_credential", args: { functionCallId: "c1", authConfig: { authScheme: { type: "oauth2" }, exchangedAuthCredential: { authType: "oauth2", oauth2 } } } } }] } });
  const askOf = (native: Obj): Obj => createAdkNormalizer({ invokeId: "v" }).push(native).find((e) => e.type === "hitl.ask") as unknown as Obj;
  const ADDRESS = "https://login.example.com/auth?client_id=x&state=abc";

  it("a sign-in has the address to open in `url`, also from ADK for Python, and nothing secret comes with it", () => {
    for (const member of ["authUri", "auth_uri"]) expect(askOf(signIn({ [member]: ADDRESS, clientSecret: "PLANTED", codeVerifier: "PLANTED" }))).toMatchObject({ kind: "auth", toolCallId: "c1", url: ADDRESS });
    expect(JSON.stringify(askOf(signIn({ authUri: ADDRESS, clientSecret: "PLANTED", codeVerifier: "PLANTED" })))).not.toContain("PLANTED");
    for (const address of ["javascript:alert(1)", "data:text/html,x", "not an address", "", 7, "https://user:secret@login.example.com/a", "https://login.example.com@other.example/a"]) expect(askOf(signIn({ authUri: address }))).not.toHaveProperty("url");
    // An address that no person may open stands nowhere else in the question either, and an ordinary one stays whole.
    for (const address of ["javascript:alert(1)", "data:text/html,x"]) expect(JSON.stringify(askOf(signIn({ authUri: address })))).not.toContain(address);
    const whole = "https://login.example.com/auth?client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A8080&login_hint=me%40mail.example";
    expect(askOf(signIn({ authUri: whole }))).toMatchObject({ url: whole, metadata: { authConfig: { exchangedAuthCredential: { oauth2: { authUri: whole } } } } });
    // An address with a login in it is nowhere in the question.
    expect(JSON.stringify(askOf(signIn({ authUri: "https://user:PLANTED@login.example.com/a" })))).not.toContain("PLANTED");
  });

  it("an approval has the tool's own words, and not ADK's sentence for programmers", () => {
    const ask = (hint: string): Obj => askOf(ev({ longRunningToolIds: ["k"], content: { role: "user", parts: [{ functionCall: { id: "k", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c1", name: "pay", args: {} }, toolConfirmation: { hint, confirmed: false } } } }] } }));
    expect(ask("Pay 5 euros?")).toMatchObject({ message: "Pay 5 euros?" });
    expect(ask("Please approve or reject the tool call pay() by responding with a FunctionResponse with an expected ToolConfirmation payload.")).not.toHaveProperty("message");
  });
});

it("a tool's result that is the answer says so, and one that only asks for a yes does not", () => {
  const run = (actions: { [k: string]: JsonValue | undefined }, response: Obj = { ok: true }) => {
    const n = createAdkNormalizer({ invokeId: "v" });
    const natives: Obj[] = [{ invocationId: "i", author: "a", content: { role: "model", parts: [{ functionCall: { id: "c1", name: "pay", args: {} } }] } }, { invocationId: "i", author: "a", actions: actions as Obj, content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "pay", response } }] } }];
    return [...natives.flatMap((native) => n.push(native)), ...n.flush()].filter((e) => e.type === "tool.done");
  };
  expect(run({ skipSummarization: true })).toMatchObject([{ toolCallId: "c1", skipSummarization: true }]);
  for (const actions of [{}, { skipSummarization: false }]) expect(run(actions)[0]).not.toHaveProperty("skipSummarization");
  const waits = run({ skipSummarization: true, requestedToolConfirmations: { c1: { hint: "?", confirmed: false } } }, { error: "This tool call requires confirmation, please approve or reject." });
  for (const done of waits) expect(done).not.toHaveProperty("skipSummarization");
});
