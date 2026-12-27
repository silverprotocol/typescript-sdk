import { describe, expect, it } from "vitest";
import { checkCarryErrorText, failureOf, REQUEST_FAILED, TOOL_FAILED, UnsupportedOptionError } from "./failure.js";

describe("failureOf", () => {
  const failure = { text: "denied: Bearer Zq7Fake7739xWvalue. Try again in 2s.", code: "rate_limit_exceeded" };

  it("gives the fixed text and the code by default, and its own text when asked", () => {
    expect(failureOf("request", failure, false)).toEqual({ message: "The request failed. Details are not shown.", code: "rate_limit_exceeded" });
    expect(failureOf("tool", failure, false)).toEqual({ message: "The tool call failed. Details are not shown.", code: "rate_limit_exceeded" });
    expect(failureOf("tool", failure, true)).toEqual({ message: "denied: Bearer [removed] Try again in 2s.", code: "rate_limit_exceeded" });
  });

  it("a code that is none is left out, whatever was asked", () => {
    for (const code of [undefined, null, 429, "two words", "AKIAFAKE7739ABCDEFGH"]) for (const carry of [true, false]) expect(failureOf("request", { text: "x", code }, carry)).toEqual({ message: carry ? "x" : REQUEST_FAILED });
  });

  it("a text that is only its code stays, and one that only looks like a code does not", () => {
    expect(failureOf("request", { text: "max_output_tokens", code: "max_output_tokens" }, false)).toEqual({ message: "max_output_tokens", code: "max_output_tokens" });
    expect(failureOf("request", { text: "max_output_tokens" }, false)).toEqual({ message: REQUEST_FAILED });
    expect(failureOf("request", { text: "AKIAFAKE7739ABCDEFGH", code: "AKIAFAKE7739ABCDEFGH" }, false)).toEqual({ message: REQUEST_FAILED });
  });

  it("no text, or one that is no text, is the fixed one", () => {
    for (const text of [undefined, null, "", 1, { a: 1 }]) for (const carry of [true, false]) expect(failureOf("tool", { text }, carry)).toEqual({ message: TOOL_FAILED });
  });
});

describe("checkCarryErrorText", () => {
  it("only true turns it on, and what is neither true nor false is refused", () => {
    expect([undefined, false, true].map(checkCarryErrorText)).toEqual([false, false, true]);
    for (const value of ["true", "false", 0, 1, null, {}]) expect(() => checkCarryErrorText(value)).toThrow(UnsupportedOptionError);
  });
});
