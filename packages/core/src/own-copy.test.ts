import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { ownIfJsonValue, ownJsonValue } from "./own-copy.js";
import { isJsonValue, JSON_SAFE_MAX_DEPTH, toJsonValue, toJsonValueSafe } from "./wire.js";

/** The way in several passes that the one pass has to equal. */
const before = (v: unknown, options = {}): unknown => toJsonValue(toJsonValueSafe(v, options));
const beforeIf = (v: unknown): unknown => (isJsonValue(v) ? toJsonValue(v) : v);

/** A value as text, with what `toEqual` and JSON don't see: prototypes, the kind of each member, the order. */
function exactly(v: unknown): string {
  if (typeof v !== "object" || v === null) return typeof v === "number" && Object.is(v, -0) ? "-0" : `${typeof v} ${JSON.stringify(v)}`;
  const proto = Object.getPrototypeOf(v) === Object.prototype ? "O" : Object.getPrototypeOf(v) === Array.prototype ? "A" : "?";
  const members = Reflect.ownKeys(v).map((k) => {
    const { value, get, enumerable, writable, configurable } = Object.getOwnPropertyDescriptor(v, k)!;
    return `${String(k)}:${enumerable}${writable}${configurable}${get === undefined}=${exactly(value)}`;
  });
  return `${proto}{${members.join(",")}}`;
}
const containers = (v: unknown, into = new Set<unknown>()): Set<unknown> => {
  if (typeof v !== "object" || v === null || into.has(v)) return into;
  into.add(v);
  for (const k of Reflect.ownKeys(v)) {
    const { value } = Object.getOwnPropertyDescriptor(v, k)!;
    containers(value, into);
  }
  return into;
};
const thrower = (): never => {
  throw new Error("planted");
};
const deep = (levels: number, inner: unknown = "x"): unknown => {
  let v = inner;
  for (let i = 0; i < levels; i++) v = i % 2 === 0 ? { a: v } : [v];
  return v;
};
const cycle = (): unknown => {
  const a: Record<string, unknown> = { b: [1] };
  (a["b"] as unknown[]).push(a);
  return a;
};
class Item {
  x = 1;
  #hidden = 2;
  get more(): number {
    return this.#hidden;
  }
}
const withToJSON = (list: unknown[], toJSON: () => unknown): unknown[] => Object.assign(list, { toJSON });
const shared = { s: 1 };
// Each is made anew for every use: some change when they are read.
const ODD: Record<string, () => unknown> = {
  "a getter that throws": () => ({ a: 1, get b() { return thrower(); }, c: [2] }),
  "a getter that throws in a list": () => [1, Object.defineProperty([], "0", { get: thrower, enumerable: true })],
  "a getter with a plain value": () => ({ get a() { return { b: 1 }; } }),
  "a cycle": cycle,
  "one object twice": () => ({ a: shared, b: [shared, shared] }),
  "a class instance": () => ({ item: new Item() }),
  "no prototype": () => Object.assign(Object.create(null) as object, { a: [1], b: null }),
  "no prototype, inside": () => ({ a: Object.assign(Object.create(null) as object, { a: 1 }) }),
  "a foreign prototype": () => Object.assign(Object.create({ inherited: 1 }) as object, { a: 1 }),
  "of another realm": () => runInNewContext('({ a: [1, { b: "x" }], ["__proto__"]: 1 })'),
  "a list with another prototype": () => ({ a: Object.setPrototypeOf([1, 2], { x: 1 }) as unknown }),
  "a list class": () => new (class More extends Array<number> {})(1, 2, 3),
  "a member named __proto__": () => JSON.parse('{"a":1,"__proto__":{"polluted":true},"b":[{"__proto__":"x"}]}'),
  "names of Object.prototype": () => JSON.parse('{"constructor":{"prototype":1},"hasOwnProperty":2,"toString":"x","valueOf":null,"toJSON":3}'),
  "names like numbers": () => ({ b: 1, 10: "x", 2: "y", a: 2, "-1": 3, "01": 4 }),
  "deep, just allowed": () => deep(JSON_SAFE_MAX_DEPTH),
  "deep, one too many": () => deep(JSON_SAFE_MAX_DEPTH + 1),
  "deep, far too many": () => deep(50_000),
  "very wide": () => ({ list: Array.from({ length: 50_000 }, (_, i) => i), members: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`m${i}`, String(i)])) }),
  "a list with a hole": () => [1, , 3], // eslint-disable-line no-sparse-arrays
  "a list with members": () => Object.assign([1], { more: 2 }),
  "a list with toJSON": () => ({ a: withToJSON([1], () => ({ b: 2 })) }),
  "a list whose toJSON throws": () => ({ a: 1, b: withToJSON([1], thrower) }),
  "an object with toJSON": () => ({ a: { toJSON: () => [1] } }),
  "a hidden toJSON": () => Object.defineProperty({ a: 1 }, "toJSON", { value: () => "x", enumerable: false }),
  "a hidden member": () => Object.defineProperty({ a: 1 }, "b", { value: 2, enumerable: false }),
  "a symbol for a name": () => ({ a: 1, [Symbol("s")]: 2 }),
  "undefined, functions, symbols": () => ({ a: undefined, b: () => 1, c: Symbol("s"), d: [undefined, () => 1] }),
  "odd numbers": () => ({ a: -0, b: NaN, c: Infinity, d: [-0, NaN], e: 1e308, f: 5e-324, g: 0.1 + 0.2 }),
  "a bigint": () => ({ a: 10n }),
  "a date and other built-ins": () => ({ a: new Date(0), b: new Map([[1, 2]]), c: new Set([1]), d: /x/, e: new Uint8Array(2), f: new Number(3), g: new String("s"), h: new Boolean(false) }),
  "an error": () => ({ a: Object.assign(new TypeError("words"), { code: "E1" }) }),
  "a proxy that throws": () => new Proxy({}, { get: thrower, has: thrower, ownKeys: thrower, getPrototypeOf: thrower, getOwnPropertyDescriptor: thrower }),
  "a proxy, inside": () => ({ a: 1, b: new Proxy({}, { ownKeys: thrower }) }),
  "a proxy of a plain object": () => new Proxy({ a: [1] }, {}),
  "a frozen one": () => Object.freeze({ a: Object.freeze([1]) }),
  "odd texts": () => ["\ud800", "\udc00x", "\u2028", "\u0000", "", "\u{1f600}"],
  ...Object.fromEntries([null, undefined, 1, -0, NaN, "x", "", true, 10n, Symbol("s"), thrower].map((v) => [`${typeof v} ${String(v)}`.slice(0, 40), () => v])),
};
const outcome = (make: () => unknown, way: (v: unknown) => unknown): string => {
  try {
    return exactly(way(make()));
  } catch (e) {
    return `throws ${(e as Error).name}`;
  }
};

