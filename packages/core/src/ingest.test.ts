import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AgEvent, JsonValue } from "./agjson.js";
import { ingestAgEvent, ingestAgEvents, type AgIngestReject } from "./ingest.js";
import { omittedFrom } from "./omitted.js";
import { type AgRecordReport, readStoredAgMessages } from "./record.js";
import { Reducer } from "./reduce.js";

describe("ingestAgEvent — consumer-lenient posture (SPEC §0.2)", () => {
  it("parses a known event", () => {
    const e = ingestAgEvent({ type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" });
    expect(e?.type).toBe("turn.start");
  });

  it("an unknown event type becomes the in-place ext.agjson.ignored stub, never a throw (additive-minor survival)", () => {
    expect(ingestAgEvent({ type: "poll.start", seq: 0 })).toEqual({
      type: "ext.agjson.ignored",
      seq: 0,
      ignoredType: "poll.start",
      raw: { type: "poll.start", seq: 0 },
    });
  });

  it("passes unknown TOP-LEVEL fields through untouched", () => {
    const e = ingestAgEvent({
      type: "turn.start",
      seq: 0,
      threadId: "th1",
      turnId: "t1",
      futureField: "kept",
    });
    expect(e).toMatchObject({ type: "turn.start", futureField: "kept" });
  });

  it("a malformed known-type event becomes the stub too (ignored, not skipped: it keeps its seq slot)", () => {
    // missing threadId/turnId
    expect(ingestAgEvent({ type: "turn.start", seq: 0 })).toEqual({
      type: "ext.agjson.ignored",
      seq: 0,
      ignoredType: "turn.start",
      raw: { type: "turn.start", seq: 0 },
    });
  });

  it("a non-envelope returns undefined and is reported through onReject, with its reason", () => {
    const rejects: AgIngestReject[] = [];
    const onReject = (r: AgIngestReject): void => void rejects.push(r);
    expect(ingestAgEvent("nope", { onReject })).toBeUndefined();
    expect(ingestAgEvent(null, { onReject })).toBeUndefined();
    expect(ingestAgEvent([{ type: "turn.start", seq: 0 }], { onReject })).toBeUndefined();
    expect(ingestAgEvent({ type: 7, seq: 0 }, { onReject })).toBeUndefined();
    expect(ingestAgEvent({ type: "turn.start" }, { onReject })).toBeUndefined();
    expect(ingestAgEvent({ type: "turn.start", seq: "0" }, { onReject })).toBeUndefined();
    expect(rejects.map((r) => r.reason)).toEqual([
      "not-object",
      "not-object",
      "not-object",
      "type-not-string",
      "seq-not-number",
      "seq-not-number",
    ]);
    expect(rejects[0]!.input).toBe("nope");
    // without a callback a non-envelope is still just undefined
    expect(ingestAgEvent("nope")).toBeUndefined();
  });

  it("ingestAgEvents keeps a mixed stream's slots: the unknown event rides as the stub, in place", () => {
    const out = ingestAgEvents([
      { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
      { type: "future.thing", seq: 1 },
      {
        type: "turn.done",
        seq: 2,
        turnId: "t1",
        outcome: { type: "success" },
        finishReason: "stop",
      },
    ]);
    expect(out.map((e) => e.type)).toEqual(["turn.start", "ext.agjson.ignored", "turn.done"]);
    expect(out.map((e) => e.seq)).toEqual([0, 1, 2]);
  });
});

describe("ingestAgEvent — wire data never sets the returned event's prototype (SPEC.md:759, :27)", () => {
  // JSON.parse keeps a `__proto__` key as an OWN data property, exactly as a
  // wire decoder hands it to a consumer.
  const wire = (): JsonValue[] =>
    JSON.parse(
      JSON.stringify([
        { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
        { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
        { type: "content.block", seq: 2, turnId: "t1", block: { type: "text", text: "kept" }, futureField: "rides" },
        { type: "message.end", seq: 3, id: "m1" },
        { type: "turn.done", seq: 4, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" },
      ]).replace('"futureField"', '"__proto__":{"transient":true},"futureField"'),
    ) as JsonValue[];

  it("the fixture really carries an own __proto__ key (non-vacuity)", () => {
    const cb = wire()[2] as { [k: string]: unknown };
    expect(Object.prototype.hasOwnProperty.call(cb, "__proto__")).toBe(true);
  });

  it("returns a plain object: Object.prototype, no own __proto__, nothing inherited", () => {
    const e = ingestAgEvent(wire()[2]!) as unknown as { [k: string]: unknown };
    expect(e).toBeDefined();
    expect(Object.getPrototypeOf(e)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(e, "__proto__")).toBe(false);
    expect(e["transient"]).toBeUndefined();
    expect("transient" in e).toBe(false);
  });

  it("the Reducer folds the validated block (no silent skip, no park)", () => {
    const r = new Reducer();
    for (const ev of ingestAgEvents(wire())) r.push(ev);
    expect(r.needsResync).toBe(false);
    const { messages } = r.result();
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toEqual([{ type: "text", text: "kept" }]);
  });

  it("other unknown top-level fields still pass through, in the key order a plain merge gives", () => {
    const e = ingestAgEvent(wire()[2]!) as unknown as { [k: string]: unknown };
    expect(e["futureField"]).toBe("rides");
    expect(Object.keys(e)).toEqual(["type", "seq", "turnId", "block", "futureField"]);
  });

  it("an event whose nested keys already follow the schema's order serializes like the old validated merge", () => {
    // Only true because this fixture's nested block is in schema order; see the
    // next test for the general case.
    const v = { type: "content.block", seq: 2, block: { type: "text", text: "x" }, futureField: 1 } as JsonValue;
    const expected = Object.assign({}, v, AgEvent.parse(v));
    expect(JSON.stringify(ingestAgEvent(v))).toBe(JSON.stringify(expected));
  });

  it("nested objects keep the PRODUCER's key order (not byte-identical to the old validated merge); keys and values are unchanged", () => {
    // The shape that reordered 64 corpus events in 0.6.5: usage with totalTokens
    // before reasoningTokens, where the schema declares reasoningTokens first.
    const v = {
      type: "turn.done",
      seq: 0,
      turnId: "t1",
      outcome: { type: "success" },
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, reasoningTokens: 1 },
    } as JsonValue;
    const got = ingestAgEvent(v) as unknown as { usage: { [k: string]: number } };
    expect(Object.keys(got.usage)).toEqual(["inputTokens", "outputTokens", "totalTokens", "reasoningTokens"]);
    const old = Object.assign({}, v, AgEvent.parse(v)) as unknown as { usage: { [k: string]: number } };
    expect(Object.keys(old.usage)).not.toEqual(Object.keys(got.usage)); // the disclosed reorder
    expect(got.usage).toEqual(old.usage); // same keys, same values
  });
});

describe("ingestAgEvent — unknown fields pass through at EVERY depth (SPEC.md:27; workspace#20 stage 1)", () => {
  type Rec = { [k: string]: unknown };
  const own = (o: unknown, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

  it("keeps a nested unknown key in turn.done.usage (depth 2) and inside usage.byModel (depth 4)", () => {
    const e = ingestAgEvent({
      type: "turn.done",
      seq: 0,
      turnId: "t1",
      outcome: { type: "success" },
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 2, zzCounter: 7, byModel: { m: { inputTokens: 1, zzPerModel: "x" } } },
    }) as unknown as Rec;
    const usage = e["usage"] as Rec;
    expect(usage["zzCounter"]).toBe(7);
    expect(((usage["byModel"] as Rec)["m"] as Rec)["zzPerModel"]).toBe("x");
  });

  it("keeps a nested unknown key in content.block.block (depth 2) and in a tool.done content element (depth 3)", () => {
    const cb = ingestAgEvent({ type: "content.block", seq: 0, block: { type: "text", text: "x", zzKey: "kept" } }) as unknown as Rec;
    expect((cb["block"] as Rec)["zzKey"]).toBe("kept");
    const td = ingestAgEvent({
      type: "tool.done",
      seq: 0,
      toolCallId: "c1",
      content: [{ type: "text", text: "ok", zzDeep: 1 }],
    }) as unknown as Rec;
    expect(((td["content"] as Rec[])[0] as Rec)["zzDeep"]).toBe(1);
  });

  it("drops `__proto__` at depth 2 and 3: plain prototypes, nothing inherited, the data block still folds", () => {
    // JSON.parse keeps `__proto__` as an OWN key at every depth, as a wire decoder would.
    const wire = JSON.parse(
      '[{"type":"turn.start","seq":0,"threadId":"th1","turnId":"t1"},' +
        '{"type":"message.start","seq":1,"id":"m1","role":"assistant","turnId":"t1","threadId":"th1"},' +
        '{"type":"content.block","seq":2,"turnId":"t1","block":{"type":"data","name":"d","__proto__":{"transient":true},' +
        '"data":{"k":1,"__proto__":{"polluted":true}}}},' +
        '{"type":"message.end","seq":3,"id":"m1"}]',
    ) as JsonValue[];
    const rawBlock = (wire[2] as Rec)["block"] as Rec;
    expect(own(rawBlock, "__proto__")).toBe(true); // non-vacuity: depth 2
    expect(own(rawBlock["data"], "__proto__")).toBe(true); // non-vacuity: depth 3
    const evs = ingestAgEvents(wire);
    const block = (evs[2] as unknown as Rec)["block"] as Rec;
    const data = block["data"] as Rec;
    for (const o of [block, data]) {
      expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
      expect(own(o, "__proto__")).toBe(false);
    }
    expect("transient" in block).toBe(false);
    expect("polluted" in data).toBe(false);
    const r = new Reducer();
    for (const ev of evs) r.push(ev);
    expect(r.needsResync).toBe(false);
    expect(r.result().messages[0]!.content).toEqual([{ type: "data", name: "d", data: { k: 1 } }]);
  });

  it("guard: agjson.ts has no value-changing zod combinator, so the raw copy IS the validated value", () => {
    // ingest returns a copy of the RAW input after validation (workspace#20 A.6).
    // That is only equal to the validated value while no schema rewrites values.
    // The one transform is JsonValue's own: it applies the z.union rules in one
    // iterative pass and returns the output that union returned, so it rewrites
    // nothing the union did not.
    const src = readFileSync(fileURLToPath(new URL("./agjson.ts", import.meta.url)), "utf8");
    const hits = src.match(/\.(transform|default|catch|pipe|overwrite|prefault)\(|z\.coerce|\.coerce\.|preprocess\(/g) ?? [];
    expect(hits).toEqual([".transform("]);
    expect(src).toContain("export const JsonValue: z.ZodType<JsonValue> = z.unknown().transform((v, ctx) => {");
  });

  it("premise: JsonValue's transform returns a copy equal to its input, as the union did (less an own __proto__ member, which the union never kept)", () => {
    const np = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: [2] });
    const battery: Array<[string, unknown]> = [
      ["nested object and array", { a: { b: [1, { c: "x" }, null, true] }, d: [] }],
      ["-0 at the root and nested", { z: -0, l: [-0] }],
      ["a null-prototype object", { inner: np }],
    ];
    for (const [, x] of battery) {
      const out = JsonValue.parse(x);
      expect(out).toEqual(x);
      expect(JSON.stringify(out)).toBe(JSON.stringify(x)); // key order kept
      expect(out).not.toBe(x); // a copy, never the input
    }
    expect(Object.is((JsonValue.parse({ z: -0 }) as { z: number }).z, -0)).toBe(true);
    const withProto = JSON.parse('{"__proto__":{"x":1},"a":{"__proto__":2,"b":1}}') as JsonValue;
    const out = JsonValue.parse(withProto) as Record<string, unknown>;
    expect(out).toEqual({ a: { b: 1 } });
    expect(Object.hasOwn(out, "__proto__")).toBe(false);
    expect(Object.hasOwn(out["a"] as object, "__proto__")).toBe(false);
    // and no copied node took the member as its prototype
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(out["a"])).toBe(Object.prototype);
  });
});

describe("ingestAgEvents — ignored envelopes keep their seq slot; non-envelopes occupy none (draft.4 §0.2, workspace#20 stage 2)", () => {
  type Rec = { [k: string]: unknown };
  // The spec's own malformed example (§10.20): message.remove id "*" without turnId, at seq 2.
  const stream = (mid: JsonValue): JsonValue[] => [
    { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" },
    { type: "message.start", seq: 1, id: "m1", role: "assistant", turnId: "t1", threadId: "th1" },
    mid,
    { type: "text.start", seq: 3, id: "x1", turnId: "t1" },
    { type: "text.delta", seq: 4, id: "x1", delta: "kept" },
    { type: "message.end", seq: 5, id: "m1" },
  ];
  const fold = (evs: AgEvent[]): Reducer => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r;
  };

  for (const [name, bad] of [
    ["a malformed known type", { type: "message.remove", seq: 2, id: "*" }],
    ["an undefined type", { type: "zz.start", seq: 2, zz: 1 }],
    ["an unknown enum value", { type: "turn.abort", seq: 2, turnId: "t9", reason: 7 }],
  ] as const) {
    it(`${name} mid-stream rides as ONE stub in its own slot, and the stream folds without parking`, () => {
      const evs = ingestAgEvents(stream(bad as unknown as JsonValue));
      const stubs = evs.filter((e) => e.type === "ext.agjson.ignored") as unknown as Rec[];
      expect(stubs).toHaveLength(1);
      expect(stubs[0]).toMatchObject({ seq: 2, ignoredType: (bad as Rec)["type"] });
      expect(stubs[0]!["raw"]).toEqual(bad);
      expect(() => AgEvent.parse(stubs[0])).not.toThrow(); // a valid typed ext event
      const r = fold(evs);
      expect(r.needsResync).toBe(false);
      expect(r.result().messages[0]!.content).toEqual([{ type: "text", text: "kept" }]);
    });
  }

  it("the stub's raw drops `__proto__` at every depth", () => {
    const bad = JSON.parse('{"type":"zz.start","seq":2,"__proto__":{"a":1},"n":{"__proto__":{"b":2},"k":1}}') as JsonValue;
    const stub = ingestAgEvent(bad) as unknown as Rec;
    const raw = stub["raw"] as Rec;
    const n = raw["n"] as Rec;
    for (const o of [stub, raw, n]) {
      expect(Object.getPrototypeOf(o)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(o, "__proto__")).toBe(false);
    }
    expect(raw).toEqual({ type: "zz.start", seq: 2, n: { k: 1 } });
  });

  it("control: a real seq gap still parks (the stub keeps slots, it does not invent them)", () => {
    const evs = ingestAgEvents(stream({ type: "message.remove", seq: 7, id: "*" }));
    expect(fold(evs).needsResync).toBe(true);
  });

  it("control: a non-envelope mid-stream advances nothing and is reported once", () => {
    const rejects: AgIngestReject[] = [];
    const s = stream({ type: "message.metadata", seq: 2, metadata: {} });
    const evs = ingestAgEvents([...s.slice(0, 2), "junk", ...s.slice(2)], { onReject: (r) => void rejects.push(r) });
    expect(rejects).toEqual([{ input: "junk", reason: "not-object" }]);
    expect(evs.map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(fold(evs).needsResync).toBe(false);
  });

  it("never throws, even when onReject throws", () => {
    const onReject = (): void => {
      throw new Error("host bug");
    };
    expect(() => ingestAgEvents(["junk", { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" }], { onReject })).not.toThrow();
    expect(ingestAgEvents(["junk", { type: "turn.start", seq: 0, threadId: "th1", turnId: "t1" }], { onReject })).toHaveLength(1);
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

describe("ingest — decoded events hold no own __proto__ and only ordinary prototypes (§13.7 decode)", () => {
  const text =
    '{"type":"state.delta","seq":0,"__proto__":{"a":1},"patch":{"k":{"__proto__":null,"v":[{"__proto__":[1],"w":"s"}]},"__proto__":"p"}}';

  it("a bare JSON.parse keeps the member at every depth (negative control)", () => {
    expect(protoOffenders(JSON.parse(text))).toEqual(["$.__proto__", "$.patch.__proto__", "$.patch.k.__proto__", "$.patch.k.v.0.__proto__"]);
  });

  it("ingestAgEvent drops it at every depth and keeps the siblings", () => {
    const e = ingestAgEvent(JSON.parse(text) as JsonValue);
    expect(e).toBeDefined();
    expect(protoOffenders(e)).toEqual([]);
    expect((e as unknown as { patch: unknown }).patch).toEqual({ k: { v: [{ w: "s" }] } });
  });

  it("a null-prototype event is accepted and decodes to ordinary objects", () => {
    const e = ingestAgEvent(nullPrototyped(JSON.parse('{"type":"state.delta","seq":0,"patch":{"k":{"v":1}}}')) as JsonValue);
    expect(e).toBeDefined();
    expect(protoOffenders(e)).toEqual([]);
    expect((e as unknown as { patch: unknown }).patch).toEqual({ k: { v: 1 } });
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

describe("ingest never throws, whatever it is given", () => {
  const event = { type: "message.metadata", seq: 3, metadata: { a: 1 }, extra: { b: [1] } };

  it("an input that can't be read at all is reported, and takes no slot", () => {
    for (const input of [revoked({}), revoked([]), breaksAtRead(event, 0)]) {
      const rejects: AgIngestReject[] = [];
      expect(ingestAgEvent(input as JsonValue, { onReject: (r) => void rejects.push(r) })).toBeUndefined();
      expect(rejects.map((r) => r.reason)).toEqual(["not-object"]);
      expect(rejects[0]?.input).toBe(input);
    }
    expect(ingestAgEvents([revoked({}) as JsonValue, event]).map((e) => e.seq)).toEqual([3]);
  });

  it("an input that breaks at any later read is the event, its stub, or no event", () => {
    const seen = new Set<string>();
    for (let reads = 0; reads < 200; reads++) {
      const out = ingestAgEvent(breaksAtRead(event, reads) as JsonValue);
      seen.add(out?.type ?? "none");
      if (out !== undefined) expect(out.seq).toBe(3);
      if (out?.type === "message.metadata") expect(out).toEqual(event);
    }
    expect([...seen].sort()).toEqual(["ext.agjson.ignored", "message.metadata", "none"]);
  });
});

describe("ingest reads a snapshot and a tool result element by element", () => {
  const odd = { type: "hologram", beam: [1] };
  const text = (words: string, more: object = {}): object => ({ type: "text", text: words, ...more });
  const message = (id: string, ...content: object[]): object => ({ id, role: "assistant", content, zzTop: 1 });
  const read = (event: object): AgEvent => ingestAgEvent(event as unknown as JsonValue)!;
  const places = (event: AgEvent): string[] => omittedFrom(event).map(({ path }) => path.join("."));
  /** Puts each value back at its place, in the order given. */
  const rebuilt = (event: AgEvent): unknown => {
    const root = structuredClone(event);
    for (const { path, raw } of omittedFrom(event)) {
      let at: unknown = root;
      for (const key of path.slice(0, -1)) at = (at as Record<string | number, unknown>)[key];
      (at as unknown[]).splice(path.at(-1) as number, 0, raw);
    }
    return root;
  };
  const snapshot = {
    type: "messages.snapshot", seq: 3, zzOwn: { a: 1 },
    messages: [message("m1", text("a", { zz: 1 }), odd, { type: "tool-result", toolCallId: "c", content: [odd, text("r")] }), { id: "m2", role: "robot", content: [] }, message("m3", odd)],
    memory: [{ id: "x", scope: "zz", value: 1 }, { id: "y", scope: "thread", value: 1 }],
    artifacts: [{ artifactId: "a1", turnId: "t", threadId: "h", parts: [text("p"), odd] }, { artifactId: "a2", turnId: "t", threadId: "h", parts: [] }],
  };

  it("a snapshot keeps all that can be read, and says what is missing and where", () => {
    const event = read(snapshot);
    expect(event).toEqual({
      ...snapshot,
      messages: [message("m1", text("a", { zz: 1 }), { type: "tool-result", toolCallId: "c", content: [text("r")] }), message("m3")],
      memory: [snapshot.memory[1]],
      artifacts: [{ artifactId: "a1", turnId: "t", threadId: "h", parts: [text("p")] }, { artifactId: "a2", turnId: "t", threadId: "h", parts: [] }],
    });
    expect(Object.keys(event)).toEqual(Object.keys(snapshot));
    expect(places(event)).toEqual(["messages.0.content.1", "messages.0.content.2.content.0", "messages.1", "messages.2.content.0", "memory.0", "artifacts.0.parts.1"]);
    expect(rebuilt(event)).toEqual(snapshot);
  });
  it("a tool result keeps its other blocks", () => {
    const event = { type: "tool.done", seq: 4, toolCallId: "c", outcome: "error", content: [odd, text("r"), odd], structuredContent: { a: 1 }, zz: 1 };
    expect(read(event)).toEqual({ ...event, content: [text("r")] });
    expect(rebuilt(read(event))).toEqual(event);
    expect(read({ ...event, content: [odd] })).toMatchObject({ type: "tool.done", content: [] });
  });
  it("what can be read whole has no omissions, and neither has a copy", () => {
    expect(omittedFrom(read({ type: "tool.done", seq: 1, toolCallId: "c", outcome: "ok", content: [text("r")] }))).toEqual([]);
    expect(omittedFrom(structuredClone(read(snapshot)))).toEqual([]);
  });
  it.each<[string, object]>([
    ["messages of which none can be read", { ...snapshot, messages: [{ id: "m2", role: "robot", content: [] }, 7] }],
    ["messages that is no list", { ...snapshot, messages: { 0: snapshot.messages[0] } }],
    ["memory that is no list", { ...snapshot, memory: "x" }],
    ["artifacts that is no list", { ...snapshot, artifacts: {} }],
    ["a turn that can't be read", { ...snapshot, turns: [{ turnId: 7 }] }],
    ["an artifact without its id", { ...snapshot, artifacts: [{ turnId: "t", threadId: "h", parts: [odd] }] }],
    ["parts that is no list", { ...snapshot, artifacts: [{ artifactId: "a", turnId: "t", threadId: "h", parts: 1 }] }],
    ["another member of a tool result", { type: "tool.done", seq: 3, toolCallId: "c", outcome: "zz", content: [odd] }],
    ["a tool result without content", { type: "tool.done", seq: 3, toolCallId: "c", outcome: "ok" }],
    ["a block in an event of its own", { type: "content.block", seq: 3, messageId: "m", block: { type: "tool-result", toolCallId: "c", content: [odd] } }],
    ["a part of an artifact's own event", { type: "artifact.delta", seq: 3, artifactId: "a", parts: [odd] }],
  ])("%s: the whole event is ignored", (_, event) => {
    expect(read(event)).toEqual({ type: "ext.agjson.ignored", seq: 3, ignoredType: (event as { type: string }).type, raw: event });
    expect(omittedFrom(read(event))).toEqual([]);
  });
  it("messages that is empty, and a message that lost all its blocks, are read", () => {
    expect(read({ ...snapshot, messages: [] })).toMatchObject({ type: "messages.snapshot", messages: [] });
    expect(read({ ...snapshot, messages: [message("m", odd)] })).toMatchObject({ messages: [{ id: "m", content: [] }] });
  });
  it("tells the caller once, and a callback that throws does no harm", () => {
    const told: [AgEvent, readonly AgRecordReport[]][] = [];
    const events = ingestAgEvents([snapshot, { type: "x", seq: 4 }] as unknown as JsonValue[], { onOmit: (event, omitted) => { told.push([event, omitted]); throw new Error("host"); } });
    expect(events).toHaveLength(2);
    expect(told).toEqual([[events[0], omittedFrom(events[0]!)]]);
  });
  it("shares nothing with what it was given, and changes nothing of it", () => {
    const before = structuredClone(snapshot);
    const event = read(snapshot) as unknown as { messages: { content: { text: string }[] }[]; zzOwn: { a: number } };
    event.messages[0]!.content[0]!.text = "changed";
    event.zzOwn.a = 2;
    (omittedFrom(event as unknown as AgEvent)[0]!.raw as { beam: number[] }).beam.push(2);
    expect(snapshot).toEqual(before);
  });
  it("a client that waits for a reload goes on with such a snapshot", () => {
    const client = new Reducer();
    for (const one of [{ type: "turn.start", seq: 0, turnId: "t", threadId: "h" }, { type: "state.delta", seq: 2, delta: [] }]) client.push(read(one));
    expect(client.needsResync).toBe(true);
    client.push(read({ type: "messages.snapshot", seq: 3, messages: snapshot.messages }));
    expect(client.needsResync).toBe(false);
    expect(client.result().messages.map(({ id }) => id)).toEqual(["m1", "m3"]);
  });
  it("a value that throws when it is read, and one that is too deep, are ignored whole", () => {
    let calls = 0;
    const evil = { ...snapshot, get memory(): unknown { if (++calls > 1) throw new Error("no"); return [odd]; } };
    expect(read(evil).type).toBe("ext.agjson.ignored");
    let deep: object = odd;
    for (let i = 0; i < 2000; i++) deep = { type: "tool-result", toolCallId: "c", content: [deep] };
    expect(read({ type: "tool.done", seq: 1, toolCallId: "c", outcome: "ok", content: [deep] }).type).toBe("ext.agjson.ignored");
  });
});

describe("a very long list", () => {
  it("of unreadable parts is reported part by part, and doesn't throw", () => {
    const parts = Array.from({ length: 150_000 }, () => ({ type: "later" }));
    const { value, reports } = readStoredAgMessages([{ id: "m", role: "assistant", content: [{ type: "tool-result", toolCallId: "c", content: parts }] }]);
    expect(value).toHaveLength(1);
    expect(reports).toHaveLength(150_000);
    const event = ingestAgEvent({ type: "messages.snapshot", seq: 0, messages: [{ id: "m", role: "assistant", content: parts }] });
    expect(event).toBeDefined();
  }, 60_000);
});
