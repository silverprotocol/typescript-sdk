import { describe, expect, it } from "vitest";
import { argumentsReadTheSame, sameArguments } from "./same-arguments.js";

const deep = (): unknown => {
  let v: unknown = 1;
  for (let i = 0; i < 100_000; i++) v = [v];
  return v;
};
const loop: { a?: unknown } = {};
loop.a = loop;
const proto = (v: string): unknown => JSON.parse(`{"__proto__":${v}}`);

/** Two sets, whether they are the same, and whether they read the same. */
const CASES: ReadonlyArray<readonly [string, unknown, unknown, boolean, boolean]> = [
  ["the same", { a: 1, b: [true, null, "x"] }, { a: 1, b: [true, null, "x"] }, true, true],
  ["another order of members", { a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 }, true, true],
  ["a member that is undefined", { a: 1, b: undefined }, { a: 1 }, true, true],
  ["-0 and 0", { a: -0 }, { a: 0 }, true, true],
  ["a number and its text", { a: [{ b: 1 }] }, { a: [{ b: "1" }] }, false, true],
  ["false and its text", { a: false }, { a: "false" }, false, true],
  ["another value", { a: 1.7 }, { a: 1 }, false, false],
  ["another way to write a number", { a: "01.50" }, { a: 1.5 }, false, false],
  ["a power of ten", { a: "1e3" }, { a: 1000 }, false, false],
  ["a number that lost digits", { a: "12345678901234567890" }, { a: 12345678901234567000 }, false, false],
  ["an empty text and 0", { a: "" }, { a: 0 }, false, false],
  ["a member more", { a: 1 }, { a: 1, b: 2 }, false, false],
  ["null and no member", { a: null }, {}, false, false],
  ["null and its text", { a: null }, { a: "null" }, false, false],
  ["a value and a list with it", { a: 1 }, { a: [1] }, false, false],
  ["a list and an object", { a: ["x"] }, { a: { 0: "x" } }, false, false],
  ["another order in a list", { a: [1, 2] }, { a: [2, 1] }, false, false],
  ["a member named __proto__", proto("1"), proto("2"), false, false],
  ["a member named __proto__ and none", proto('{"a":1}'), {}, false, false],
  ["a member of every object", { toString: 1 }, { a: 1 }, false, false],
  ["nothing and nothing", undefined, undefined, true, true],
  ["nothing and an empty object", undefined, {}, false, false],
  ["a list too deep to read", { a: deep() }, { a: deep() }, false, false],
  ["an object that holds itself", loop, loop, false, false],
  ["NaN and null", { a: NaN }, { a: null }, false, false],
  ["a Map", { a: new Map([[1, 2]]) }, { a: new Map([[1, 3]]) }, false, false],
  ["a function", { a: () => 1 }, {}, false, false],
  ["a bigint", { a: 1n }, { a: 1n }, false, false],
  ["a date and its text", { a: new Date(0) }, { a: "1970-01-01T00:00:00.000Z" }, true, true],
  ["two dates", { a: new Date(0) }, { a: new Date(1) }, false, false],
];

describe.each(CASES)("%s", (_, a, b, same, reads) => {
  it("sameArguments", () => expect([sameArguments(a, b), sameArguments(b, a)]).toEqual([same, same]));
  it("argumentsReadTheSame", () => expect([argumentsReadTheSame(a, b), argumentsReadTheSame(b, a)]).toEqual([reads, reads]));
});

it.each([
  ["a text for the number that it names", 5, "5", true],
  ["a text for true", true, "true", true],
  ["the same", "5", "5", true],
  ["false runs as a text", "false", false, false],
  ["a text that names another number", 1, "1.7", false],
  ["an empty text", 0, "", false],
  ["a text for null", null, "null", false],
])("with what a person wrote: %s", (_, args, written, same) => {
  expect(sameArguments({ a: [{ b: args }] }, { a: [{ b: written }] }, { isWritten: true })).toBe(same);
});
