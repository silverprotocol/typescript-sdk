/**
 * groundingMetadata.groundingChunks → `source` events and the ids citations
 * name. The natives are the shapes @google/adk 2.7.0 yields over a scripted
 * model: a call's metadata on its one event (no streaming), or on a chunk and
 * again on the event that closes the call (SSE).
 */
import { describe, expect, it } from "vitest";
import { AgEvent, JsonValue, Reducer, toJsonValue, UnsupportedOptionError } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

type Obj = { [k: string]: JsonValue };
type SourceRow = { sourceId: unknown; source: unknown; providerMetadata: unknown; chunkIndex: unknown };
const web = (n: number): Obj => ({ web: { uri: `https://web.test/${n}`, title: `Page ${n}` } });
const cite = (text: string, ...indices: number[]): Obj => ({ segment: { startIndex: 0, endIndex: text.length, text }, groundingChunkIndices: indices });
const call = (author: string, text: string, chunks: JsonValue[] | undefined, supports: Obj[], extra: Obj = {}): Obj => ({
  invocationId: "inv-1",
  author,
  content: { role: "model", parts: [{ text }] },
  groundingMetadata: { ...(chunks !== undefined ? { groundingChunks: chunks } : {}), groundingSupports: supports },
  ...extra,
});
function drive(natives: Obj[], options: { carryDocumentAddress?: boolean } = {}): { events: AgEvent[]; sources: SourceRow[]; resolved: Array<[string, unknown[]]> } {
  const n = createAdkNormalizer({ invokeId: "adk", hostCompletion: true, ...options });
  const events = [...natives.flatMap((e) => n.push(toJsonValue(e))), ...n.push({ type: "__host_complete__" }), ...n.flush()];
  const r = new Reducer();
  for (const e of events) {
    expect(() => AgEvent.parse(e), JSON.stringify(e)).not.toThrow();
    r.push(e);
  }
  expect(r.needsResync).toBe(false);
  const result = r.result();
  const records = result.turns.flatMap((t) => t.sources ?? []);
  expect(new Set(records.map((s) => s.sourceId)).size, "one record per id").toBe(records.length);
  const resolved = result.messages.flatMap((m) =>
    m.content.flatMap((b) =>
      b.type === "text"
        ? (b.citations ?? []).map((c): [string, unknown[]] => [String(c.citedText), (c.kind === "offset" ? c.sourceIds : []).map((id) => records.find((s) => s.sourceId === id)?.source)])
        : [],
    ),
  );
  return { events, sources: events.flatMap((e) => (e.type === "source" ? [{ sourceId: Reflect.get(e, "sourceId"), source: Reflect.get(e, "source"), providerMetadata: Reflect.get(e, "providerMetadata"), chunkIndex: Reflect.get(e, "chunkIndex") }] : [])), resolved };
}

