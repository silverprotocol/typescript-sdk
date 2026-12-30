import { describe, expect, it } from "vitest";
import { REQUEST_CHARS, writtenRequest } from "./same-request.js";

const of = (input: unknown, more: object = {}) => writtenRequest({ toolCallId: "c", toolName: "t", input, ...more });

describe("writtenRequest", () => {
  it("is the same for the same value, and only for it", () => {
    expect(of({ b: [1, { d: 1, c: 2 }], a: "x" })).toBe(of({ a: "x", b: [1, { c: 2, d: 1 }] }));
    expect(of({ a: undefined })).toBe(of({}));
    const all = [{}, [], [[]], [{}], null, "", "null", 0, "0", false, { a: 1 }, { a: "1" }, { a: [1] }, { a: { b: 1 } }, { "a:1,b": 1 }, { a: 1, b: 1 }, ["a", "b"], ["a,b"], ['a","b'], { __proto__: null, a: 2 }, JSON.parse('{"__proto__":1}')];
    expect(new Set(all.map((x) => of(x))).size).toBe(all.length);
    expect(new Set([of({}), of({}, { toolCallId: "d" }), of({}, { toolName: "u" })]).size).toBe(3);
  });
  it("is nothing for what can't be compared", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    const throws = { get a(): never { throw new Error("no"); } };
    for (const one of [undefined, Number.POSITIVE_INFINITY, 1n, () => 1, Symbol("s"), new Date(0), new Map(), [undefined], deep, throws, { toJSON: () => 1 }, "x".repeat(REQUEST_CHARS)]) expect(of(one)).toBeUndefined();
    expect(writtenRequest(undefined)).toBeUndefined();
  });
  it("reads nothing of a value that has too many members", () => {
    let reads = 0;
    const counted = <T extends object>(v: T): T => new Proxy(v, { get: (t, k, r): unknown => (k !== "length" && k !== "toJSON" && reads++, Reflect.get(t, k, r)) });
    const members = Object.fromEntries(Array.from({ length: REQUEST_CHARS + 1 }, (_, i) => [`k${i}`, i]));
    for (const one of [counted(Array.from({ length: 1_000_000 }, (_, i) => i)), counted(members)]) expect(of(one)).toBeUndefined();
    expect(reads).toBe(0);
    expect(of(counted({ a: 1 }))).toBe(of({ a: 1 }));
    expect(reads).toBe(1); // the count works
    // Many that fit one by one: it stops when the writing is full.
    expect(of(counted(Array.from({ length: 10_000 }, () => "x".repeat(100))))).toBeUndefined();
    expect(reads).toBeLessThan(200);
  });
});
