import { describe, expect, it } from "vitest";
import { isDeepStrictEqual } from "node:util";
import { readStoredAgMessage, readStoredAgMessages, readStoredAgMemoryRecords, type AgRecordReport } from "./record.js";
import type { JsonValue } from "./agjson.js";

/** Puts each report's raw back at its place, in the order reported (the reconstruction MUST, SPEC §0.2). */
function reconstructContent(view: { content: JsonValue[] }, reports: AgRecordReport[]): JsonValue[] {
  const root = { content: structuredClone(view.content) };
  for (const { path, raw } of reports) {
    let at: unknown = root;
    for (const key of path.slice(0, -1)) at = (at as Record<string | number, unknown>)[key];
    (at as JsonValue[]).splice(path.at(-1) as number, 0, raw);
  }
  return root.content;
}
function reconstructArray(view: JsonValue[], reports: AgRecordReport[]): JsonValue[] {
  const out = [...view];
  for (const r of reports) out.splice(r.path[0] as number, 0, r.raw);
  return out;
}
/** Every object reachable from `v` has Object.prototype as its prototype. */
function plainPrototypes(v: unknown): boolean {
  if (Array.isArray(v)) return v.every(plainPrototypes);
  if (v === null || typeof v !== "object") return true;
  return Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every(plainPrototypes);
}