describe("createAdkNormalizer — each kind of grounding chunk yields a source", () => {
  const PRIVATE = "a private passage";
  const chunks: JsonValue[] = [
    web(0),
    { retrievedContext: { uri: "gs://bucket/plan.pdf", title: "plan.pdf", text: PRIVATE, pageNumber: 4, ragChunk: { text: PRIVATE }, customMetadata: [{ key: "k", stringValue: PRIVATE }] } },
    { retrievedContext: { uri: "https://docs.test/plan", title: "Plan" } },
    { maps: { uri: "https://maps.test/1", title: "Cafe", placeId: "places/1", text: PRIVATE, placeAnswerSources: { reviewSnippets: [{ review: PRIVATE }] } } },
    { image: { imageUri: "https://img.test/a.png", sourceUri: "https://img.test/page", title: "Photo" } },
    { image: { imageUri: "https://img.test/b.png" } },
    { retrievedContext: { title: "notes.txt" } },
    { web: { title: "No address" } },
    { somethingNew: { title: "New kind" } },
    {},
    null,
  ];
  const { events, sources, resolved } = drive([call("a", "Fact.", chunks, chunks.map((_, i) => cite(`Fact ${i}.`, i)))]);

  it("with a link where a web page, a place or an image has a web address, else a document with its title, in chunk order", () => {
    expect(sources.map((s) => [s.sourceId, s.source, s.providerMetadata])).toEqual([
      ["grounding_0", { url: "https://web.test/0", title: "Page 0" }, undefined],
      ["grounding_1", { type: "document", title: "plan.pdf" }, { google: { groundingChunk: "retrievedContext", pageNumber: 4 } }],
      ["grounding_2", { type: "document", title: "Plan" }, { google: { groundingChunk: "retrievedContext" } }],
      ["grounding_3", { url: "https://maps.test/1", title: "Cafe" }, { google: { groundingChunk: "maps", placeId: "places/1" } }],
      ["grounding_4", { url: "https://img.test/page", title: "Photo" }, { google: { groundingChunk: "image", imageUri: "https://img.test/a.png" } }],
      ["grounding_5", { url: "https://img.test/b.png" }, { google: { groundingChunk: "image", imageUri: "https://img.test/b.png" } }],
      ["grounding_6", { type: "document", title: "notes.txt" }, { google: { groundingChunk: "retrievedContext" } }],
      ["grounding_7", { type: "document", title: "No address" }, undefined],
      ["grounding_8", { type: "document" }, { google: { groundingChunk: "somethingNew" } }],
      ["grounding_9", { type: "document" }, undefined],
      ["grounding_10", { type: "document" }, undefined],
    ]);
    expect(sources.every((s) => s.chunkIndex === undefined)).toBe(true);
  });

  it("so every citation resolves", () => {
    expect(resolved).toHaveLength(chunks.length);
    for (const [text, found] of resolved) expect(found, text).toEqual([expect.anything()]);
  });

  it("and the retrieved passage, its metadata and review text are not emitted", () => {
    expect(JSON.stringify(events)).not.toContain(PRIVATE);
  });

  describe("the address of a retrieved document", () => {
    /** Every other member that Google declares, each with a value of its own. */
    const document = (seed: string, uri: string | undefined, title = "Plan"): JsonValue => ({
      retrievedContext: {
        ...(uri !== undefined ? { uri } : {}),
        title,
        pageNumber: 4,
        documentName: `${seed}-name`,
        fileSearchStore: `${seed}-store`,
        mediaId: `${seed}-media`,
        customMetadata: [{ key: `${seed}-key`, stringValue: `${seed}-value` }],
        text: `${seed}-text`,
        ragChunk: { text: `${seed}-rag` },
        placeId: `${seed}-place`,
        imageUri: `${seed}-image`,
        [`${seed}-new`]: `${seed}-unknown`,
      },
    });
    const of = (chunk: JsonValue, options?: { carryDocumentAddress?: boolean }) => drive([call("a", "Fact.", [chunk], [cite("Fact.", 0)])], options);
    const plain = { sourceId: "grounding_0", source: { type: "document", title: "Plan" }, providerMetadata: { google: { groundingChunk: "retrievedContext", pageNumber: 4 } } };

    it("stays out by default, whatever its form, and so does everything but the title and the page number", () => {
      const runs = [of(document("one", "https://docs.test/one")), of(document("another", "https://docs.test/a/longer/one")), of(document("third", "gs://bucket/one.pdf")), of(document("fourth", undefined)), of(document("one", "https://docs.test/one"), { carryDocumentAddress: false })];
      for (const { events, sources } of runs) {
        expect(sources).toEqual([{ ...plain, chunkIndex: undefined }]);
        expect(JSON.stringify(events)).not.toMatch(/docs\.test|bucket|(one|another|third|fourth)-/);
      }
    });

    it("with carryDocumentAddress it goes out: a link, or beside the document; nothing else does", () => {
      const link = of(document("one", "https://docs.test/one"), { carryDocumentAddress: true });
      expect(link.sources).toMatchObject([{ ...plain, source: { url: "https://docs.test/one", title: "Plan" } }]);
      const stored = of(document("one", "gs://bucket/one.pdf"), { carryDocumentAddress: true });
      expect(stored.sources).toMatchObject([{ ...plain, providerMetadata: { google: { groundingChunk: "retrievedContext", uri: "gs://bucket/one.pdf", pageNumber: 4 } } }]);
      for (const { events } of [link, stored]) expect(JSON.stringify(events)).not.toContain("one-");
    });

    it("a title stays as it is given, also where it equals the address", () => {
      const path = "gs://bucket/one.pdf";
      const { sources, events } = of(document("one", path, path));
      expect(sources).toEqual([{ ...plain, source: { type: "document", title: path }, chunkIndex: undefined }]);
      expect(JSON.stringify(events.filter((e) => e.type === "source")).split(path)).toHaveLength(2);
    });

    it("a chunk with a web page beside the document is the page; one whose member is no object is an empty document", () => {
      const both = { web: { uri: "https://web.test/1", title: "Page" }, retrievedContext: { uri: "gs://bucket/one.pdf", title: "Plan" } };
      expect(of(both).sources.map((s) => [s.source, s.providerMetadata])).toEqual([[{ url: "https://web.test/1", title: "Page" }, undefined]]);
      for (const member of ["gs://bucket/one.pdf", null]) expect(of({ retrievedContext: member }).sources.map((s) => [s.source, s.providerMetadata])).toEqual([[{ type: "document" }, undefined]]);
    });

    it("the option moves nothing else: the same events, ids and citations, and a tool's result as it came", () => {
      const list = [...chunks, document("one", "https://docs.test/one"), document("two", "gs://bucket/two.pdf")];
      const result: Obj = { invocationId: "inv-a", author: "agent", content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "look", response: { url: "gs://bucket/one.pdf" } } }] } };
      const natives = [result, call("a", "Fact.", list, list.map((_, i) => cite(`Fact ${i}.`, i)))];
      const [off, on] = [drive(natives), drive(natives, { carryDocumentAddress: true })];
      expect(on.events.map((e) => e.type)).toEqual(off.events.map((e) => e.type));
      expect(on.sources.map((s) => [s.sourceId, s.chunkIndex])).toEqual(off.sources.map((s) => [s.sourceId, s.chunkIndex]));
      expect(on.events.filter((e) => e.type !== "source")).toEqual(off.events.filter((e) => e.type !== "source"));
      expect(JSON.stringify(off.events.filter((e) => e.type === "tool.done"))).toContain("gs://bucket/one.pdf");
      const others = (rows: SourceRow[]) => rows.filter((s) => !JSON.stringify(s.providerMetadata ?? null).includes("retrievedContext"));
      expect(others(on.sources)).toEqual(others(off.sources));
    });

    it("a value that every object inherits does not turn it on", () => {
      const uri = "gs://bucket/one.pdf";
      Object.defineProperty(Object.prototype, "carryDocumentAddress", { value: true, configurable: true, enumerable: false, writable: true });
      try {
        for (const options of [undefined, {}]) expect(JSON.stringify(of(document("one", uri), options).events)).not.toContain(uri);
      } finally {
        Reflect.deleteProperty(Object.prototype, "carryDocumentAddress");
      }
      expect(JSON.stringify(of(document("one", uri), { carryDocumentAddress: true }).events)).toContain(uri);
    });

    it("anything but true or false is refused", () => {
      for (const value of ["true", 1, null]) expect(() => createAdkNormalizer({ carryDocumentAddress: value as unknown as boolean })).toThrow(UnsupportedOptionError);
    });
  });

  it("an address or a title that is not a string is left out", () => {
    const odd = drive([call("a", "Fact.", [{ web: { uri: 5, title: { t: 1 } } }, { maps: { uri: null, title: 7 } }], [])]);
    expect(odd.sources.map((s) => s.source)).toEqual([{ type: "document" }, { type: "document" }]);
  });
});

