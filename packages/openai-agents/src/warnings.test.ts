import { describe, expect, it } from "vitest";
import { hidesArguments } from "./warnings.js";

describe("the arguments of a hosted server's request", () => {
  const request = (args: string) => ({ type: "hosted_tool_call", providerData: { type: "mcp_approval_request", arguments: args } });

  it("are read whatever stands in their texts, also with millions of line ends or quotes in one", () => {
    for (const text of ["", '"', "\\", '\\"', '"\\', 'a "b": 1, {c: 2e3} \\\\"', "\n".repeat(4_000_000), '"'.repeat(4_000_000)]) {
      expect(hidesArguments(request(JSON.stringify({ text, [text.slice(0, 9)]: 1, list: [1.5, -2, text.slice(0, 9)] })))).toBe(false);
    }
  });

  it("count as not all shown if reading them fails", () => {
    const failing = Object.defineProperty({ type: "hosted_tool_call" }, "arguments", { get: () => { throw new RangeError("too much"); } });
    expect(hidesArguments(failing)).toBe(true);
  });
});
