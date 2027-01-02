// Values that the name of their member says to be a secret. By which names core decides is tested in core.
import { expect, it } from "vitest";
import { createVercelNormalizer } from "./index.js";

const DATA = { status: "down", password: "Required", token: "expired", tries: 3, in: [{ secret: "none", page: 2 }] };
const READ = { status: "down", password: "[removed]", token: "[removed]", tries: 3, in: [{ secret: "[removed]", page: 2 }] };
const call = { toolCallId: "c", toolName: "t", input: {} };
const mcp = { ...call, dynamic: true, toolMetadata: { clientName: "m" } };
const provider = { ...call, providerExecuted: true };
const run = (...parts: object[]) => {
  const n = createVercelNormalizer({ carryErrorText: true });
  return [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, ...parts].flatMap((p) => n.push(p as { type: string })).concat(n.flush());
};
const done = (from: object, output: object) => JSON.stringify(run({ type: "tool-call", ...from }, { type: "tool-result", ...from, output }).find((e) => e.type === "tool.done"));
const without = (text: string) => ["Required", "expired", "none"].every((word) => !text.includes(word));

it("in the failed result of a tool server", () => {
  const text = done(mcp, { isError: true, content: [{ type: "text", text: "down" }], structuredContent: DATA });
  expect(text).toContain(JSON.stringify(READ));
});
it("in a failed program of the provider", () => {
  expect(done(provider, { return_code: 1, stderr: "down", data: DATA })).toContain(JSON.stringify(READ));
});
it.each([
  ["its result", { type: "x_error", data: DATA }],
  ["the error in its result", { error: DATA }],
  ["a tool server that it called", { type: "call", serverLabel: "s", name: "n", arguments: "{}", error: "down", output: DATA }],
])("in a failed tool of the provider: %s", (_name, output) => {
  const text = done(provider, output);
  expect(without(text)).toBe(true);
  expect(text).toContain('"page":2');
});
it("an error in the provider's own answer keeps ordinary words, but for a password", () => {
  const text = JSON.stringify(run({ type: "raw", rawValue: { type: "error", error: DATA } }));
  expect(text).toContain(JSON.stringify({ type: "error", error: { ...DATA, password: "[removed]" } }));
});
it("a result that worked, and what a tool of the app returned, stay", () => {
  expect(done(mcp, { content: [], structuredContent: DATA })).toContain(JSON.stringify(DATA));
  expect(done(call, { error: DATA })).toContain(JSON.stringify(DATA));
});