describe("readStoredAgMessage — draft.4 §0.2, workspace#20 decision 6 (§10 item N, record leg)", () => {
  const T1 = { type: "text", text: "a", zzKey: "k" };
  const U = { type: "zz" };
  const T3 = { type: "text", text: "r" };
  const TR = { type: "tool-result", toolCallId: "c1", outcome: "error", zzOwn: 1, content: [T3, { type: "zz" }] };
  const T2 = { type: "text", text: "b" };
  const FIXTURE = { id: "m", role: "assistant", zzTop: 1, usage: { inputTokens: 10, outputTokens: 5, zzCounter: 3 }, content: [T1, U, TR, T2] };

  it("(1)(2) omits the unreadable elements whole, keeps order and unknown fields at every depth, reports each with index, type and verbatim value", () => {
    const r = readStoredAgMessage(structuredClone(FIXTURE));
    expect(r.value?.content).toEqual([T1, { ...TR, content: [T3] }, T2]);
    const v = r.value as unknown as typeof FIXTURE;
    expect(v.zzTop).toBe(1);
    expect(v.usage.zzCounter).toBe(3);
    expect((v.content[0] as typeof T1).zzKey).toBe("k");
    expect(r.reports).toEqual([
      { path: ["content", 1], ignoredType: "zz", raw: U },
      { path: ["content", 2, "content", 1], ignoredType: "zz", raw: { type: "zz" } },
    ]);
    expect(r.reports).toHaveLength(2);
  });

  it("(3) splicing each report back at its index reproduces the stored record", () => {
    const r = readStoredAgMessage(structuredClone(FIXTURE));
    const rebuilt = { ...(r.value as unknown as typeof FIXTURE), content: reconstructContent(r.value as unknown as { content: JsonValue[] }, r.reports) };
    expect(isDeepStrictEqual(rebuilt, FIXTURE)).toBe(true);
  });

  it("a tool result that fails in any other member is omitted whole", () => {
    const odd = { ...TR, outcome: "zz" };
    const r = readStoredAgMessage({ ...FIXTURE, content: [T1, odd, T2] });
    expect(r.value?.content).toEqual([T1, T2]);
    expect(r.reports).toEqual([{ path: ["content", 1], ignoredType: "tool-result", raw: odd }]);
  });

  it("a string outside the usual values in an open member is kept, without a report", () => {
    const one = { id: "m", role: "assistant", content: [{ type: "text", text: "a", phase: "zz", zzKey: 1 }] };
    expect(readStoredAgMessage(one)).toEqual({ value: one, reports: [] });
  });

  it("tool results in tool results are read the same way at each level, and each element is checked once", () => {
    let nested: JsonValue = { type: "zz", big: "x".repeat(200_000) };
    for (let i = 0; i < 300; i++) nested = { type: "tool-result", toolCallId: `c${i}`, content: [{ type: "zz", i }, nested, { type: "text", text: `${i}` }] };
    const one = { id: "m", role: "assistant", content: [nested] };
    const start = performance.now();
    const r = readStoredAgMessage(one);
    const took = performance.now() - start;
    expect(r.reports).toHaveLength(301);
    expect(r.reports.at(-1)!.path).toHaveLength(2 * 301);
    expect(reconstructContent(r.value as unknown as { content: JsonValue[] }, r.reports)).toEqual(one.content);
    const flat = { id: "m", role: "assistant", content: Array.from({ length: 300 }, () => ({ type: "zz", big: "x".repeat(700) })) };
    const again = performance.now();
    readStoredAgMessage(flat);
    expect(took).toBeLessThan((performance.now() - again + 5) * 200); // not once per level
  });

  it("(4) never mutates its input, and the view shares no object with it", () => {
    const input = structuredClone(FIXTURE);
    const before = structuredClone(input);
    const r = readStoredAgMessage(input);
    expect(isDeepStrictEqual(input, before)).toBe(true);
    (r.value!.content[0] as { text: string }).text = "mutated";
    (r.reports[0]!.raw as { type: string }).type = "mutated";
    expect(isDeepStrictEqual(input, before)).toBe(true);
  });

  it("(6) a value that is not a materializable message has no value and exactly one report carrying it verbatim", () => {
    for (const bad of [{ kind: "text", text: "x" }, { id: "m", role: "zz", content: [] }, { id: 1, role: "user", content: [] }, { id: "m", role: "user" }, { id: "m", role: "user", content: [], turnId: 7 }, null, "text", [1]]) {
      const r = readStoredAgMessage(structuredClone(bad));
      expect(r.value, JSON.stringify(bad)).toBeUndefined();
      expect(r.reports).toHaveLength(1);
      expect(r.reports[0]!.path).toEqual([]);
      expect(isDeepStrictEqual(r.reports[0]!.raw, bad)).toBe(true);
    }
  });

  it("an unreadable element does not make the record unreadable, but an invalid defined field does (whole record, one report)", () => {
    const r = readStoredAgMessage({ id: "m", role: "user", content: [{ type: "zz" }], candidateIndex: "one" });
    expect(r.value).toBeUndefined();
    expect(r.reports).toEqual([{ path: [], raw: { id: "m", role: "user", content: [{ type: "zz" }], candidateIndex: "one" } }]);
  });

  it("an undefined closed-set value INSIDE a known block omits that element whole (never coerced, never altered)", () => {
    const CR = { type: "code-result", outcome: "zz", output: "" };
    const r = readStoredAgMessage({ id: "m", role: "assistant", content: [T1, CR] });
    expect(r.value?.content).toEqual([T1]);
    expect(r.reports).toEqual([{ path: ["content", 1], ignoredType: "code-result", raw: CR }]);
  });

  it("an element with no string type is reported without ignoredType", () => {
    const r = readStoredAgMessage({ id: "m", role: "user", content: [7, { type: 9 }] });
    expect(r.value?.content).toEqual([]);
    expect(r.reports).toEqual([{ path: ["content", 0], raw: 7 }, { path: ["content", 1], raw: { type: 9 } }]);
  });

  it("(7) an own __proto__ key at any depth yields only objects whose prototype is Object.prototype", () => {
    const raw = JSON.parse('{"id":"m","role":"user","__proto__":{"polluted":true},"content":[{"type":"text","text":"a","__proto__":{"x":1}},{"type":"zz","__proto__":{"y":2}}]}') as JsonValue;
    const r = readStoredAgMessage(raw);
    expect(r.value).toBeDefined();
    expect(plainPrototypes(r.value)).toBe(true);
    expect(plainPrototypes(r.reports)).toBe(true);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.hasOwn(r.value!, "__proto__")).toBe(false);
  });

  it("a readable record reads back unchanged with zero reports", () => {
    const ok = { id: "m", role: "assistant", content: [T1, T2], turnId: "t", zz: { deep: [1, { k: "v" }] } };
    const r = readStoredAgMessage(structuredClone(ok));
    expect(isDeepStrictEqual(r.value, ok)).toBe(true);
    expect(r.reports).toEqual([]);
  });
});

