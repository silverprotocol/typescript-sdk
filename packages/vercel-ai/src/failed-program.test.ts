// How the failed result of a tool that the provider ran is read. What core takes out of a text is tested in core.
import { expect, it, vi } from "vitest";
import { createVercelNormalizer } from "./index.js";

vi.mock("@silverprotocol/core", async (original) => ({ ...(await original<object>()), publicErrorText: (text: string) => (text.endsWith("#read") ? text : `${text}#read`) }));

const call = { toolCallId: "c", toolName: "code_execution", input: {}, providerExecuted: true };
const resultOf = (output: object) => {
  const n = createVercelNormalizer();
  const parts = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-call", ...call }, { type: "tool-result", ...call, output }];
  return JSON.stringify(parts.flatMap((p) => n.push(p as { type: string })).find((e) => e.type === "tool.done"));
};
const PICTURE = "iVBORw0KGgoAAAANSUhEUgAB".repeat(40);

it("each text that a failed program gave, and not only what it printed", () => {
  const done = resultOf({ return_code: 1, stderr: "no space", notes: ["see page 2"], more: { link: "https://docs.example/a" } });
  for (const text of ["no space#read", "see page 2#read", "https://docs.example/a#read"]) expect(done).toContain(text);
});
it("a link in a provider's failure is read as a text of a failure", () => {
  expect(resultOf({ type: "x_error", page: "https://docs.example/a" })).toContain("https://docs.example/a#read");
});
it("a file and a sealed value of a failed program stay as they came", () => {
  const done = resultOf({ return_code: 1, stderr: "", encrypted_stdout: "gAAAA_sealed-1", content: [{ data: PICTURE }] });
  for (const value of ['"gAAAA_sealed-1"', `"${PICTURE}"`]) expect(done).toContain(value);
});
it("what a program gave that worked stays as it came", () => {
  expect(resultOf({ return_code: 0, stdout: "done", notes: ["see page 2"] })).not.toContain("#read");
});
