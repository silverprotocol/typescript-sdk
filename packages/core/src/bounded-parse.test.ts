import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as core from "./index.js";
import { AGJSON_VERSION, EARLIER_INPUTS, AgA2uiSurfaceAction, AgBlock, AgClosedEvent, AgEvent, AgInput, AgMemoryRecord, AgMessage, AgMeta, AgUsage, JsonValue } from "./agjson.js";
import { boundRecord, boundRecordSkipReason, isBoundRecord } from "./bound-record.js";
import { checkAgInput } from "./input-check.js";
import { ingestAgEvent } from "./ingest.js";
import { omittedFrom } from "./omitted.js";
import { readStoredAgMemoryRecords, readStoredAgMessage } from "./record.js";

// The bounded-parse gate. `validate` (zod >= 4.6.0) stops a collection at the
// first element whose failure aborts; a failure that does not abort lets the
// loop run on and collect one issue per element. These tests walk every
// exported schema and fail on anything under a collection that can push a
// non-aborting issue, then plant one failing element per issue kind and count
// how many elements the check reads.

type Def = { type: string; checks?: { _zod: { def: { check: string; abort?: boolean; format?: string } } }[]; [k: string]: unknown };
type Node = { _zod: { def: Def } };
type Finding = { kind: string; path: string };

/** Everything under a collection loop that can push a non-aborting issue, and every node type reached. */
function audit(roots: [string, Node][]): { open: Finding[]; types: Set<string>; transforms: Set<Node> } {
  const seen = new Map<Node, Set<boolean>>();
  const lazy = new Map<Node, Node>();
  const open: Finding[] = [];
  const types = new Set<string>();
  const transforms = new Set<Node>();
  const visit = (s: Node, path: string, inColl: boolean): void => {
    const st = seen.get(s) ?? new Set<boolean>();
    if (st.has(inColl)) return;
    st.add(inColl);
    seen.set(s, st);
    const def = s._zod.def;
    types.add(def.type);
    if (inColl) {
      for (const ch of def.checks ?? []) if (ch._zod.def.abort !== true) open.push({ kind: `check ${ch._zod.def.check}${ch._zod.def.format ? ":" + ch._zod.def.format : ""}`, path });
      const catchall = def["catchall"] as Node | undefined;
      if (def.type === "object" && catchall?._zod.def.type === "never") open.push({ kind: "unrecognized_keys (strict object)", path });
      const keyType = def["keyType"] as Node | undefined;
      if (def.type === "record" && keyType && ["enum", "literal"].includes(keyType._zod.def.type)) open.push({ kind: "unrecognized_keys (exhaustive record)", path });
      if (def.type === "transform") transforms.add(s);
    }
    const go = (c: unknown, p: string, coll: boolean) => c && visit(c as Node, p, inColl || coll);
    switch (def.type) {
      case "object":
        for (const [k, c] of Object.entries(def["shape"] as Record<string, Node>)) go(c, `${path}.${k}`, false);
        if (def["catchall"]) go(def["catchall"], `${path}.{*}`, true);
        break;
      case "array": go(def["element"], `${path}[]`, true); break;
      case "set": go(def["valueType"], `${path}<set>`, true); break;
      case "map": go(def["keyType"], `${path}<k>`, true); go(def["valueType"], `${path}<v>`, true); break;
      case "record": go(def["keyType"], `${path}{k}`, true); go(def["valueType"], `${path}{v}`, true); break;
      case "tuple": (def["items"] as Node[]).forEach((c, i) => go(c, `${path}[${i}]`, false)); if (def["rest"]) go(def["rest"], `${path}[...]`, true); break;
      case "union": (def["options"] as Node[]).forEach((c, i) => go(c, `${path}|${i}`, false)); break;
      case "intersection": go(def["left"], `${path}&L`, false); go(def["right"], `${path}&R`, false); break;
      case "pipe": go(def["in"], `${path}>in`, false); go(def["out"], `${path}>out`, false); break;
      case "lazy": {
        let g = lazy.get(s);
        if (!g) { g = (def["getter"] as () => Node)(); lazy.set(s, g); }
        go(g, path, false);
        break;
      }
      default: if (def["innerType"]) go(def["innerType"], path, false);
    }
  };
  for (const [k, v] of roots) visit(v, k, false);
  return { open, types, transforms };
}

const exported = (): [string, Node][] =>
  Object.entries(core as Record<string, unknown>).filter(([, v]) => typeof v === "object" && v !== null && "_zod" in v) as [string, Node][];

/** The node types the AgInput classifier models; any other type is read as a leaf by its own parse. */
const CLASSIFIER_TYPES = ["optional", "lazy", "enum", "literal", "array", "record", "object", "union", "string", "number", "boolean", "unknown", "pipe", "transform"];

describe("bounded parse: the schema walk", () => {
  it("every check under a collection aborts, and no schema-level non-aborting issue sits under one", () => {
    expect(audit(exported()).open).toEqual([]);
  });

  it("the only transform under a collection is JsonValue's, which pushes one issue", () => {
    const { transforms } = audit(exported());
    const jv = (JsonValue as unknown as { _zod: { def: { out: Node } } })._zod.def.out;
    expect([...transforms]).toEqual([jv]);
    const r = z.array(JsonValue).safeParse(new Array(1000).fill(Infinity));
    expect(r.success).toBe(false);
    expect(r.success ? 0 : r.error.issues.length).toBe(1000);
    expect(r.success ? [] : [...new Set(r.error.issues.map((i) => i.code))]).toEqual(["custom"]);
  });

  it("AgInput reaches only node types the classifier models", () => {
    const { types } = audit([["AgInput", AgInput as unknown as Node]]);
    expect([...types].filter((t) => !CLASSIFIER_TYPES.includes(t))).toEqual([]);
  });

  it("the walk is not vacuous: a planted non-aborting check under a collection is found", () => {
    const planted = z.object({ xs: z.array(z.object({ n: z.number().int() })), ok: z.array(z.number().int({ abort: true })) });
    expect(audit([["planted", planted as unknown as Node]]).open).toEqual([{ kind: "check number_format:safeint", path: "planted.xs[].n" }]);
    const refined = z.array(z.object({ a: z.string() }).superRefine(() => undefined));
    expect(audit([["refined", refined as unknown as Node]]).open.map((f) => f.kind)).toEqual(["check custom"]);
    const strict = z.array(z.strictObject({ a: z.string() }));
    expect(audit([["strict", strict as unknown as Node]]).open.map((f) => f.kind)).toEqual(["unrecognized_keys (strict object)"]);
  });
});