describe("readStoredAgMessages / readStoredAgMemoryRecords — arrays of stored records", () => {
  it("messages: an unreadable message is omitted at [i]; element reports are prefixed with the message index", () => {
    const M0 = { id: "a", role: "user", content: [{ type: "text", text: "x" }] };
    const M1 = { id: "b", role: "zz", content: [] };
    const M2 = { id: "c", role: "assistant", content: [{ type: "zz" }, { type: "text", text: "y" }] };
    const r = readStoredAgMessages([M0, M1, M2]);
    expect(r.value.map((m) => m.id)).toEqual(["a", "c"]);
    expect(r.value[1]!.content).toEqual([{ type: "text", text: "y" }]);
    expect(r.reports).toEqual([
      { path: [1], raw: M1 },
      { path: [2, "content", 0], ignoredType: "zz", raw: { type: "zz" } },
    ]);
  });

  it("(5) memory: [R1, R2 with scope 'zz', R3] reads as [R1, R3] with unknown fields intact and one report at [1]; reconstruction holds", () => {
    const R1 = { scope: "thread", key: "k1", value: { a: 1 }, zz: "keep" };
    const R2 = { scope: "zz", key: "k2", value: 2 };
    const R3 = { scope: "user", value: null, reason: "r", zzNested: { q: [1] } };
    const input = [R1, R2, R3];
    const before = structuredClone(input);
    const r = readStoredAgMemoryRecords(input);
    expect(isDeepStrictEqual(r.value, [R1, R3])).toBe(true);
    expect(r.reports).toEqual([{ path: [1], raw: R2 }]);
    expect(isDeepStrictEqual(reconstructArray(r.value as unknown as JsonValue[], r.reports), before)).toBe(true);
    expect(isDeepStrictEqual(input, before)).toBe(true);
  });

  it("memory: a record missing its required value, or not an object, is omitted and reported", () => {
    const r = readStoredAgMemoryRecords([{ scope: "agent" }, "x", { scope: "skill", value: 0 }]);
    expect(r.value).toEqual([{ scope: "skill", value: 0 }]);
    expect(r.reports.map((x) => x.path)).toEqual([[0], [1]]);
  });

  it("a non-array argument is one report at [] and an empty value", () => {
    expect(readStoredAgMessages({ id: "m" } as never)).toEqual({ value: [], reports: [{ path: [], raw: { id: "m" } }] });
    expect(readStoredAgMemoryRecords("x" as never)).toEqual({ value: [], reports: [{ path: [], raw: "x" }] });
  });
});

/** Every own `__proto__` and every non-ordinary prototype, by path. */
function protoOffenders(v: unknown, path = "$"): string[] {
  if (v === null || typeof v !== "object") return [];
  const out: string[] = [];
  if (Object.getPrototypeOf(v) !== (Array.isArray(v) ? Array.prototype : Object.prototype)) out.push(`${path} prototype`);
  if (Object.hasOwn(v, "__proto__")) out.push(`${path}.__proto__`);
  for (const k of Object.keys(v)) out.push(...protoOffenders((v as Record<string, unknown>)[k], `${path}.${k}`));
  return out;
}

