/**
 * The values Anthropic and Gemini sign, and expect back on the next turn, over streams recorded live through the AI SDK
 * (fixtures/vercel-signed, FIXTURES.md): each one the SDK keeps in its own history is in the events and in the fold.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent, Reducer, toWire, type AgBlock, type JsonValue } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

type Part = { [k: string]: JsonValue };
const STREAMS = JSON.parse(readFileSync(new URL("../fixtures/vercel-signed/streams.json", import.meta.url), "utf8")) as { [name: string]: Part[] };
const run = (parts: readonly unknown[]): AgEvent[] => {
  const n = createVercelNormalizer({ invokeId: "a", threadId: "t" });
  return [...parts.flatMap((p) => n.push(p)), ...n.flush()];
};
const blocks = (evs: AgEvent[]): AgBlock[] => {
  const r = new Reducer();
  for (const e of evs) r.push(e);
  expect(r.needsResync).toBe(false);
  return r.result().messages.flatMap((m) => m.content);
};
const signedIn = (v: unknown): string[] => [...new Set(JSON.stringify(v).match(/SIGNED-\w+-\d+/g) ?? [])].sort();

describe("live streams", () => {
  it.each(Object.keys(STREAMS))("%s: every signed value reaches the events and the fold", (name) => {
    const parts = STREAMS[name]!;
    const evs = run(parts);
    for (const e of evs) expect(AgEvent.safeParse(toWire(e)).success, e.type).toBe(true);
    const native = signedIn(parts);
    expect(native.length).toBeGreaterThan(0);
    expect(signedIn(evs)).toEqual(native);
    expect(signedIn(blocks(evs))).toEqual(native);
  });

  it("each sits where its provider wants it back", () => {
    for (const v of ["6.0.353", "7.1.7"]) {
      const anthropic = blocks(run(STREAMS[`anthropic (ai ${v})`]!));
      expect(anthropic.find((b) => b.type === "reasoning")).toMatchObject({ opaque: { kind: "signature", provider: "anthropic", value: expect.stringMatching(/^SIGNED-anthropic/) } });
      const google = blocks(run(STREAMS[`google (ai ${v})`]!));
      const call = google.find((b) => b.type === "tool-call");
      const signature = call?.type === "tool-call" ? call.signature : undefined;
      expect(signature).toMatch(/^SIGNED-google/);
      expect(google.find((b) => b.type === "tool-result")).toMatchObject({ providerMetadata: { google: { thoughtSignature: signature } } });
      expect(google.filter((b) => b.type === "text").at(-1)).toMatchObject({ providerMetadata: { google: { thoughtSignature: expect.stringMatching(/^SIGNED-google/) } } });
    }
  });
});

describe("shapes the live streams don't hold", () => {
  const OPEN = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
  const CLOSE = [{ type: "finish-step", finishReason: "stop", usage: {}, response: { id: "r", modelId: "m" } }, { type: "finish", finishReason: "stop", totalUsage: {} }];
  const fold = (...parts: unknown[]) => blocks(run([...OPEN, ...parts, ...CLOSE]));
  const opaque = (...parts: unknown[]) => fold(...parts).flatMap((b) => (b.type === "reasoning" ? [b.opaque] : []));
  const start = (m?: object) => ({ type: "reasoning-start", id: "0", ...(m ? { providerMetadata: m } : {}) });
  const delta = (text: string, m?: object) => ({ type: "reasoning-delta", id: "0", text, ...(m ? { providerMetadata: m } : {}) });
  const end = (m?: object) => ({ type: "reasoning-end", id: "0", ...(m ? { providerMetadata: m } : {}) });

  it("Anthropic's redacted reasoning, on the start", () => {
    expect(opaque(start({ anthropic: { redactedData: "R" } }), end())).toEqual([{ kind: "redacted", value: "R", provider: "anthropic" }]);
  });

  it("Gemini's signature on a thought: the last one wins, as in the SDK's own history", () => {
    const g = (v: string) => ({ google: { thoughtSignature: v } });
    expect(opaque(start(g("A")), delta("x", g("A")), delta("y", g("B")), delta("z"), end())).toEqual([{ kind: "signature", value: "B", provider: "google" }]);
    expect(opaque(start(g("A")), end(g("C")))).toEqual([{ kind: "signature", value: "C", provider: "google" }]);
  });

  it("two blocks with the same id in two steps don't share a signature", () => {
    const step = { type: "start-step", request: {}, warnings: [] };
    const evs = run([...OPEN, start(), delta("x", { anthropic: { signature: "S" } }), end(), CLOSE[0], step, start(), delta("y"), end(), ...CLOSE]);
    expect(evs.filter((e) => e.type === "reasoning.opaque")).toHaveLength(1);
  });

  it("a block a part cuts off still gives its signature; at flush it is dropped", () => {
    const cut = [...OPEN, start(), delta("x", { anthropic: { signature: "S" } })];
    for (const closing of [CLOSE[0], { type: "abort" }, { type: "__host_error__", message: "m" }, { type: "start-step", request: {}, warnings: [] }]) {
      const evs = run([...cut, closing]);
      expect(evs.filter((e) => e.type === "reasoning.opaque")).toMatchObject([{ id: "0", kind: "signature", value: "S" }]);
      expect(blocks(evs).filter((b) => b.type === "reasoning")).toMatchObject([{ text: "x", opaque: { value: "S" } }]);
    }
    for (const parts of [cut, [...cut, { type: "error", error: new Error("e") }]]) {
      const n = createVercelNormalizer({ invokeId: "a", threadId: "t" });
      const evs = [...parts.flatMap((p) => n.push(p)), ...n.flush()];
      expect(evs.some((e) => e.type === "reasoning.opaque")).toBe(false);
      expect(evs.filter((e) => e.type === "reasoning.end")).toHaveLength(1);
    }
  });

  it("a failed tool call's result keeps the signature like a successful one", () => {
    const bag = { google: { thoughtSignature: "S", foreign: "FOREIGN" } };
    const evs = run([...OPEN, { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, providerMetadata: bag }, { type: "tool-error", toolCallId: "c", toolName: "t", input: {}, error: new Error("e"), providerMetadata: bag }, ...CLOSE]);
    expect(evs.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "error", providerMetadata: { google: { thoughtSignature: "S" } } });
    expect(JSON.stringify(evs)).not.toContain("FOREIGN");
  });

  it("an empty value is no signature and doesn't replace a real one; a `__proto__` provider is skipped", () => {
    const a = (signature: string) => ({ anthropic: { signature } });
    expect(opaque(start(), delta("x", a("S")), delta("", a("")), end())).toMatchObject([{ value: "S" }]);
    const odd = JSON.parse('{"__proto__":{"thoughtSignature":"S"}}') as object;
    for (const m of [odd, { google: { thoughtSignature: "" } }]) {
      const evs = run([...OPEN, start(m), delta("x", m), end(m), { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, providerMetadata: m }, { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, output: 1, providerMetadata: m }, ...CLOSE]);
      expect(evs.some((e) => e.type === "reasoning.opaque")).toBe(false);
      expect(evs.find((e) => e.type === "tool.args.assembled")).not.toHaveProperty("signature");
      expect(evs.find((e) => e.type === "tool.done")).not.toHaveProperty("providerMetadata");
    }
  });

  it("a signed delta before its block opens doesn't sign that block", () => {
    expect(run([...OPEN, delta("x", { anthropic: { signature: "S" } }), start(), delta("y"), end(), ...CLOSE]).some((e) => e.type === "reasoning.opaque")).toBe(false);
  });

  it("one value under two provider names is given once", () => {
    const evs = run([...OPEN, start(), delta("x", { googleVertex: { thoughtSignature: "S" }, vertex: { thoughtSignature: "S" } }), end(), ...CLOSE]);
    expect(evs.filter((e) => e.type === "reasoning.opaque")).toMatchObject([{ value: "S", provider: "googleVertex" }]);
  });

  it("OpenAI's encrypted reasoning still comes from the end part only", () => {
    const o = (v: string | null) => ({ openai: { itemId: "rs_1", reasoningEncryptedContent: v } });
    expect(opaque(start(o("EARLY")), end(o("FINAL")))).toEqual([{ kind: "encrypted", value: "FINAL", provider: "openai" }]);
    expect(opaque(start(o("EARLY")), end(o(null)))).toEqual([undefined]);
  });

  it("a signature on text that isn't empty is carried, and the text is whole", () => {
    const g = { google: { thoughtSignature: "S" } };
    const [block] = fold({ type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "ab", providerMetadata: g }, { type: "text-delta", id: "1", text: "cd" }, { type: "text-end", id: "1" });
    expect(block).toMatchObject({ type: "text", text: "abcd", providerMetadata: g });
    const [plain] = fold({ type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "ab", providerMetadata: { openai: { x: 1 } } }, { type: "text-end", id: "1" });
    expect(plain).not.toHaveProperty("providerMetadata");
  });

  it("a member the provider doesn't need back, beside the signature, is not passed on", () => {
    const bag = { google: { thoughtSignature: "S", serverToolCallId: "st", serverToolType: "GOOGLE_SEARCH", foreign: "FOREIGN" }, other: { foreign: "FOREIGN" } };
    const evs = run([...OPEN, start(), delta("x", bag), end(), { type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "ab", providerMetadata: bag }, { type: "text-end", id: "1" }, { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, providerMetadata: bag }, { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, output: 1, providerMetadata: bag }, ...CLOSE]);
    expect(JSON.stringify(evs)).not.toContain("FOREIGN");
    expect(evs.find((e) => e.type === "text.delta")).toMatchObject({ providerMetadata: { google: { thoughtSignature: "S" } } });
    expect(evs.find((e) => e.type === "text.delta")).not.toHaveProperty("providerMetadata.google.serverToolCallId");
    expect(evs.find((e) => e.type === "tool.args.assembled")).toMatchObject({ signature: "S" });
    expect(evs.find((e) => e.type === "tool.done")).toHaveProperty("providerMetadata", { google: { thoughtSignature: "S", serverToolCallId: "st", serverToolType: "GOOGLE_SEARCH" } });
  });

  it("a signed delta's text still counts for a citation's cited text", () => {
    const g = { google: { thoughtSignature: "S" } };
    const cit = { type: "source", source: { type: "source", sourceType: "url", id: "s", url: "https://example.com", title: "t" }, startIndex: 0, endIndex: 4 };
    const evs = run([...OPEN, { type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "ab", providerMetadata: g }, { type: "text-delta", id: "1", text: "cd" }, { type: "text-end", id: "1", citations: [cit] }, ...CLOSE]);
    expect(JSON.stringify(evs.find((e) => e.type === "text.end"))).toContain('"citedText":"abcd"');
  });

  it("nothing signed, nothing added; odd metadata is ignored", () => {
    for (const m of [undefined, { anthropic: { signature: 1 } }, { anthropic: null }, { anthropic: "x" }, {}]) {
      const evs = run([...OPEN, start(m as object), delta("x", m as object), end(m as object), { type: "tool-call", toolCallId: "c", toolName: "t", input: {}, providerMetadata: m }, { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, output: 1, providerMetadata: m }, ...CLOSE]);
      expect(evs.some((e) => e.type === "reasoning.opaque")).toBe(false);
      expect(evs.find((e) => e.type === "tool.args.assembled")).not.toHaveProperty("signature");
      expect(evs.find((e) => e.type === "tool.done")).not.toHaveProperty("providerMetadata");
    }
  });
});