// One failing element per issue kind, N of them in an array that counts its
// index reads: a check that stops at the first failing element reads one, a
// check that does not reads them all. AgEvent's `ext.*` arm copies every
// member of an event once through its JSON-value catch-all (one linear pass,
// no issue list), so an AgEvent route reads N + 1 and its closed arm reads 1.
const N = 2000;
const counted = (el: unknown): { arr: unknown[]; reads: () => number } => {
  let n = 0;
  const arr = new Proxy(new Array(N).fill(el), { get: (t, k, r) => { if (typeof k === "string" && /^\d+$/.test(k)) n++; return Reflect.get(t, k, r); } });
  return { arr, reads: () => n };
};
const ENV = { protocol: "agjson", version: AGJSON_VERSION, threadId: "th", turnId: "t1" };
const TD = { type: "tool.done", seq: 3, turnId: "t1", toolCallId: "c1", outcome: "ok", isError: false, messageId: "c1:result" };
const vf = { surfaceId: "s", surface: "a2ui", a2uiMessage: "error", message: "m" };
const validate = (s: unknown, v: unknown) => (s as { validate: (x: unknown) => boolean }).validate(v);
/** An input of an earlier revision, whose kinds hold what this one's no longer do. */
const AgEarlier = EARLIER_INPUTS["1.0.0-rc.8"]!;
const OLD = { ...ENV, version: "1.0.0-rc.8" };
const serves = { serves: ["1.0.0-rc.8"] };
const start = (content: unknown) => ({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content }] });

