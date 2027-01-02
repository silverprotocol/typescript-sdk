import { describe, expect, it } from "vitest";
import { AgBlock, AgEvent, type JsonValue } from "./agjson.js";
import { readLimit } from "./public-native.js";
import { reduce } from "./reduce.js";
import { StreamAssembler } from "./stream-assembler.js";
import { memberFilter, unreadBlock, type UnreadNative, unreadNotice, type UnreadOptions } from "./unread.js";

const MARK = "zebra lantern";
const off: UnreadOptions = { carryOriginal: false, carryErrorText: false };
const on: UnreadOptions = { carryOriginal: true, carryErrorText: false };
const what = (original: unknown, more: Partial<UnreadNative> = {}): UnreadNative => ({ unit: "event", reason: "unknown", original, ...more });

describe("unreadNotice", () => {
  it("by default nothing of the original goes along, also not its size", () => {
    const one = unreadNotice(what({ type: "later", note: MARK }, { name: "later" }), off);
    expect(one).toEqual({ unit: "event", reason: "unknown", name: "later" });
    expect(unreadNotice(what({ type: "later", note: MARK.repeat(1000) }, { name: "later" }), off)).toEqual(one);
  });
  it.each([undefined, null, 7, {}, "", "two words", "a/b", "a:b", "x".repeat(65), `kind_${MARK}`, "é", "a\nb"])("the name %j is left out, not cut", (name) => {
    expect(unreadNotice(what({}, { name }), off)).toEqual({ unit: "event", reason: "unknown" });
  });
  it.each(["sk-proj-Fake7739abcdefghijkl", "AKIAFAKE7739ABCDEFGH", "ghp_Fake7739abcdefghijklmnop"])("the name %j is a key and is left out", (name) => {
    for (const options of [off, on]) expect(JSON.stringify([unreadNotice(what({}, { name }), options), unreadBlock("test", what({}, { name }), off)])).not.toContain(name);
  });
  it("a member that throws when it is read leaves a mark, and so does a circle", () => {
    const loop: { a: number; self?: unknown } = { a: 1 };
    loop.self = loop;
    expect(unreadNotice(what({ a: 1, get b(): never { throw new Error("no"); } }), on)).toEqual({ unit: "event", reason: "unknown", native: { a: 1 }, partial: true });
    expect(unreadNotice(what(loop), on).partial).toBe(true);
    expect(unreadNotice(what({ n: 5n }), on)).toEqual({ unit: "event", reason: "unknown", native: { n: "5" } });
  });
  it.each(["a", "x".repeat(64), "response.new_thing", "A-1_b.c"])("the name %j stays", (name) => {
    expect(unreadNotice(what({}, { name }), off).name).toBe(name);
  });
  it("carryOriginal has to be true", () => {
    expect(unreadNotice(what({ a: 1 }), { ...off, carryOriginal: "true" as unknown as boolean })).not.toHaveProperty("native");
  });
  it("with carryOriginal: the whole native, without a mark", () => {
    const native = { type: "later", note: MARK, list: [1, null, { a: "b" }], empty: {}, none: [] };
    expect(unreadNotice(what(native), on)).toEqual({ unit: "event", reason: "unknown", native });
    for (const plain of [null, 7, true, "x", [], [[1]]]) expect(unreadNotice(what(plain), on)).toEqual({ unit: "event", reason: "unknown", native: plain });
  });
  it("every value in it is one of the native: what would be replaced is left out, with a mark", () => {
    const native = { note: "see Bearer Fake7739abcdefgh1", apiKey: "Fake7739", error: { message: MARK, code: "e1" }, list: ["ok", "Bearer Fake7739abcdefgh1"], fine: ["ok"] };
    expect(unreadNotice(what(native), on)).toEqual({ unit: "event", reason: "unknown", native: { error: { code: "e1" }, fine: ["ok"] }, partial: true });
    expect(unreadNotice(what("Bearer Fake7739abcdefgh1"), on)).toEqual({ unit: "event", reason: "unknown", native: null, partial: true });
    expect(unreadNotice(what([{ a: 1 }, "Bearer Fake7739abcdefgh1"]), on)).toEqual({ unit: "event", reason: "unknown", native: [], partial: true });
  });
  it("carryErrorText lets a failure's words along", () => {
    const native = { error: { message: MARK, code: "e1" } };
    expect(unreadNotice(what(native), { ...on, carryErrorText: true })).toEqual({ unit: "event", reason: "unknown", native });
  });
  it("what the package always leaves out: a mark for its own list, none for what a rule orders", () => {
    const native = { type: "later", instructions: MARK, deep: [{ instructions: MARK, a: 1 }], ruled: MARK };
    const reduceIt = (v: JsonValue): JsonValue => {
      const { ruled: _ruled, ...rest } = v as { [k: string]: JsonValue };
      return rest;
    };
    expect(unreadNotice(what(native), { ...on, reduce: reduceIt, leaveOut: ["instructions"] })).toEqual({ unit: "event", reason: "unknown", native: { type: "later", deep: [{ a: 1 }] }, partial: true });
    expect(unreadNotice(what({ a: 1, ruled: MARK }), { ...on, reduce: reduceIt })).toEqual({ unit: "event", reason: "unknown", native: { a: 1 } });
  });
  it("what the package hides itself is left out with a mark, and in a block it stands replaced", () => {
    const native = { out: `it failed: ${MARK}`, a: 1 };
    const hide = (v: JsonValue): JsonValue => ({ ...(v as { [k: string]: JsonValue }), out: "hidden" });
    expect(unreadNotice(what(native), { ...on, hide })).toEqual({ unit: "event", reason: "unknown", native: { a: 1 }, partial: true });
    expect(unreadBlock("test", what(native), { ...on, hide }).raw).toEqual({ out: "hidden", a: 1 });
  });
  it("shares nothing with the native, and takes whatever comes", () => {
    const native = { a: { b: [1] } };
    const notice = unreadNotice(what(native), on);
    (notice.native as { a: { b: number[] } }).a.b.push(2);
    expect(native).toEqual({ a: { b: [1] } });
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    for (const odd of [undefined, Symbol("s"), () => 1, 1n, new Date(NaN), loop, new Error(MARK), JSON.parse('{"__proto__":{"a":1},"b":2}')]) {
      expect(JSON.stringify(unreadNotice(what(odd), on))).not.toContain(MARK);
    }
  });
  it("is the payload of a valid event that the fold passes over", () => {
    const a = new StreamAssembler();
    a.emitExt("test", "unparsed", { ...unreadNotice(what({ note: MARK }, { name: "later" }), on) });
    const events = a.drain();
    expect(events).toEqual([{ seq: 0, type: "ext.test.unparsed", unit: "event", reason: "unknown", name: "later", native: { note: MARK } }]);
    expect(AgEvent.safeParse(events[0]).success).toBe(true);
    expect(reduce(events).needsResync).toBe(false);
  });
});

