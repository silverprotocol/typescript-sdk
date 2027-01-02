/** The words of a question: no login and no known key goes out, a person sees that something stood there, and plain words stay. */
import { expect, it } from "vitest";
import type { AgPausedAsk } from "./agjson.js";
import { publicErrorText } from "./error-text.js";
import { AgInputRefusedError, checkAnswerSet } from "./input-converter.js";
import { withGrantModes } from "./grant-modes.js";
import { HOST_ASK, readHostReport } from "./host-report.js";
import { NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT } from "./not-all-shown.js";
import { publicAsk, publicAskText, publicAskSchema, publicAskAddresses } from "./public-ask.js";

const secret = ["Mango", "7x2"].join("");
const key = ["sk-proj-AbCdEf12345", `67890abcdEFGHij${secret}`].join("");
const ask = (more: Partial<AgPausedAsk>): AgPausedAsk => ({ askId: "q", kind: "approval", ...more });
const PLAIN = [
  "Pay Ann 5 EUR for the room (ref 12:30@hall)?", "Mail me@a.example: \u201chi\u201d?\n\n  - two blanks  \ttab ", "Delete https://a.example/@me/x?page=2#top?", "", " ", "Passwort \u00e4ndern?", "\u627f\u8a8d\u3057\u307e\u3059\u304b\uff1f", "Run `npm i react@18.2.0`?",
  "Sign in at https://login.example/o?client_id=abc&state=xyz123&redirect_uri=https%3A%2F%2Fa.example%2Fcb",
  NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT, `Run it?\n${NOT_ALL_SHOWN}`,
];

it.each(PLAIN)("plain words stay letter for letter: %j", (words) => {
  expect([publicAskText(words), publicAsk(ask({ message: words, reason: words }))]).toEqual([words, ask({ message: words, reason: words })]);
});

it.each([`Pay with ${key}?`, `Use https://me:${secret}@a.example/x?`, `Send Authorization: Bearer ${key}`, `Open https://a.example/x?api_key=${secret}123?`, `Is the password: ${secret}9 right?`])("a login or a key leaves its mark: %j", (words) => {
  const out = publicAsk(ask({ message: words, reason: words }));
  expect([out.message, out.reason]).toEqual([publicAskText(words), publicAskText(words)]);
  expect(out.message).toContain("[removed]");
  expect(out.message).not.toContain(secret);
  expect(out.message!.split(" ")[0]).toBe(words.split(" ")[0]);
  expect(publicAsk(out)).toEqual(out);
  const reported = readHostReport({ type: HOST_ASK, ask: ask({ message: words }) });
  expect(reported).toMatchObject({ ask: { message: out.message } });
});

it("what signs a link to a stored file stays in the words, and a login and a key beside it don't", () => {
  for (const signed of ["https://b.s3.example/my%20file.pdf?X-Amz-Credential=ID/20270101/eu/s3/aws4_request&X-Amz-Security-Token=IQoJb3JpZ2lu&X-Amz-Signature=0a1b2c3d4e5f60718293a4b5c6d7e8f9", "https://a.blob.example/c/b?sv=2024-01-01&sig=aB%2F3cD%3D", "https://g.example/b?X-Goog-Credential=app%40p.example&X-Goog-Signature=0a1b2c3d4e5f"]) {
    const words = `Do you approve this file: ${signed}?\n(also ${signed}) yes`;
    expect(publicAskText(words)).toBe(words);
    expect(publicErrorText(words)).not.toContain("0a1b2c3d4e5f");
    for (const other of [` ${key}`, `&api_key=${secret}123`, ` password: ${secret}9`, ` https://me:${secret}@a.example/`]) expect([other, publicAskText(signed + other).includes(secret), publicAskText(signed + other).startsWith(signed)]).toEqual([other, false, true]);
  }
});

it("what a choice and a mode say is read too, and their ids stay", () => {
  const one = { id: key, label: `Use ${key}`, description: `At https://me:${secret}@a.example/x`, value: { key } };
  const plain = { id: "b", label: "Allow once (ref 12:30@hall)", description: "Until 5 PM" };
  const out = publicAsk({ ...ask({}), choices: [one, plain], grantModes: [one, plain] });
  for (const list of [out.choices, out.grantModes]) expect(list).toEqual([{ ...one, label: publicAskText(one.label), description: publicAskText(one.description) }, plain]);
  expect(JSON.stringify([out.choices![0]!.label, out.choices![0]!.description])).not.toContain(secret);
});

it("what an answer brings back stays, and so does a web address to open", () => {
  const url = `https://login.example/o?state=${key}&token=abc123def`;
  const one = ask({ kind: "url", url, askId: key, requestState: key, token: key, toolCallId: key, inputKey: key, metadata: { payload: { key } } });
  expect(publicAsk(one)).toEqual(one);
});