describe("bounded parse: one failing element per issue kind stops the check", () => {
  const ev = (a: unknown[]) => ({ ...TD, content: a });
  const ui = (a: unknown[]) => ({ ...OLD, kind: "resume", uiActions: a });
  const cases: [string, unknown, unknown, (arr: unknown[]) => unknown, number][] = [
    ["resource-link size past the safe-integer range (AgEvent)", { type: "resource-link", uri: "u", size: 1e99 }, AgEvent, ev, N + 1],
    ["resource-link size past the safe-integer range (AgEvent, closed arm)", { type: "resource-link", uri: "u", size: 1e99 }, AgClosedEvent, ev, 1],
    ["resource-link size past the safe-integer range (AgInput start)", { type: "resource-link", uri: "u", size: 1e99 }, AgInput, start, 1],
    ["resource-link size past the safe-integer range (AgMessage)", { type: "resource-link", uri: "u", size: 1e99 }, AgMessage, (a) => ({ id: "m", role: "user", content: a }), 1],
    ["A2UI error VALIDATION_FAILED without path", { ...vf, code: "VALIDATION_FAILED" }, AgEarlier, ui, 1],
    ["A2UI error with both surfaceId and functionCallId", { ...vf, code: "X", functionCallId: "f" }, AgEarlier, ui, 1],
    ["grantModeId on an answer that is not resolved", { askId: "a", status: "declined", grantModeId: "g" }, AgEarlier, (a) => ({ ...OLD, kind: "resume", answers: a }), 1],
    ["a non-JSON number in a block's _meta (closed arm)", { type: "text", text: "x", _meta: { k: Infinity } }, AgClosedEvent, ev, 1],
    ["a wrong-type element (closed arm)", 0, AgClosedEvent, ev, 1],
  ];
  // 1.0: AgA2uiSurfaceAction carries the wantResponse refinement.
  if (((AgA2uiSurfaceAction as unknown as Node)._zod.def.checks ?? []).length > 0)
    cases.push(["A2UI action wantResponse without actionId", { surfaceId: "s", surface: "a2ui", a2uiMessage: "action", name: "n", sourceComponentId: "c", timestamp: "t", context: {}, wantResponse: true }, AgEarlier, ui, 1]);
  for (const [name, el, schema, wrap, bound] of cases) {
    it(name, () => {
      const { arr, reads } = counted(el);
      expect(validate(schema, wrap(arr))).toBe(false);
      expect(reads()).toBeLessThanOrEqual(bound);
    });
  }

  it("ingest, the stored-record reader and checkAgInput decide validity with validate, never a full parse", () => {
    const spies = [vi.spyOn(AgEvent, "safeParse"), vi.spyOn(AgMessage, "safeParse"), vi.spyOn(AgInput, "safeParse")];
    try {
      const bad = new Array(N).fill({ type: "resource-link", uri: "u", size: 1e99 });
      const seen = ingestAgEvent({ ...TD, content: bad } as unknown as Parameters<typeof ingestAgEvent>[0]);
      expect([seen?.type, omittedFrom(seen!).length]).toEqual(["tool.done", N]);
      expect(readStoredAgMessage({ id: "m", threadId: "th", turnId: "t1", role: "assistant", content: bad }).reports?.length).toBe(N);
      expect(checkAgInput(start(bad))).toEqual({ ok: false, code: "malformed", path: ["messages", 0, "content", 0, "size"] });
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("the stored-record reader omits an element whose inner array fails, with one report", () => {
    const out = readStoredAgMessage({ id: "m", threadId: "th", turnId: "t1", role: "assistant", content: [{ type: "text", text: "x", citations: new Array(N).fill(0) }] });
    expect(out.reports?.length).toBe(1);
    const c = counted(0);
    expect(validate(AgMessage, { id: "m", role: "assistant", content: [{ type: "text", text: "x", citations: c.arr }] })).toBe(false);
    expect(c.reads()).toBeLessThanOrEqual(1);
  });

  it("checkAgInput classes a fault in the LAST of many valid blocks within a bound (each lazy block schema is built once)", () => {
    const content = [...Array.from({ length: 40_000 }, () => ({ type: "text", text: "" })), { type: "zz" }];
    const t = performance.now();
    expect(checkAgInput(start(content))).toEqual({ ok: false, code: "unknown-value", path: ["messages", 0, "content", 40_000, "type"] });
    expect(performance.now() - t).toBeLessThan(20_000);
  });
});

describe("checkAgInput without validate (zod below 4.6.0): the walk runs first", () => {
  const withoutValidate = <T>(f: () => T): T => {
    const own = Object.getOwnPropertyDescriptor(AgInput, "validate");
    Object.defineProperty(AgInput, "validate", { value: undefined, configurable: true, writable: true });
    try {
      return f();
    } finally {
      if (own) Object.defineProperty(AgInput, "validate", own);
      else delete (AgInput as unknown as { validate?: unknown }).validate;
    }
  };
  it("classes as with validate, and accepts a valid input through one parse", () => {
    const bad = start([{ type: "text", text: "" }, { type: "zz" }, 0]);
    const good = start([{ type: "text", text: "x" }]);
    const unknown = start([{ type: "text", text: "" }, { type: "zz" }]);
    const want = [checkAgInput(bad), checkAgInput(good), checkAgInput(unknown)];
    expect(withoutValidate(() => [checkAgInput(bad), checkAgInput(good), checkAgInput(unknown)])).toEqual(want);
    expect(want.map((r) => (r.ok ? "ok" : r.code))).toEqual(["malformed", "ok", "unknown-value"]);
  });
  it("a many-element malformed input is placed by the walk, no parse", () => {
    const spy = vi.spyOn(AgInput, "safeParse");
    try {
      expect(withoutValidate(() => checkAgInput(start(new Array(N).fill(0))))).toEqual({ ok: false, code: "malformed", path: ["messages", 0, "content", 0] });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("checkAgInput: the rejections the walk cannot place", () => {
  it("a validate throw is malformed at []", () => {
    // a member that reads as JSON once, then throws: the JSON check passes and the schema check throws
    let reads = 0;
    const blk = Object.defineProperty({ type: "text" }, "text", { get: () => { if (reads++ > 0) throw new Error("second read"); return "x"; }, enumerable: true });
    expect(checkAgInput(start([blk]))).toEqual({ ok: false, code: "malformed", path: [] });
  });

  it("a record with a symbol key is malformed at the record", () => {
    expect(checkAgInput({ ...ENV, kind: "start", messages: [], metadata: { a: 1, [Symbol("k")]: 1 } })).toEqual({ ok: false, code: "malformed", path: ["metadata"] });
  });

  it("an own __proto__ key in a record is skipped, as the schema skips it", () => {
    const v = JSON.parse(`{"protocol":"agjson","version":"${AGJSON_VERSION}","threadId":"th","turnId":"t1","kind":"start","messages":[{"id":"a","role":"user","content":[],"usage":{"byModel":{"__proto__":5}}},{"id":"b","role":"zz","content":[]}]}`);
    expect(checkAgInput(v)).toEqual({ ok: false, code: "unknown-value", path: ["messages", 1, "role"] });
  });
});

// ── Records, and a walk that counts instead of reading zod's rules ──────────
// The audit above reads each node's definition and applies zod's stop rule from
// memory, so it cannot see a loop that has no stop: zod's record loop keeps one
// issue set per failing value. The checks below count. Each wraps a schema's
// run hook and counts the calls that returned issues ("failing visits") while a
// collection of N failing entries is validated: a loop that stops at the first
// aborting entry visits one.
type Run = (p: { value: unknown; issues: unknown[] }, c: unknown) => unknown;
function failingVisits(target: unknown, f: () => unknown): number {
  const zz = (target as { _zod: { run: Run } })._zod;
  const run = zz.run;
  let n = 0;
  zz.run = (p, c) => {
    const r = run(p, c) as { issues?: unknown[] } | Promise<unknown>;
    if (!(r instanceof Promise) && (r.issues?.length ?? 0) > 0) n++;
    return r;
  };
  try {
    f();
  } finally {
    zz.run = run;
  }
  return n;
}

/** Every array, record, set and map node reachable from `roots`, with the schema its loop runs per entry. */
function collections(roots: [string, Node][]): { path: string; node: Node; entry: Node; kind: string }[] {
  const seen = new Set<Node>();
  const lazy = new Map<Node, Node>();
  const out: { path: string; node: Node; entry: Node; kind: string }[] = [];
  const visit = (s: Node, path: string): void => {
    if (seen.has(s)) return;
    seen.add(s);
    const def = s._zod.def;
    const go = (c: unknown, p: string) => c && visit(c as Node, p);
    switch (def.type) {
      case "object":
        for (const [k, c] of Object.entries(def["shape"] as Record<string, Node>)) go(c, `${path}.${k}`);
        if (def["catchall"]) go(def["catchall"], `${path}.{*}`);
        break;
      case "array": out.push({ path, node: s, entry: def["element"] as Node, kind: "array" }); go(def["element"], `${path}[]`); break;
      case "record": out.push({ path, node: s, entry: def["valueType"] as Node, kind: "record" }); go(def["valueType"], `${path}{v}`); break;
      case "set": out.push({ path, node: s, entry: def["valueType"] as Node, kind: "set" }); go(def["valueType"], `${path}<set>`); break;
      case "map": out.push({ path, node: s, entry: def["valueType"] as Node, kind: "map" }); go(def["keyType"], `${path}<k>`); go(def["valueType"], `${path}<v>`); break;
      case "tuple": (def["items"] as Node[]).forEach((c, i) => go(c, `${path}[${i}]`)); if (def["rest"]) go(def["rest"], `${path}[...]`); break;
      case "union": (def["options"] as Node[]).forEach((c, i) => go(c, `${path}|${i}`)); break;
      case "intersection": go(def["left"], `${path}&L`); go(def["right"], `${path}&R`); break;
      case "pipe": go(def["in"], `${path}>in`); go(def["out"], `${path}>out`); break;
      case "lazy": {
        let g = lazy.get(s);
        if (!g) { g = (def["getter"] as () => Node)(); lazy.set(s, g); }
        go(g, path);
        break;
      }
      default: if (def["innerType"]) go(def["innerType"], path);
    }
  };
  for (const [k, v] of roots) visit(v, k);
  return out;
}

/** Failing-entry probes: a Symbol, non-JSON numbers and a function, then each JSON kind. */
const PROBES: unknown[] = [Symbol("x"), Infinity, () => 0, undefined, "s", 0, true, null, [], {}];

/** Collections whose entry accepts every probe today (z.unknown context maps): reviewed, so a new one is a finding. */
const SKIPPED: string[] = ["record AgA2uiSurfaceAction.context"];

/** The collections whose loop visits more than one failing entry under validate, with the count. */
function unbounded(roots: [string, Node][]): { path: string; kind: string; visits: number }[] {
  const found: { path: string; kind: string; visits: number }[] = [];
  for (const { path, node, entry, kind } of collections(roots)) {
    // The guard does not run key schemas, so a record whose key schema can fail is
    // a finding in itself (zod's loop keeps one issue per failing key).
    if (kind === "record") {
      const k = (node._zod.def["keyType"] as Node)._zod.def as Def & { coerce?: boolean };
      if (k.type !== "string" || (k.checks?.length ?? 0) > 0 || k.coerce === true || k.format !== undefined) {
        found.push({ path, kind: "record key schema", visits: 0 });
        continue;
      }
    }
    // The first probe the entry schema rejects. An entry that accepts every probe is
    // skipped here and listed by skippedEntries (it may still fail on other values).
    const probe = PROBES.find((x) => !validate(entry, x));
    if (probe === undefined) continue;
    const valid = PROBES.find((x) => validate(entry, x));
    // N failing; one valid then N failing (a guard that stops only when the FIRST value
    // fails); 3001 valid then N failing; and 5000 failing (above any key-count threshold).
    const fills: unknown[][] = [Array.from({ length: N }, () => probe), Array.from({ length: 5000 }, () => probe)];
    if (valid !== undefined) {
      fills.push([valid, ...Array.from({ length: N }, () => probe)]);
      fills.push([...Array.from({ length: 3001 }, () => valid), ...Array.from({ length: N }, () => probe)]);
    }
    let visits = 0;
    for (const fill of fills) {
      const value = kind === "array" ? fill : kind === "set" ? new Set(fill) : kind === "map" ? new Map(fill.map((x, i) => [i, x])) : Object.fromEntries(fill.map((x, i) => [`k${i}`, x]));
      visits = Math.max(visits, failingVisits(entry, () => validate(node, value)));
    }
    if (visits > 1) found.push({ path, kind, visits });
  }
  return found;
}

/** Collections whose entry schema accepts every probe: the counted walk cannot fill them with failing entries. */
function skippedEntries(roots: [string, Node][]): string[] {
  return collections(roots)
    .filter(({ entry }) => PROBES.every((x) => validate(entry, x)))
    .map(({ path, kind }) => `${kind} ${path}`);
}

describe("bounded parse: every collection loop, counted", () => {
  it("no collection reachable from core's exports visits more than one failing entry under validate", () => {
    const all = collections(exported());
    expect(all.filter((c) => c.kind === "record").length).toBeGreaterThan(0);
    expect(unbounded(exported())).toEqual([]);
  });

  it("the collections the counted walk skips (entries that accept every probe) are exactly these", () => {
    expect(skippedEntries(exported())).toEqual(SKIPPED);
  });

  it("the count is not vacuous: zod's own record keeps every failing value, an array stops at the first", () => {
    const planted = z.object({ m: z.record(z.string(), z.object({ n: z.number() })), a: z.array(z.object({ n: z.number() })) });
    expect(unbounded([["planted", planted as unknown as Node]])).toEqual([{ path: "planted.m", kind: "record", visits: 5000 }]);
  });

  it("the count is not vacuous for a guard that stops only when the FIRST value fails", () => {
    const rec = z.record(z.string(), z.number());
    const own = rec as unknown as { _zod: { run: Run } };
    const run = own._zod.run;
    own._zod.run = (p, c) => {
      const v = p.value as Record<string, unknown>;
      const first = v && typeof v === "object" ? Object.values(v)[0] : undefined;
      if ((c as { abortEarly?: boolean } | undefined)?.abortEarly === true && typeof first !== "number") {
        p.issues.push({ code: "custom", path: [], message: "x" } as never);
        return p;
      }
      return run(p, c);
    };
    expect(unbounded([["planted", z.object({ r: rec }) as unknown as Node]])).toEqual([{ path: "planted.r", kind: "record", visits: N }]);
  });

  it("the count is not vacuous for keys or a Symbol-accepting value: each planted record is a finding", () => {
    const planted = z.object({
      rx: z.record(z.string().regex(/^a/), z.number()),
      email: z.record(z.email(), z.number()),
      tpl: z.record(z.templateLiteral(["a", z.string()]), z.number()),
      sym: z.record(z.string(), z.symbol()),
      ok: z.record(z.string(), z.unknown()),
    });
    expect(unbounded([["planted", planted as unknown as Node]])).toEqual([
      { path: "planted.rx", kind: "record key schema", visits: 0 },
      { path: "planted.email", kind: "record key schema", visits: 0 },
      { path: "planted.tpl", kind: "record key schema", visits: 0 },
      { path: "planted.sym", kind: "record", visits: 5000 },
    ]);
  });
});

describe("bounded parse: records through each entry point", () => {
  const failingByModel = () => Object.fromEntries(Array.from({ length: N }, (_, i) => [`m${i}`, { inputTokens: "x" }]));
  const failingMeta = () => Object.fromEntries(Array.from({ length: N }, (_, i) => [`k${i}`, Infinity]));
  const TDONE = { type: "turn.done", seq: 3, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" };

  it("ingestAgEvent: a turn.done whose usage.byModel holds N failing values", () => {
    expect(validate(AgEvent, { ...TDONE, usage: { byModel: { m: { inputTokens: 1 } } } })).toBe(true);
    let out: unknown;
    const visits = failingVisits(AgUsage, () => (out = ingestAgEvent({ ...TDONE, usage: { byModel: failingByModel() } } as unknown as Parameters<typeof ingestAgEvent>[0])));
    expect((out as { type: string }).type).toBe("ext.agjson.ignored");
    expect(visits).toBeLessThanOrEqual(2);
  });

  it("ingestAgEvent: a tool.done block whose _meta holds N non-JSON values", () => {
    const visits = failingVisits(JsonValue, () => ingestAgEvent({ type: "tool.done", seq: 3, turnId: "t1", toolCallId: "c1", outcome: "ok", isError: false, messageId: "c1:result", content: [{ type: "text", text: "x", _meta: failingMeta() }] } as unknown as Parameters<typeof ingestAgEvent>[0]));
    expect(visits).toBeLessThanOrEqual(3);
  });

  it("readStoredAgMessage: usage.byModel, and a block's _meta", () => {
    const msg = { id: "m", threadId: "th", turnId: "t1", role: "assistant" };
    let out: ReturnType<typeof readStoredAgMessage> | undefined;
    expect(failingVisits(AgUsage, () => (out = readStoredAgMessage({ ...msg, content: [], usage: { byModel: failingByModel() } })))).toBeLessThanOrEqual(2);
    expect(out?.value).toBeUndefined();
    // A non-JSON _meta never reaches the schema: the stored-JSON check reports the record first.
    expect(failingVisits(JsonValue, () => (out = readStoredAgMessage({ ...msg, content: [{ type: "text", text: "x", _meta: failingMeta() }] })))).toBe(0);
    expect(out?.reports?.map((r) => r.path)).toEqual([[]]);
  });

  it("readStoredAgMemoryRecords: a record's _meta (non-JSON, so the stored-JSON check reports it first)", () => {
    let out: ReturnType<typeof readStoredAgMemoryRecords> | undefined;
    expect(failingVisits(JsonValue, () => (out = readStoredAgMemoryRecords([{ scope: "agent", value: 1, _meta: failingMeta() }])))).toBe(0);
    expect(out?.reports?.map((r) => r.path)).toEqual([[0]]);
  });

  it("a valid prefix before N failing values: each entry point visits at most one failing value", () => {
    const ok = { inputTokens: 1 };
    for (const prefix of [1, 3001, 5000]) {
      const byModel = () => Object.fromEntries([
        ...Array.from({ length: prefix }, (_, i) => [`v${i}`, ok]),
        ...Array.from({ length: N }, (_, i) => [`m${i}`, { inputTokens: "x" }]),
      ]);
      const msg = { id: "m", threadId: "th", turnId: "t1", role: "assistant", content: [] };
      expect(failingVisits(AgUsage, () => ingestAgEvent({ ...TDONE, usage: { byModel: byModel() } } as unknown as Parameters<typeof ingestAgEvent>[0]))).toBeLessThanOrEqual(2);
      expect(failingVisits(AgUsage, () => readStoredAgMessage({ ...msg, usage: { byModel: byModel() } }))).toBeLessThanOrEqual(2);
      expect(failingVisits(AgUsage, () => checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [], usage: { byModel: byModel() } }] }))).toBeLessThanOrEqual(2);
    }
    const meta = () => ({ v0: 1, ...Object.fromEntries(Array.from({ length: N }, (_, i) => [`k${i}`, Infinity])) });
    expect(failingVisits(JsonValue, () => ingestAgEvent({ type: "tool.done", seq: 3, turnId: "t1", toolCallId: "c1", outcome: "ok", isError: false, messageId: "c1:result", content: [{ type: "text", text: "x", _meta: meta() }] } as unknown as Parameters<typeof ingestAgEvent>[0]))).toBeLessThanOrEqual(3);
  });

  it("a bound record nested in a bound record's value keeps abortEarly: usage.byModel.a.byModel holding N failing values, with or without a valid sibling before it", () => {
    const ok = { inputTokens: 1 };
    const msg = { id: "m", threadId: "th", turnId: "t1", role: "assistant", content: [] };
    for (const outer of [0, 1]) {
      for (const prefix of [0, 1]) {
        const byModel = () => ({
          ...Object.fromEntries(Array.from({ length: outer }, (_, i) => [`z${i}`, ok])),
          a: { byModel: Object.fromEntries([
            ...Array.from({ length: prefix }, (_, i) => [`v${i}`, ok]),
            ...Array.from({ length: N }, (_, i) => [`m${i}`, { inputTokens: "x" }]),
          ]) },
        });
        expect(failingVisits(AgUsage, () => ingestAgEvent({ ...TDONE, usage: { byModel: byModel() } } as unknown as Parameters<typeof ingestAgEvent>[0]))).toBeLessThanOrEqual(3);
        expect(failingVisits(AgUsage, () => readStoredAgMessage({ ...msg, usage: { byModel: byModel() } }))).toBeLessThanOrEqual(3);
        expect(failingVisits(AgUsage, () => checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [], usage: { byModel: byModel() } }] }))).toBeLessThanOrEqual(3);
      }
    }
  });

  it("a record of 10,000 failing values stops at the first, as a smaller one does", () => {
    const big = Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`m${i}`, { inputTokens: "x" }]));
    expect(failingVisits(AgUsage, () => ingestAgEvent({ ...TDONE, usage: { byModel: big } } as unknown as Parameters<typeof ingestAgEvent>[0]))).toBeLessThanOrEqual(2);
  });

  it("checkAgInput: a message's usage.byModel", () => {
    let out: unknown;
    const visits = failingVisits(AgUsage, () => (out = checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [], usage: { byModel: failingByModel() } }] })));
    expect(out).toEqual({ ok: false, code: "malformed", path: ["messages", 0, "usage", "byModel", "m0", "inputTokens"] });
    expect(visits).toBeLessThanOrEqual(2);
  });

  it("the stored-record readers decide each element and record with validate, never a full parse", () => {
    const spies = [vi.spyOn(AgBlock, "safeParse"), vi.spyOn(AgMemoryRecord, "safeParse"), vi.spyOn(AgMessage, "safeParse")];
    try {
      const inner = { type: "text", text: "x", citations: new Array(N).fill(0) };
      expect(readStoredAgMessage({ id: "m", threadId: "th", turnId: "t1", role: "assistant", content: [inner, { type: "text", text: "ok" }] }).reports?.length).toBe(1);
      expect(readStoredAgMemoryRecords([{ scope: "agent", value: 1, _meta: failingMeta() }, { scope: "agent", value: 2 }]).value.length).toBe(1);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("outside validate the record is zod's own: safeParse keeps one issue per failing value", () => {
    const r = AgUsage.safeParse({ byModel: { a: { inputTokens: "x" }, b: { inputTokens: "y" } } });
    expect(r.success ? [] : r.error.issues.map((i) => i.path)).toEqual([["byModel", "a", "inputTokens"], ["byModel", "b", "inputTokens"]]);
  });
});

describe("checkAgInput: a record's values are classed before its symbol keys, as zod orders them", () => {
  it("a failing value beside a symbol key is malformed at the value", () => {
    const byModel = { a: { inputTokens: "x" }, [Symbol("k")]: {} };
    expect(checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [], usage: { byModel } }] })).toEqual({ ok: false, code: "malformed", path: ["messages", 0, "usage", "byModel", "a", "inputTokens"] });
  });
  it("a non-enumerable symbol key is skipped, as zod skips it", () => {
    const metadata = Object.defineProperty({ a: 1 }, Symbol("k"), { value: 1, enumerable: false });
    expect(checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "zz", content: [] }], metadata })).toEqual({ ok: false, code: "unknown-value", path: ["messages", 0, "role"] });
  });
});

