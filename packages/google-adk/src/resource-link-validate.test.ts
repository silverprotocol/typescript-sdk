import { afterEach, describe, expect, it, vi } from "vitest";
import { AgEvent, AgResourceLinkBlock, JsonValue } from "@silverprotocol/core";
import { createAdkNormalizer } from "./index.js";

// A resource_link member is decided by its schema's `validate` before any
// parse. `validate` stops at the first failing element, while a parse records
// one issue per failing element, so a parse alone costs memory in
// proportion to them.

const S = AgResourceLinkBlock.shape;
const MEMBERS = ["name", "title", "description", "mimeType", "size", "annotations", "_meta"] as const;

const toolDoneContent = (content: JsonValue[]): unknown[] => {
  const n = createAdkNormalizer();
  const out = [
    ...n.push({ invocationId: "inv_rlv", author: "user", content: { role: "user", parts: [{ functionResponse: { name: "find_doc", id: "c1", response: { content } } }] } }),
    ...n.flush(),
  ];
  for (const e of out) expect(() => AgEvent.parse(e)).not.toThrow();
  for (const e of out) if (e.type === "tool.done" && Array.isArray(e.content)) return e.content;
  return [];
};

/** Runs `fn` with every member schema's `validate` removed (a zod before 4.6.0). */
const withoutValidate = <T>(fn: () => T): T => {
  const saved = MEMBERS.map((m) => [m, Object.getOwnPropertyDescriptor(S[m], "validate")] as const);
  for (const m of MEMBERS) Object.defineProperty(S[m], "validate", { value: undefined, configurable: true, writable: true });
  try {
    return fn();
  } finally {
    for (const [m, d] of saved) {
      if (d !== undefined) Object.defineProperty(S[m], "validate", d);
      else Reflect.deleteProperty(S[m], "validate");
    }
  }
};

const many = (n: number, v: JsonValue): JsonValue[] => Array.from({ length: n }, () => v);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createAdkNormalizer — a resource_link member is validated before it is parsed", () => {
  it("a member with many failing elements is never parsed; it rides the residual provider-raw verbatim", () => {
    const parse = vi.spyOn(S.annotations, "safeParse");
    const check = vi.spyOn(S.annotations, "validate");
    const annotations = { audience: many(50_000, "x") };
    const content = toolDoneContent([{ type: "resource_link", uri: "file:///a", annotations }]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(parse).not.toHaveBeenCalled();
    expect(content).toEqual([
      { type: "resource-link", uri: "file:///a" },
      { type: "provider-raw", vendor: "google", raw: { annotations } },
    ]);
  });

  it("a member that passes validate is parsed once and rides the block verbatim", () => {
    const parse = vi.spyOn(S.annotations, "safeParse");
    const annotations = { audience: ["user", "assistant"], priority: 0.5 };
    const content = toolDoneContent([{ type: "resource_link", uri: "file:///a", annotations }]);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(content).toEqual([{ type: "resource-link", uri: "file:///a", annotations }]);
  });

  it("without validate the member is parsed, as before", () => {
    const parse = vi.spyOn(S.annotations, "safeParse");
    const annotations = { audience: many(3, "x") };
    const content = withoutValidate(() => toolDoneContent([{ type: "resource_link", uri: "file:///a", annotations }]));
    expect(parse).toHaveBeenCalledTimes(1);
    expect(content).toEqual([
      { type: "resource-link", uri: "file:///a" },
      { type: "provider-raw", vendor: "google", raw: { annotations } },
    ]);
  });

  it("every member gives the same blocks with and without validate", () => {
    const values: { readonly [m: string]: readonly JsonValue[] } = {
      name: ["a.md", "", 1, null, ["a"], { a: 1 }],
      title: ["A", 2, false],
      description: ["The doc.", { d: 1 }],
      mimeType: ["text/markdown", 3],
      size: [2048, 0, -1, 1.5, "2048", null],
      annotations: [
        { audience: ["user"] },
        { audience: ["user", "x"] },
        { audience: "user" },
        { priority: 0.7, lastModified: "2026-01-01" },
        { priority: "high" },
        { extra: 1 },
        [],
        "a",
      ],
      _meta: [{ "x/y": 1 }, { a: { b: [1, "c"] } }, [], "m", 1],
    };
    const parts: JsonValue[] = MEMBERS.flatMap((m) => (values[m] ?? []).map((v, i) => ({ type: "resource_link", uri: `file:///${m}/${i}`, [m]: v })));
    expect(parts.length).toBeGreaterThan(30);
    const withIt = toolDoneContent(parts);
    const without = withoutValidate(() => toolDoneContent(parts));
    expect(JSON.stringify(withIt)).toBe(JSON.stringify(without));
    // Both arms occur: some members fit the block and some ride the residual.
    expect(withIt.some((b) => JSON.stringify(b).includes('"type":"provider-raw"'))).toBe(true);
    expect(withIt.filter((b) => JSON.stringify(b).includes('"type":"resource-link"')).length).toBe(parts.length);
  });
});