describe("unreadBlock", () => {
  const part = what({ type: "hologram", beam: MARK }, { unit: "part", name: "hologram" });
  it("holds the notice and says so", () => {
    expect(unreadBlock("test", part, off)).toEqual({ type: "provider-raw", vendor: "test", raw: { unit: "part", reason: "unknown", name: "hologram" }, partial: true });
  });
  it("with carryOriginal it holds the part, cleaned, and has no mark", () => {
    expect(unreadBlock("test", part, on)).toEqual({ type: "provider-raw", vendor: "test", raw: { type: "hologram", beam: MARK } });
    expect(unreadBlock("test", what({ apiKey: "Fake7739", instructions: MARK, a: 1 }), { ...on, leaveOut: ["instructions"] }).raw).toEqual({ a: 1 });
  });
  it("is a valid block, and the fold keeps `partial` and `providerMetadata`", () => {
    const block = { ...unreadBlock("test", part, off), providerMetadata: { test: { signature: "s" } } };
    expect(AgBlock.parse(block)).toEqual(block);
    const a = new StreamAssembler();
    a.emit({ type: "turn.start", turnId: "t", threadId: "h" });
    a.emit({ type: "message.start", id: "m", role: "assistant", turnId: "t", threadId: "h" });
    a.emit({ type: "content.block", messageId: "m", block } as never);
    a.emit({ type: "message.end", id: "m" });
    a.emit({ type: "turn.done", turnId: "t", finishReason: "stop", outcome: { type: "success" } });
    expect(reduce(a.drain()).result.messages[0]?.content).toEqual([block]);
  });
  it.each([
    { type: "code", language: "py", code: "1" },
    { type: "code-result", outcome: "ok", output: "1" },
    { type: "resource-link", uri: "https://h.example/a", name: "a" },
  ])("$type can hold providerMetadata too", (one) => {
    const block = { ...one, providerMetadata: { test: { signature: "s" } } };
    expect(AgBlock.parse(block)).toEqual(block);
  });
});