describe("checkAgInput: the rules a mutation of the classifier would bend", () => {
  it("an object's refinement runs when that object has no unknown-value of its own, whatever came before it", () => {
    // answers[0] is unknown-value; answers[1] fails its refinement: malformed wins, at answers[1]
    expect(checkAgInput({ ...OLD, kind: "resume", answers: [{ askId: "a", status: "zz" }, { askId: "b", status: "declined", grantModeId: "g" }] }, serves)).toEqual({ ok: false, code: "malformed", path: ["answers", 1] });
  });

  it("an A2UI error that breaks both rules is placed by the one-of rule first, as the reference orders them", () => {
    const vf = { surfaceId: "s", surface: "a2ui", a2uiMessage: "error", message: "m" };
    expect(checkAgInput({ ...OLD, kind: "resume", uiActions: [{ ...vf, code: "VALIDATION_FAILED", functionCallId: "f" }] }, serves)).toEqual({ ok: false, code: "malformed", path: ["uiActions", 0, "surfaceId"] });
    expect(checkAgInput({ ...OLD, kind: "resume", uiActions: [{ ...vf, code: "VALIDATION_FAILED" }] }, serves)).toEqual({ ok: false, code: "malformed", path: ["uiActions", 0, "path"] });
  });

  it("a rejection the walk cannot place is malformed at [], never an acceptance", () => {
    const good = { ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [{ type: "text", text: "x" }] }] };
    expect(checkAgInput(good).ok).toBe(true);
    const spy = vi.spyOn(AgInput as unknown as { validate: (v: unknown) => boolean }, "validate").mockReturnValue(false);
    try {
      expect(checkAgInput(good)).toEqual({ ok: false, code: "malformed", path: [] });
    } finally {
      spy.mockRestore();
    }
  });

  it("core declares the zod floor that gives schemas validate (>= 4.6.0)", async () => {
    const { readFileSync } = await import("node:fs");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { dependencies: Record<string, string> };
    const m = /^\^?(\d+)\.(\d+)\./.exec(pkg.dependencies["zod"] ?? "");
    expect(m).not.toBeNull();
    expect(Number(m![1]) > 4 || (Number(m![1]) === 4 && Number(m![2]) >= 6)).toBe(true);
    expect(typeof (AgInput as unknown as { validate?: unknown }).validate).toBe("function");
  });
});

