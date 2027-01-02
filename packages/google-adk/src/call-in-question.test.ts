// A person has to read the same arguments in the question as on the call's card.
import { HOST_ASK } from "@silverprotocol/core";
import { expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

const SECRET = ["Mango", "7x2"].join("");
const KEY = ["sk", "abcdefghijklmnopqrstuvwx1234567890"].join("-");
const event = (id: string, parts: unknown[], more: object = {}) => ({ id, invocationId: "i", author: "a", timestamp: 1, content: { role: "model", parts }, ...more });
it("the call in a question holds its arguments as the card does, live and in the paused turn", () => {
  const args = { url: `https://me:${SECRET}@a.example/x`, key: KEY, list: [{ to: `see https://me:${SECRET}@b.example` }] };
  const request = { functionCall: { id: "r", name: "adk_request_confirmation", args: { originalFunctionCall: { id: "c", name: "open", args }, toolConfirmation: { hint: `Open https://me:${SECRET}@a.example/x?`, confirmed: false } } } };
  const asked = event("2", [request], { longRunningToolIds: ["r"] });
  for (const natives of [[event("1", [{ functionCall: { id: "c", name: "open", args } }]), asked], [asked]]) {
    const n = createAdkNormalizer({ invokeId: "x", hostCompletion: true });
    const events = [...natives, { type: "__host_complete__" }].flatMap((one) => n.push(one as never));
    const question = events.find((e) => e.type === "hitl.ask");
    expect(question).toMatchObject({ message: expect.not.stringContaining(SECRET), metadata: { originalFunctionCall: { id: "c", name: "open", args } } });
    expect(events.find((e) => e.type === "turn.done")).toMatchObject({ outcome: { asks: [{ message: expect.not.stringContaining(SECRET), metadata: { originalFunctionCall: { args } } }] } });
  }
});

it("the words of ADK's own request for an answer are the same in the question and on its card, and what comes back stays", () => {
  const ask = (message: string) => {
    const n = createAdkNormalizer({ invokeId: "x", hostCompletion: true });
    const natives = [event("1", [{ functionCall: { id: "r", name: "adk_request_input", args: { message, payload: { key: KEY } } } }], { longRunningToolIds: ["r"] }), { type: "__host_complete__" }];
    return natives.flatMap((one) => n.push(one as never));
  };
  const out = ask(`Open https://me:${SECRET}@a.example/x with ${KEY}?`);
  const question = out.find((e) => e.type === "hitl.ask");
  const message = question?.type === "hitl.ask" ? question.message : undefined;
  expect(message).toContain("[removed]");
  expect(message).not.toContain(KEY);
  expect(JSON.stringify(out)).not.toContain(SECRET);
  expect(out.find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: { message, payload: { key: KEY } } });
  for (const words of ["Pay 12.50 \u20ac to \"Anna & Co.\"?\nIt can't be undone.", "Write to me@a.example at 12:30?"]) expect(ask(words).find((e) => e.type === "tool.args.assembled")).toMatchObject({ input: { message: words } });
});

it("the link that a person opens to sign in and the words of the permissions stay whole", () => {
  const open = `https://a.example/authorize?client_id=c&state=${"x1".repeat(20)}`;
  const scheme = { type: "oauth2", flows: { authorizationCode: { authorizationUrl: open, tokenUrl: "https://a.example/token", scopes: { read: "Read your mail", write: "Write your mail" } } } };
  const args = { functionCallId: "c", authConfig: { authScheme: scheme, exchangedAuthCredential: { authType: "oauth2", oauth2: { authUri: open } } } };
  const n = createAdkNormalizer({ invokeId: "x", hostCompletion: true });
  const out = [event("1", [{ functionCall: { id: "c", name: "open", args: {} } }]), event("2", [{ functionCall: { id: "r", name: "adk_request_credential", args } }], { longRunningToolIds: ["r"] })].flatMap((one) => n.push(one as never));
  expect(out.find((e) => e.type === "hitl.ask")).toMatchObject({ url: open, metadata: { authConfig: { authScheme: scheme } } });
});

it("an app's own question about a call whose card lacks a part says so and offers no choice for later calls", () => {
  const nested = (levels: number): unknown => (levels === 0 ? "x" : [nested(levels - 1)]);
  const question = { askId: "mine", kind: "approval", toolCallId: "c", message: "Pay Ann?", grantModes: [{ id: "always", label: "Always" }] };
  const asked = (args: unknown, isFirst = false, more: object = {}) => {
    const n = createAdkNormalizer({ invokeId: "x", hostCompletion: true });
    const [card, report] = [event("1", [{ functionCall: { id: "c", name: "pay", args } }]), { type: HOST_ASK, ask: question, toolName: "pay", ...more }];
    const events = [...(isFirst ? [report, card] : [card, report]), { type: "__host_complete__" }].flatMap((one) => n.push(one as never));
    const done = events.find((e) => e.type === "turn.done");
    return [events.find((e) => e.type === "hitl.ask"), (done as unknown as { outcome: { asks: unknown[] } }).outcome.asks[0]];
  };
  for (const one of asked({ amount: 1 })) expect(one).toMatchObject({ message: "Pay Ann?", grantModes: question.grantModes });
  for (const one of asked({ room: nested(1_100) })) {
    expect(one).toMatchObject({ message: "Pay Ann?\nNot all details of this call can be shown. If you say yes, it runs with those too." });
    expect(one).not.toHaveProperty("grantModes");
  }
  // Nobody can know it before the card comes. An answer is held against the paused turn's copy.
  for (const more of [{}, { duringRun: true }]) {
    const [live, paused] = asked({ room: nested(1_100) }, true, more);
    expect(live).toMatchObject({ message: "Pay Ann?", grantModes: question.grantModes });
    expect(paused).toMatchObject({ message: "Pay Ann?\nNot all details of this call can be shown. If you say yes, it runs with those too." });
    expect(paused).not.toHaveProperty("grantModes");
    for (const one of asked({ amount: 1 }, true, more)) expect(one).toMatchObject({ message: "Pay Ann?", grantModes: question.grantModes });
  }
});