describe("the one pass equals the several ones", () => {
  // Deeper than the limit the writer of `exactly` itself would run out of stack; there the text of the copy has to do.
  it.each(Object.entries(ODD))("%s", (_name, make) => {
    for (const options of [{}, { errorMessages: false }]) expect(outcome(make, (v) => ownJsonValue(v, options))).toBe(outcome(make, (v) => before(v, options)));
    const same = make();
    if (isJsonValue(same)) expect(outcome(make, ownIfJsonValue)).toBe(outcome(make, beforeIf));
    else expect(ownIfJsonValue(same)).toBe(same);
  });

  it("for a great many values made at random", () => {
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
    const names = ["a", "b", "__proto__", "constructor", "7", "toJSON", "", "length"];
    const value = (left: number): unknown => {
      const kind = random(left > 0 ? 24 : 12);
      if (kind < 4) return ["x", "", "\ud800", "a longer text"][kind];
      if (kind < 8) return [0, -1.5, 1e21, random(5) === 0 ? -0 : 3][kind - 4];
      if (kind < 11) return [true, false, null][kind - 8];
      if (kind === 11) return random(8) === 0 ? [undefined, NaN, 1n, new Date(5), () => 1][random(5)] : "y";
      if (kind < 17) return Array.from({ length: random(4) }, () => value(left - 1));
      const out: object = random(12) === 0 ? (Object.create(null) as object) : {};
      for (let i = random(5); i > 0; i--) Object.defineProperty(out, names[random(names.length)]!, { value: value(left - 1), enumerable: random(20) > 0, writable: true, configurable: true });
      return out;
    };
    let plain = 0;
    for (let i = 0; i < 20_000; i++) {
      const v = value(5);
      const want = outcome(() => v, before);
      if (outcome(() => v, ownJsonValue) !== want) expect(outcome(() => v, ownJsonValue)).toBe(want);
      if (outcome(() => v, ownIfJsonValue) !== outcome(() => v, beforeIf)) expect(outcome(() => v, ownIfJsonValue)).toBe(outcome(() => v, beforeIf));
      if (isJsonValue(v)) plain++;
    }
    expect(plain).toBeGreaterThan(5_000);
    expect(plain).toBeLessThan(19_800);
  });

  it("keeps a member that a prototype of this process has a setter for", () => {
    const planted: [object, string][] = [[Object.prototype, "zz"], [Array.prototype, "0"]];
    const { defineProperty } = Object;
    try {
      for (const [on, name] of planted) defineProperty(on, name, { set() {}, get: () => undefined, configurable: true });
      const made = [ownJsonValue(JSON.parse('{"zz":7,"a":[7,8]}')), ownIfJsonValue(JSON.parse('[{"zz":[7]}]'))];
      for (const [on, name] of planted) Reflect.deleteProperty(on, name);
      expect(made.map(exactly)).toEqual([JSON.parse('{"zz":7,"a":[7,8]}'), JSON.parse('[{"zz":[7]}]')].map(exactly));
    } finally {
      for (const [on, name] of planted) Reflect.deleteProperty(on, name);
    }
  });

  it("shares no container with what it copied, and reads each place once", () => {
    for (const make of [ODD["one object twice"]!, ODD["very wide"]!, ODD["a member named __proto__"]!, ODD["a class instance"]!, ODD["a frozen one"]!]) {
      const v = make();
      const theirs = containers(v);
      for (const one of containers(ownJsonValue(v))) expect(theirs.has(one)).toBe(false);
    }
    let reads = 0;
    // The several passes read it anew each time, so the value that was checked and the one that was kept could differ.
    const shifty = { get a(): unknown { return reads++ === 0 ? "x" : { later: true }; } };
    expect(ownJsonValue(shifty)).toEqual({ a: "x" });
    expect(reads).toBe(1);
  });
});