// The record guard re-implements zod's record loop under validate, so these
// pin that it decides acceptance, and builds the output, exactly as zod's own
// loop: safeParse without abortEarly never reaches the guard and is the oracle.
describe("the record guard: acceptance and output equal zod's own loop", () => {
  class Box {
    inputTokens = 1;
  }
  const SYM = Symbol("s");
  const many = (n: number, at: number | undefined, badVal: unknown, okVal: unknown) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i === at ? badVal : okVal]));
  const withNonEnum = (o: Record<string, unknown>, k: string, v: unknown) => {
    Object.defineProperty(o, k, { value: v, enumerable: false });
    return o;
  };
  const withOwnProto = (o: Record<string, unknown>, v: unknown) => {
    Object.defineProperty(o, "__proto__", { value: v, enumerable: true, configurable: true, writable: true });
    return o;
  };
  const cases = (badVal: unknown, okVal: unknown): [string, () => unknown][] => [
    ["empty", () => ({})],
    ["one valid", () => ({ a: okVal })],
    ["failing first", () => ({ a: badVal, b: okVal, c: okVal })],
    ["failing middle", () => ({ a: okVal, b: badVal, c: okVal })],
    ["failing last", () => ({ a: okVal, b: okVal, c: badVal })],
    ["failing after 3000 valid", () => many(3001, 3000, badVal, okVal)],
    ["failing at 1500 of 3001", () => many(3001, 1500, badVal, okVal)],
    ["3001 valid", () => many(3001, undefined, badVal, okVal)],
    ["all failing", () => many(50, undefined, badVal, badVal)],
    ["an own __proto__ key holding a failing value", () => withOwnProto({ a: okVal }, badVal)],
    ["a non-enumerable failing property", () => withNonEnum({ a: okVal }, "b", badVal)],
    ["a Date", () => new Date(0)],
    ["a class instance", () => new Box()],
    ["an array", () => [okVal]],
    ["a Map", () => new Map([["a", okVal]])],
    ["null", () => null],
    ["an enumerable symbol key, values valid", () => ({ a: okVal, [SYM]: okVal })],
    ["a symbol key only", () => ({ [SYM]: okVal })],
    ["integer-like keys, failing value at '1'", () => ({ b: okVal, "1": badVal, "0": okVal })],
    ["integer-like keys, all valid", () => ({ "2": okVal, "10": okVal })],
    ["the empty-string key holding a failing value", () => ({ a: okVal, "": badVal })],
    ["__-prefixed keys holding a failing value", () => ({ __a: okVal, __b: badVal })],
    ["a null-prototype object, failing value last", () => Object.assign(Object.create(null) as object, { a: okVal, b: badVal })],
    ["a null-prototype object, all valid", () => Object.assign(Object.create(null) as object, { a: okVal })],
  ];
  const schemas: [string, z.ZodType, (v: unknown) => unknown, unknown, unknown][] = [
    ["AgMeta", AgMeta as unknown as z.ZodType, (v) => v, Infinity, 1],
    ["AgUsage.byModel", AgUsage as unknown as z.ZodType, (v) => ({ byModel: v }), { inputTokens: "x" }, { inputTokens: 1 }],
  ];
  for (const [name, schema, wrap, badVal, okVal] of schemas) {
    for (const [cname, make] of cases(badVal, okVal)) {
      it(`${name}: ${cname}`, () => {
        const oracle = schema.safeParse(wrap(make()));
        expect(validate(schema, wrap(make()))).toBe(oracle.success);
        // the guard's own output path (abortEarly) builds what zod's parse builds
        const early = (schema as unknown as { safeParse: (v: unknown, o: unknown) => { success: boolean; data?: unknown } }).safeParse(wrap(make()), { abortEarly: true });
        expect(early.success).toBe(oracle.success);
        if (oracle.success) {
          expect(early.data).toStrictEqual(oracle.data);
          // zod's record builds a new object; the guard must not hand back the input
          const input = make();
          const out = (schema as unknown as { safeParse: (v: unknown, o: unknown) => { data?: unknown } }).safeParse(wrap(input), { abortEarly: true }).data;
          const rec = name === "AgMeta" ? out : (out as { byModel?: unknown } | undefined)?.byModel;
          if (input !== null && typeof input === "object") expect(rec).not.toBe(input);
        } else {
          // the guard's one issue is the first issue zod's own loop reports
          const e = early as unknown as { error: { issues: { path: PropertyKey[] }[] } };
          const o = oracle as unknown as { error: { issues: { path: PropertyKey[] }[] } };
          expect(e.error.issues[0]?.path).toEqual(o.error.issues[0]?.path);
        }
      });
    }
  }
});