describe("memberFilter: a frame that goes out, without what nobody knows in it", () => {
  const options = { carryOriginal: false, carryErrorText: false };
  const known = { id: true, usage: { input: true, parts: [{ kind: true }] }, input: true } as const;
  it("takes an unknown member out at any depth and tells its name, once in a run for each kind of frame", () => {
    const filter = memberFilter(options);
    const frame = { id: "1", extra: "words", usage: { input: 3, price: "9 EUR", parts: [{ kind: "a", note: "n" }, { kind: "b", note: "m" }] }, input: { extra: "the app's own" } };
    expect(filter("status", frame, known)).toEqual({
      value: { id: "1", usage: { input: 3, parts: [{ kind: "a" }, { kind: "b" }] }, input: { extra: "the app's own" } },
      notices: ["extra", "usage.price", "usage.parts.note"].map((name) => ({ unit: "member", reason: "unknown", name })),
    });
    expect(filter("status", frame, known).notices).toEqual([]);
    expect(filter("other", { extra: 1 }, known).notices).toHaveLength(1);
    expect(memberFilter(options)("status", { extra: 1 }, known).notices).toHaveLength(1);
  });
  it("with carryOriginal it stays in its place in every frame, less known forms of keys, and its name is told once", () => {
    const filter = memberFilter({ ...options, carryOriginal: true });
    const frame = (n: number): JsonValue => ({ id: "1", extra: { password: "hunter2", a: n }, usage: { parts: [{ kind: "a", note: `n${n}` }] } });
    const kept = (n: number): JsonValue => ({ id: "1", extra: { a: n }, usage: { parts: [{ kind: "a", note: `n${n}` }] } });
    expect(filter("status", frame(1), known)).toEqual({ value: kept(1), notices: ["extra", "usage.parts.note"].map((name) => ({ unit: "member", reason: "unknown", name })) });
    for (const n of [2, 3]) expect(filter("status", frame(n), known)).toEqual({ value: kept(n), notices: [] });
    expect(filter("status", { access_token: "hunter2", [`sk-proj-${"a1B2".repeat(12)}`]: 1, "two words": 2, usage: "in words" }, known).value).toEqual({ "two words": 2, usage: "in words" });
  });
  it("with carryOriginal what stands beside a member counts, and what the package never sends stays away", () => {
    const filter = memberFilter({ ...options, carryOriginal: true, leaveOut: ["instructions"] });
    const pair = { name: "password", value: "hunter2hunter2" };
    const alone = memberFilter({ ...options, carryOriginal: true })("status", { more: pair }, {}).value;
    expect(filter("status", { more: pair, instructions: "be kind", deep: { instructions: "be kind", a: 1 } }, {}).value).toEqual({ ...(alone as object), deep: { a: 1 } });
    // The same pair, where only one half is unknown.
    expect(filter("status", { list: [pair] }, { list: [{ name: "plain" }] }).value).toEqual({ list: [(alone as { more: object }).more] });
  });
  it("with carryOriginal what the package keeps back stays back", () => {
    const filter = memberFilter({ ...options, carryOriginal: true, hide: (v) => JSON.parse(JSON.stringify(v).replaceAll("secret plan", "")) as JsonValue });
    expect(filter("status", { extra: "a secret plan" }, known).value).toEqual({ extra: "a " });
  });
  it("a known member of another form goes too, but for a number, a boolean and null", () => {
    const filter = memberFilter(options);
    expect(filter("status", { usage: "all of it, in words", id: "1" }, known)).toEqual({ value: { id: "1" }, notices: [{ unit: "member", reason: "malformed", name: "usage" }] });
    for (const usage of [null, 0, false]) expect(filter("status", { usage }, known).value).toEqual({ usage });
    expect(filter("status", { usage: { parts: { kind: "a" } } }, known).value).toEqual({ usage: {} });
    expect(filter("status", "words", known).value).toEqual({});
  });
  it("an object where a plain value belongs doesn't go out unread", () => {
    const by = { title: "plain", tags: "plain", start: "plain" } as const;
    const fine = { title: "words", tags: ["a", 1, null, true], start: 3 };
    expect(memberFilter(options)("citation", fine, by)).toEqual({ value: fine, notices: [] });
    for (const odd of [{ note: "password=hunter2hunter2" }, ["a", { note: "password=hunter2hunter2" }], [["a"]]]) {
      expect(memberFilter(options)("citation", { title: odd, start: 3 }, by)).toEqual({ value: { start: 3 }, notices: [{ unit: "member", reason: "malformed", name: "title" }] });
      const { value, notices } = memberFilter({ ...options, carryOriginal: true })("citation", { title: odd }, by);
      expect(value).toHaveProperty("title");
      expect(JSON.stringify(value)).not.toContain("hunter2");
      expect(notices).toEqual([{ unit: "member", reason: "malformed", name: "title" }]);
    }
  });
  it("where a member may have to go back unchanged, nothing is taken out", () => {
    const bag = { signature: "abc", more: { a: 1 } };
    expect(memberFilter(options)("bag", bag, {}, { unlisted: "stay" })).toEqual({ value: bag, notices: [] });
  });
  it("reads no more than the event's limit, if it has one", () => {
    const text = (first: string): string => `data:text/plain;base64,${btoa(`${first} ${"a,".repeat(330_000)}`)}`;
    const frame = { one: text("password=hunter2hunter2"), two: text("password=hunter2hunter2") };
    const { one, two } = memberFilter({ ...options, carryOriginal: true })("status", frame, {}, { limit: readLimit() }).value as { one: string; two: string };
    expect([one.length > 800_000, one === frame.one, two]).toEqual([true, false, "[removed]"]);
  });
  it("names no member that could be a key or that is no plain word, stops telling at some number, and is safe for odd names", () => {
    const filter = memberFilter(options);
    const odd = filter("status", { [`sk-proj-${"a1B2".repeat(12)}`]: 1, "two words": 2, constructor: "x" }, known);
    expect(odd.value).toEqual({});
    expect(odd.notices.map(({ name }) => name)).toEqual([undefined, undefined, "constructor"]);
    const many = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`m${i}`, i]));
    const all = filter("status", many, known);
    expect(all.value).toEqual({});
    expect(all.notices).toHaveLength(197);
    expect(filter("status", JSON.parse('{"__proto__":{"a":1},"id":"1"}') as never, known).value).toEqual({ id: "1" });
  });
  it("with carryOriginal no member is lost for its name, in a frame and in a notice, whatever is left out beside it", () => {
    const long = ["a", "b", "c"].map((letter) => letter.repeat(10_001));
    const members = { ...Object.fromEntries(long.map((name) => [name, name.slice(0, 2)])), id: "1" };
    expect(memberFilter(on)("status", members, known).value).toEqual({ "[removed]": "aa", "[removed] 2": "bb", "[removed] 3": "cc", id: "1" });
    expect(unreadNotice(what(members), on)).toMatchObject({ native: { "[removed]": "aa", "[removed] 2": "bb", "[removed] 3": "cc", id: "1" }, partial: true });
    expect(unreadNotice(what(members), { ...on, leaveOut: [long[0]!] }).native).toEqual({ "[removed] 2": "bb", "[removed] 3": "cc", id: "1" });
    const hide = (v: JsonValue): JsonValue => Object.fromEntries(Object.entries(v as object).slice(1));
    expect(unreadNotice(what(members), { ...on, hide }).native).toEqual({ "[removed]": "bb", "[removed] 2": "cc", id: "1" });
  });
});