/** The same value with every object rebuilt on a null prototype (members defined, never assigned). */
function nullPrototyped(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(nullPrototyped);
  if (v === null || typeof v !== "object") return v;
  const out = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(v)) {
    Object.defineProperty(out, k, { value: nullPrototyped((v as Record<string, unknown>)[k]), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

describe("stored-record readers — a null-prototype record is still read (§13.7 decode)", () => {
  it("a bare JSON.parse keeps the member (negative control) and the message reader drops it", () => {
    const raw = JSON.parse('{"id":"m","role":"user","content":[{"type":"text","text":"a","__proto__":{"x":1}}]}') as JsonValue;
    expect(protoOffenders(raw)).toEqual(["$.content.0.__proto__"]);
    expect(protoOffenders(readStoredAgMessage(raw).value)).toEqual([]);
  });

  it("a null-prototype message reads back equal, with ordinary objects and zero reports", () => {
    const plain = { id: "m", role: "user", content: [{ type: "text", text: "a" }] };
    const r = readStoredAgMessage(nullPrototyped(plain));
    expect(r.reports).toEqual([]);
    expect(r.value).toEqual(plain);
    expect(protoOffenders(r.value)).toEqual([]);
    const many = readStoredAgMessages([nullPrototyped(plain)]);
    expect(many.value).toEqual([plain]);
  });

  it("a null-prototype memory record reads back equal, with ordinary objects", () => {
    const plain = { scope: "user", key: "k", value: { pref: { tone: "short" } } };
    const r = readStoredAgMemoryRecords([nullPrototyped(plain)]);
    expect(r.value).toEqual([plain]);
    expect(protoOffenders(r.value)).toEqual([]);
    const planted = JSON.parse('{"scope":"user","key":"k","value":{"__proto__":{"p":1},"pref":1}}');
    const r2 = readStoredAgMemoryRecords([planted]);
    expect(protoOffenders(r2.value)).toEqual([]);
    expect(r2.value[0]?.value).toEqual({ pref: 1 });
  });
});

/** `target`, but every read from the given one on throws, as an object that breaks while it is read does. */
function breaksAtRead(target: object, reads: number): object {
  let left = reads;
  const read = <A extends unknown[], R>(f: (...args: A) => R) => (...args: A): R => {
    if (left-- <= 0) throw new Error("unreadable");
    return f(...args);
  };
  return new Proxy(target, {
    get: read(Reflect.get),
    has: read(Reflect.has),
    ownKeys: read(Reflect.ownKeys),
    getOwnPropertyDescriptor: read(Reflect.getOwnPropertyDescriptor),
    getPrototypeOf: read(Reflect.getPrototypeOf),
  });
}

function revoked(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe("the stored-record readers never throw, whatever an entry holds", () => {
  const message = { id: "m", role: "user", content: [{ type: "text", text: "a" }, { type: "future", v: 1 }], extra: { a: [1] } };
  const memory = { id: "r", scope: "user", value: { a: 1 } };

  it("a record that can't be read is omitted and reported at its place, and its neighbours are read", () => {
    for (const broken of [revoked({}), revoked([]), breaksAtRead(message, 0)]) {
      expect(readStoredAgMessage(broken)).toMatchObject({ reports: [{ path: [] }] });
      const messages = readStoredAgMessages([message, broken, message]);
      expect(messages.value).toHaveLength(2);
      expect(messages.reports.map((r) => r.path)).toEqual([[0, "content", 1], [1], [2, "content", 1]]);
      const memories = readStoredAgMemoryRecords([memory, broken, memory]);
      expect(memories.value).toEqual([memory, memory]);
      expect(memories.reports.map((r) => r.path)).toEqual([[1]]);
    }
  });

  it("a record that breaks at any later read is read or reported", () => {
    const whole = readStoredAgMessage(message);
    const seen = { read: 0, reported: 0 };
    for (let reads = 0; reads < 400; reads++) {
      const r = readStoredAgMessage(breaksAtRead(message, reads));
      if (r.value === undefined) {
        seen.reported++;
        expect(r.reports.map((x) => x.path)).toEqual([[]]);
      } else {
        seen.read++;
        expect(r.value).toEqual(whole.value);
      }
      const m = readStoredAgMemoryRecords([breaksAtRead(memory, reads)]);
      expect(m.value.length + m.reports.length).toBe(1);
    }
    expect(seen.read).toBeGreaterThan(0);
    expect(seen.reported).toBeGreaterThan(0);
  });
});