describe("the record guard through each entry point: a failing value anywhere rejects", () => {
  const bad = { inputTokens: "x" };
  const ok = { inputTokens: 1 };
  const shapes: [string, () => Record<string, unknown>, boolean][] = [
    ["failing first", () => ({ a: bad, b: ok }), false],
    ["failing middle", () => ({ a: ok, b: bad, c: ok }), false],
    ["failing last", () => ({ a: ok, b: bad }), false],
    ["failing after 3000 valid", () => Object.fromEntries(Array.from({ length: 3001 }, (_, i) => [`m${i}`, i === 3000 ? bad : ok])), false],
    ["3001 valid", () => Object.fromEntries(Array.from({ length: 3001 }, (_, i) => [`m${i}`, ok])), true],
    [
      "an own __proto__ key holding a failing value (zod skips it)",
      () => {
        const o: Record<string, unknown> = { a: ok };
        Object.defineProperty(o, "__proto__", { value: bad, enumerable: true, configurable: true, writable: true });
        return o;
      },
      true,
    ],
  ];
  const TDONE = { type: "turn.done", seq: 3, turnId: "t1", outcome: { type: "success" }, finishReason: "stop" };
  const msg = { id: "m", threadId: "th", turnId: "t1", role: "assistant", content: [] };
  for (const [name, make, accepted] of shapes) {
    it(`${name}: ingestAgEvent, readStoredAgMessage and checkAgInput agree with the schema`, () => {
      expect(AgUsage.safeParse({ byModel: make() }).success).toBe(accepted);
      const ev = ingestAgEvent({ ...TDONE, usage: { byModel: make() } } as unknown as Parameters<typeof ingestAgEvent>[0]) as { type: string };
      expect(ev.type === "turn.done").toBe(accepted);
      expect(readStoredAgMessage({ ...msg, usage: { byModel: make() } }).value !== undefined).toBe(accepted);
      expect(checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [], usage: { byModel: make() } }] }).ok).toBe(accepted);
    });
  }
});

