// The words of a question, in the question and on the card of ADK's own request.
import { expect, it } from "vitest";
import { createAdkNormalizer } from "./index.js";

const SECRET = ["Mango", "7x2"].join("");
const KEY = ["sk", "abcdefghijklmnopqrstuvwx1234567890"].join("-");
const event = (id: string, parts: unknown[], more: object = {}) => ({ id, invocationId: "i", author: "a", timestamp: 1, content: { role: "model", parts }, ...more });
const run = (...natives: unknown[]): string => {
  const n = createAdkNormalizer({ invokeId: "x", hostCompletion: true });
  return JSON.stringify([...natives, { type: "__host_complete__" }].flatMap((one) => n.push(one as never)));
};
const call = event("1", [{ functionCall: { id: "c", name: "pay", args: { amount: 1 } } }]);
const request = (name: string, args: object) => event("2", [{ functionCall: { id: "r", name, args } }], { longRunningToolIds: ["r"] });
const original = { id: "c", name: "pay", args: { amount: 1 } };
const QUESTIONS: [string, (words: string) => unknown[], number][] = [
  ["an approval", (hint) => [call, request("adk_request_confirmation", { originalFunctionCall: original, toolConfirmation: { hint, confirmed: false } })], 4],
  ["an approval that ADK only names", (hint) => [call, event("2", [{ functionResponse: { id: "c", name: "pay", response: { error: "This tool call requires confirmation, please approve or reject." } } }], { actions: { requestedToolConfirmations: { c: { hint, confirmed: false } } } })], 2],
  ["ADK's own request for an answer", (message) => [request("adk_request_input", { message })], 4],
  ["a sign-in", (message) => [call, request("adk_request_credential", { functionCallId: "c", message, authConfig: { authScheme: { type: "apiKey", name: "k", in: "header" } } })], 4],
];
it.each(QUESTIONS)("%s: a login in a link and a known key don't go out", (_, natives) => {
  const out = run(...natives(`Open https://me:${SECRET}@a.example/x with ${KEY} now?`));
  expect(out).not.toContain(SECRET);
  expect(out).not.toContain(KEY);
  expect(out).toContain("[removed]");
});
it.each(QUESTIONS)("%s: ordinary words go out letter for letter", (_, natives, places) => {
  for (const words of ["Pay 12.50 \u20ac to \"Anna & Co.\"?\nIt can't be undone.", "Write to me@a.example at 12:30?", "Open https://a.example/x?mail=me@b.example&t=1#p now?", "  Delete C:\\tmp \u2013 yes/no? "]) {
    // The card holds them in the text of its arguments too, once more escaped.
    const inArguments = JSON.stringify(JSON.stringify(words)).slice(1, -1);
    const out = run(...natives(words));
    expect(out.split(JSON.stringify(words)).length - 1 + (out.includes(inArguments) ? 1 : 0), words).toBe(places);
  }
});