describe("createAdkNormalizer — a source id names one source in its turn", () => {
  it("two grounded calls in one turn: each citation resolves to its own page", () => {
    for (const authors of [["first", "second"], ["one", "one"]] as const) {
      const { sources, resolved } = drive([call(authors[0], "Fact 1.", [web(1)], [cite("Fact 1.", 0)]), call(authors[1], "Fact 2.", [web(2)], [cite("Fact 2.", 0)])]);
      expect(sources.map((s) => [s.sourceId, s.chunkIndex])).toEqual([["grounding_0", undefined], ["grounding_1", 0]]);
      expect(resolved).toEqual([["Fact 1.", [{ url: "https://web.test/1", title: "Page 1" }]], ["Fact 2.", [{ url: "https://web.test/2", title: "Page 2" }]]]);
    }
  });

  it("metadata ADK repeats on the closing event yields no second source", () => {
    const chunk = call("a", "Fact.", [web(1), web(2)], [], { partial: true });
    const { sources } = drive([chunk, { ...chunk, partial: false, finishReason: "STOP" }]);
    expect(sources.map((s) => s.sourceId)).toEqual(["grounding_0", "grounding_1"]);
  });

  it("a citation before its call's chunk list names the source that list brings", () => {
    const early = call("a", "Fact.", undefined, [cite("Fact.", 1)], { partial: true });
    const list = call("a", " More.", [web(1), web(2)], [], { partial: true });
    expect(drive([early, list]).resolved).toEqual([["Fact.", [{ url: "https://web.test/2", title: "Page 2" }]]]);
    // A call that ends with no list keeps its citation to itself.
    expect(drive([{ ...early, finishReason: "STOP" }, list]).resolved).toEqual([["Fact.", [undefined]]]);
  });

  it("a citation past its call's list never names a later call's page", () => {
    const { resolved } = drive([call("a", "One.", [web(1)], [cite("One.", 1)], { partial: true, finishReason: "STOP" }), call("a", "Two.", [web(2), web(3)], [cite("Two.", 1)], { partial: true })]);
    expect(resolved).toEqual([["One.", [undefined]], ["Two.", [{ url: "https://web.test/3", title: "Page 3" }]]]);
  });

  it("in a later call too: a citation before the list never names the call before", () => {
    const first = call("a", "One.", [web(1), web(2)], [cite("One.", 0, 1)], { finishReason: "STOP" });
    const early = call("a", "Two.", undefined, [cite("Two.", 0, 1)], { partial: true });
    const page = (n: number): Obj => ({ url: `https://web.test/${n}`, title: `Page ${n}` });
    expect(drive([first, early, call("a", " More.", [web(3), web(4)], [], { partial: true })]).resolved).toEqual([["One.", [page(1), page(2)]], ["Two.", [page(3), page(4)]]]);
    // Also when the turn knows the page, and when the first call streamed or used a tool.
    expect(drive([first, early, call("a", " More.", [web(2), web(1)], [], { partial: true })]).resolved[1]).toEqual(["Two.", [page(2), page(1)]]);
    expect(drive([{ ...first, partial: true }, early, call("a", " More.", [web(3), web(4)], [], { partial: true })]).resolved[1]).toEqual(["Two.", [page(3), page(4)]]);
    const { finishReason: _finish, ...unfinished } = first;
    const answered: Obj = { invocationId: "inv-1", author: "a", content: { role: "user", parts: [{ functionResponse: { id: "c1", name: "t", response: {} } }] } };
    expect(drive([unfinished, answered, early, call("a", " More.", [web(3), web(4)], [], { partial: true })]).resolved[1]).toEqual(["Two.", [page(3), page(4)]]);
  });

  it("a list that grows within its call brings the page a citation already named", () => {
    const { sources, resolved } = drive([call("a", "One.", [web(1)], [cite("One.", 0, 1)], { partial: true }), call("a", " Two.", [web(1), web(2)], [], { partial: true })]);
    expect(resolved).toEqual([["One.", [{ url: "https://web.test/1", title: "Page 1" }, { url: "https://web.test/2", title: "Page 2" }]]]);
    expect(sources.map((s) => s.sourceId)).toEqual(["grounding_0", "grounding_1"]);
  });

  it("an index that is no list position cites nothing, and a huge one leaves the later ids distinct", () => {
    for (const bad of [["constructor"], ["x"], [-1], [0.5], [2 ** 53], [null], "0"] as JsonValue[]) {
      const { events, resolved, sources } = drive([call("a", "One.", [web(1)], [{ segment: { text: "One." }, groundingChunkIndices: bad }], { finishReason: "STOP" }), call("a", "Two.", [web(2)], [cite("Two.", 0)])]);
      expect(resolved, JSON.stringify(bad)).toEqual([["One.", []], ["Two.", [{ url: "https://web.test/2", title: "Page 2" }]]]);
      expect(sources.map((s) => s.sourceId)).toEqual(["grounding_0", "grounding_1"]);
      expect(JSON.stringify(events)).not.toContain("NaN");
    }
    const rounds = [1, 2, 3].map((n) => call("a", `P${n}.`, [web(n)], [cite(`P${n}.`, 0)], { finishReason: "STOP" }));
    const { sources, resolved } = drive([call("a", "Big.", [web(9)], [cite("Big.", Number.MAX_SAFE_INTEGER)], { finishReason: "STOP" }), ...rounds]);
    expect(new Set(sources.map((s) => s.sourceId)).size).toBe(4);
    expect(resolved[0]).toEqual(["Big.", [undefined]]);
  });

  it("a long list and many citations past its end are no more work for each entry than a short one", () => {
    // The entries that go through an array's own methods, or are spread or looped over: a count, so that a slow machine
    // changes nothing. Eight times the entries are about eight times the work, not sixty-four.
    const NAMES = ["concat", "every", "filter", "find", "findIndex", "findLast", "flatMap", "forEach", "includes", "indexOf", "join", "map", "reduce", "slice", "some", "sort", "values", Symbol.iterator] as const;
    const workOf = (run: () => void): number => {
      const own = NAMES.map((name) => [name, Object.getOwnPropertyDescriptor(Array.prototype, name)!] as const);
      let work = 0;
      for (const [name, descriptor] of own) {
        const method = descriptor.value as (...given: unknown[]) => unknown;
        const value = function (this: unknown[], ...given: unknown[]): unknown {
          work += this.length;
          return Reflect.apply(method, this, given);
        };
        Object.defineProperty(Array.prototype, name, { ...descriptor, value });
      }
      try {
        run();
      } finally {
        for (const [name, descriptor] of own) Object.defineProperty(Array.prototype, name, descriptor);
      }
      return work;
    };
    const work = (count: number): number => {
      const list = (from: number) => Array.from({ length: count }, (_, i) => web(from + i));
      const natives = [
        call("a", "One.", list(0), []),
        call("a", "Two.", undefined, [cite("Two.", ...Array.from({ length: count }, (_, i) => count + i))]),
        call("a", "Three.", list(count), [], { finishReason: "STOP" }),
        call("a", "Four.", list(3 * count), []),
      ].map((native) => toJsonValue(native));
      const n = createAdkNormalizer({ invokeId: "adk" });
      return workOf(() => natives.forEach((native) => n.push(native)));
    };
    const short = work(200);
    expect(short).toBeGreaterThan(200);
    expect(work(1_600) / short).toBeLessThan(12);
  });

  it("a page seen before keeps its id at another index, and a list that grows adds only what is new", () => {
    const { sources, resolved } = drive([call("a", "One.", [web(1)], [cite("One.", 0)]), call("a", "Two.", [web(2), web(1)], [cite("Two.", 0, 1)])]);
    expect(sources.map((s) => [s.sourceId, s.source])).toEqual([["grounding_0", { url: "https://web.test/1", title: "Page 1" }], ["grounding_1", { url: "https://web.test/2", title: "Page 2" }]]);
    expect(resolved[1]).toEqual(["Two.", [{ url: "https://web.test/2", title: "Page 2" }, { url: "https://web.test/1", title: "Page 1" }]]);
  });

  it("equal chunks of one list keep an id each", () => {
    expect(drive([call("a", "Fact.", [web(1), web(1)], [])]).sources.map((s) => s.sourceId)).toEqual(["grounding_0", "grounding_1"]);
  });

  it("supports without a chunk list name the turn's last one", () => {
    const { resolved } = drive([call("a", "One.", [web(1)], []), call("a", "Two.", [web(2)], []), call("a", "Three.", undefined, [cite("Three.", 0)])]);
    expect(resolved).toEqual([["Three.", [{ url: "https://web.test/2", title: "Page 2" }]]]);
  });

  it("an index with no chunk never resolves, neither to an earlier page nor to a later one", () => {
    const before = drive([call("a", "One.", [web(1), web(2)], []), call("a", "Two.", [web(3)], [cite("Two.", 1)])]);
    expect(before.resolved).toEqual([["Two.", [undefined]]]);
    const after = drive([call("a", "One.", [web(1)], [cite("One.", 1)]), call("a", "Two.", [web(2)], [cite("Two.", 0)])]);
    expect(after.resolved).toEqual([["One.", [undefined]], ["Two.", [{ url: "https://web.test/2", title: "Page 2" }]]]);
  });
});