describe("the record guard's cost: one pass", () => {
  it("a record of N valid values visits each value once under validate", () => {
    const zz = (JsonValue as unknown as { _zod: { run: Run } })._zod;
    const run = zz.run;
    let n = 0;
    zz.run = (p, c) => {
      n++;
      return run(p, c);
    };
    try {
      expect(validate(AgMeta, Object.fromEntries(Array.from({ length: N }, (_, i) => [`k${i}`, i])))).toBe(true);
    } finally {
      zz.run = run;
    }
    expect(n).toBe(N);
  });

  it("validate on 30,000 valid values costs a small multiple of zod's own safeParse, not a quadratic scan", () => {
    const v = Object.fromEntries(Array.from({ length: 30000 }, (_, i) => [`k${i}`, i]));
    const time = (f: () => unknown): number => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        f();
        best = Math.min(best, performance.now() - t);
      }
      return best;
    };
    const parse = time(() => AgMeta.safeParse(v));
    const guarded = time(() => validate(AgMeta, v));
    expect(guarded).toBeLessThan(20 * parse + 50);
  });
});

describe("checkAgInput: validate decides first, and the walk stops at the first malformed problem", () => {
  const counted = (o: Record<string, unknown>, key: string) => {
    const c = { n: 0 };
    return { c, p: new Proxy(o, { get: (t, k, r) => (k === key && c.n++, Reflect.get(t, k, r)) }) };
  };
  it("a valid input is read by the JSON check, validate and the accepted copy only: the walk never runs", () => {
    const a = counted({ type: "text", text: "x" }, "text");
    expect(checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [a.p] }] }).ok).toBe(true);
    expect(a.c.n).toBe(3);
  });
  it("after a malformed block, a later block is read by the JSON check only", () => {
    const b = counted({ type: "text", text: "y" }, "text");
    expect(checkAgInput({ ...ENV, kind: "start", messages: [{ id: "m", role: "user", content: [{ type: "text", text: 5 }, b.p] }] })).toEqual({ ok: false, code: "malformed", path: ["messages", 0, "content", 0, "text"] });
    expect(b.c.n).toBe(1);
  });
});