it("a call in a question goes out as it came, if the package names it, and nothing else beside it", () => {
  const call = { id: "c", name: "open", args: { url: `https://me:${secret}@a.example/x`, [`https://me:${secret}@a.example`]: [key, `https://me:${secret}@a.example/y`] } };
  const metadata = { call, note: `https://me:${secret}@a.example/z`, deep: { call } };
  const out = publicAsk(ask({ metadata, url: `https://me:${secret}@a.example/x`, message: `Open https://me:${secret}@a.example/x?` }), { stays: ["call"] });
  expect(out.metadata).toMatchObject({ call, note: "[removed]" });
  expect(JSON.stringify([out.metadata!["deep"], out.metadata!["note"], out.message, out.url])).not.toContain(`me:${secret}@`);
  expect(JSON.stringify(publicAsk(ask({ metadata: { call } })))).not.toContain(`me:${secret}@`);
  expect(JSON.stringify(publicAsk(ask({ metadata: { call } }), { stays: [] }))).not.toContain(`me:${secret}@`);
});

it("a question that is given back as still open has clean words, whatever an app has stored", () => {
  const stored = ask({ message: `Pay with ${key}?`, reason: `https://me:${secret}@a.example/x`, grantModes: [{ id: key, label: key }], metadata: { payload: key }, requestState: key });
  const { missing } = checkAnswerSet([{ key: "k", ask: stored }], [], { started: [] }, undefined);
  const { missing: thrown } = new AgInputRefusedError([], [{ key: "k", ask: stored }]);
  for (const [one] of [missing, thrown]) expect(one!.ask).toEqual({ ...stored, message: "Pay with [removed]?", reason: publicAskText(stored.reason!), grantModes: [{ id: key, label: "[removed]" }] });
  expect(stored.message).toContain(key);
});

it("a question with a key in its words keeps the sentence on its card, and has no modes", () => {
  const message = `${publicAskText(`Pay with ${key}?`)}\n${NOT_ALL_SHOWN}`;
  const sent = publicAsk(ask({ message, grantModes: [{ id: "always" }], toolCallId: "c" }));
  expect(sent.message).toBe(message);
  const normalizer = withGrantModes({ push: () => [{ type: "hitl.ask", seq: 0, ...sent }], flush: () => [] }, {});
  expect(normalizer.push({})).toEqual([{ type: "hitl.ask", seq: 0, askId: "q", kind: "approval", message, toolCallId: "c" }]);
});

it("a form without a secret comes back as it is, and its values and fields are no words", () => {
  const form = {
    title: "Your trip", description: "Where to? See https://a.example/help?page=2", type: "object", required: ["title"],
    properties: { title: { type: "string", title: "Name of the trip", default: "password=a1b2c3d4", examples: ["token: a1b2c3d4e5"] }, description: { enum: ["api_key=a1b2c3d4"], const: "x" } },
    $defs: { title: { items: [{ description: "One of them", pattern: "key=[a-z0-9]{8}" }] } },
  };
  expect(publicAskSchema(form)).toEqual(form);
  let deep: unknown = "x";
  for (let i = 0; i < 100_000; i++) deep = { items: deep };
  expect(() => publicAskSchema(deep as never)).not.toThrow();
  expect([publicAskSchema(null), publicAskSchema("x"), publicAskSchema([1])]).toEqual([null, "x", [1]]);
});

it("the links that a person opens, ids, permissions and everyday links stay", () => {
  const setup = {
    clientId: "1234567890-ab.apps.example.com", scopes: { "https://api.example.com/auth/calendar.readonly": "Read", "token:refresh": "Stay" },
    authorizationUrl: "https://login.example.com/o?client_id=a&state=b&code=c1d2e3f4g5&redirect_uri=https%3A%2F%2Fa.example%2Fcb", auth_uri: "https://login.example.com/o?key=1",
    verificationUri: "https://login.example.com/device?code=ABCD-EFGH", url: "https://login.example.com/start?code=ABCD-EFGH", tokenUrl: "https://login.example.com/token", key: "arn:aws:secretsmanager:eu-west-1:1:secret:db",
    preview: "https://files.example.com/a.pdf?X-Amz-Date=1&X-Amz-Signature=abcdef0123456789", next: "https://a.example/list?page_token=abc", note: "see https://a.example/?key=1 first",
  };
  expect(publicAskAddresses(setup, undefined, { isSignIn: true })).toEqual(setup);
  const given = { call: { url: "https://a.example/?key=1" } };
  expect(publicAskAddresses(given, new Set(["call"]))).toEqual(given);
});

it("what core says of an approval at the end of a question stays whole", () => {
  for (const own of ["Not all details of this call can be shown. If you say yes, it runs with those too.", "Not all details of this call can be shown, so it shouldn't run. Please say no."]) for (const before of ["", "Reset the password\n", "Delete a.txt?\n\n", "Set the mode\n"]) {
    const read = publicAskText(before + own);
    expect(read.endsWith(own)).toBe(true);
    expect(publicAskText(read)).toBe(read);
  }
});