describe("boundRecord's limits", () => {
  const byModelRecord = (): unknown => {
    const lz = (AgUsage as unknown as { _zod: { innerType: { _zod: { def: { shape: { byModel: { _zod: { def: { innerType: unknown } } } } } } } } })._zod;
    return lz.innerType._zod.def.shape.byModel._zod.def.innerType;
  };

  it("core's own records are bound at the locked zod (a zod whose internals moved, or a new key schema, would unbind them here)", () => {
    expect(isBoundRecord(AgMeta)).toBe(true);
    expect(isBoundRecord(byModelRecord())).toBe(true);
    expect(boundRecordSkipReason(z.record(z.string(), z.number()))).toBeUndefined();
  });

  it("any key schema other than a bare z.string() is left to zod's own loop: not bound, no throw, acceptance unchanged", () => {
    const keys: [string, z.ZodType, string][] = [
      ["regex", z.string().regex(/^a/), "key checks"],
      ["min", z.string().min(1), "key checks"],
      ["email", z.email(), "key format email"],
      ["uuid", z.uuid(), "key format uuid"],
      ["coerce", z.coerce.string(), "key coerce"],
      ["template literal", z.templateLiteral(["a", z.string()]), "key type template_literal"],
      ["enum", z.enum(["a", "b"]), "key type enum"],
    ];
    for (const [, key, reason] of keys) {
      const rec = z.record(key as z.ZodString, z.number());
      const before = (rec as unknown as { _zod: { run: unknown } })._zod.run;
      expect(boundRecordSkipReason(rec)).toBe(reason);
      expect(() => boundRecord(rec)).not.toThrow();
      expect(isBoundRecord(rec)).toBe(false);
      expect((rec as unknown as { _zod: { run: unknown } })._zod.run).toBe(before);
      for (const v of [{ bad: 1 }, { a: 1 }, { "a@b.co": 1 }, { "00000000-0000-4000-8000-000000000000": 1 }]) expect(validate(rec, v)).toBe(rec.safeParse(v).success);
    }
  });

  it("each internals mismatch leaves the record to zod's own loop, with no throw", () => {
    const plant = (f: (r: { _zod: Record<string, unknown> & { def: Record<string, unknown> } }) => void): unknown => {
      const r = z.record(z.string(), z.number());
      f(r as unknown as { _zod: Record<string, unknown> & { def: Record<string, unknown> } });
      return r;
    };
    const cases: [string, unknown][] = [
      ["no _zod.run", plant((r) => { r._zod["run"] = undefined; })],
      ["no _zod.def", plant((r) => { (r._zod as Record<string, unknown>)["def"] = undefined; })],
      ["record def keys keyType,mode,type,valueType", plant((r) => { r._zod.def["mode"] = "loose"; })],
      ["def.type map", plant((r) => { r._zod.def["type"] = "map"; })],
      ["no key def", plant((r) => { r._zod.def["keyType"] = {}; })],
      ["no value run", plant((r) => { r._zod.def["valueType"] = { _zod: {} }; })],
    ];
    for (const [reason, rec] of cases) {
      expect(boundRecordSkipReason(rec)).toBe(reason);
      expect(() => boundRecord(rec as z.ZodRecord<z.ZodString, z.ZodType>)).not.toThrow();
      expect(isBoundRecord(rec)).toBe(false);
    }
  });

  it("a run slot that cannot be written, or that ignores the write, leaves the record unbound, with no throw", () => {
    for (const slot of ["getter only", "ignored setter"]) {
      const rec = z.record(z.string(), z.number());
      const zz = (rec as unknown as { _zod: Record<string, unknown> })._zod;
      const orig = zz["run"];
      Object.defineProperty(zz, "run", slot === "getter only" ? { get: () => orig, configurable: true } : { get: () => orig, set: () => undefined, configurable: true });
      expect(boundRecordSkipReason(rec)).toBeUndefined();
      expect(() => boundRecord(rec)).not.toThrow();
      expect(isBoundRecord(rec)).toBe(false);
      expect(zz["run"]).toBe(orig);
    }
  });

  it("a value with only non-aborting issues hands the record to zod's own loop, which keeps every such issue", () => {
    const rec = boundRecord(z.record(z.string(), z.string().min(3)));
    expect(isBoundRecord(rec)).toBe(true);
    const v = { a: "x", b: "y", c: "long enough" };
    const early = (rec as unknown as { safeParse: (v: unknown, o: unknown) => { success: boolean; error?: { issues: { path: PropertyKey[] }[] } } }).safeParse(v, { abortEarly: true });
    expect(early.error?.issues.map((i) => i.path)).toEqual([["a"], ["b"]]);
    expect(validate(rec, v)).toBe(false);
    expect(validate(rec, { c: "long enough" })).toBe(true);
  });
});
