/** ADK runs on paths that no other recording reaches (fixtures/adk-paths; their generator says how each was made): what a client sees. */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue, Reducer, RESULT_UNKNOWN, toWire } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";

const DIR = new URL("../fixtures/adk-paths/", import.meta.url);
/** Each run through a normalizer of its own, all into one client. */
const seen = (...names: string[]) => {
  const client = new Reducer();
  const events = names.flatMap((name) => {
    const n = createAdkNormalizer({ invokeId: name });
    return [...(JSON.parse(readFileSync(new URL(`${name}.native.json`, DIR), "utf8")) as JsonValue[]).flatMap((native) => n.push(native as never)), ...n.flush()];
  });
  for (const e of events) {
    expect(AgEvent.safeParse(toWire(e)).success, e.type).toBe(true);
    client.push(e);
  }
  expect(client.needsResync).toBe(false);
  const { messages, turns } = client.result();
  const blocks = messages.flatMap((m) => m.content);
  return { events, turns, blocks, done: events.filter((e) => e.type === "tool.done"), text: blocks.filter((b) => b.type === "text").map((b) => b.text).join("") };
};

describe("ADK: the server stopped after a person's yes, and the app says what became of the call", () => {
  it.each([["finished", "ok"], ["unknown", "error"]] as const)("%s: the call closes once, as %s, and the answer follows", (name, outcome) => {
    const { done, turns, text, blocks } = seen(`restart-${name}.invoke1`, `restart-${name}.invoke2`);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ outcome });
    expect(JSON.stringify(done[0]).includes(RESULT_UNKNOWN)).toBe(name === "unknown");
    // ADK's question is no call of the stream.
    expect(blocks.flatMap((b) => (b.type === "tool-call" ? [b.name] : []))).toEqual(["pay"]);
    expect(turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
    expect(text).not.toBe("");
  });
});

describe("ADK: a tool result with embedded resources", () => {
  it("is one result, with a text and two resources, one of text and one of bytes", () => {
    const { done } = seen("embedded-resource");
    expect(done).toHaveLength(1);
    const { outcome, content } = done[0] as { outcome: string; content: { type: string; resource?: object }[] };
    expect([outcome, content.map((b) => b.type)]).toEqual(["ok", ["text", "resource", "resource"]]);
    expect(content.slice(1).map(({ resource }) => ["text", "blob"].filter((k) => k in resource!))).toEqual([["text"], ["blob"]]);
  });
});

describe("ADK: a reply that ends at its token limit without content", () => {
  it("streamed or not, the client sees the same: no text, and the tokens counted once", () => {
    const [sse, none] = [seen("empty-reply.sse"), seen("empty-reply.none")];
    for (const { text, turns } of [sse, none]) expect([text, turns.length]).toEqual(["", 1]);
    const { usage, finishReason, outcome } = none.turns[0]!;
    expect(usage?.outputTokens).toBeGreaterThan(0);
    expect(sse.turns[0]).toMatchObject({ usage, finishReason, outcome });
  });
});

it("every file of the folder is read above", () => {
  expect(readdirSync(DIR).filter((f) => f.endsWith(".native.json")).sort()).toEqual(["embedded-resource", "empty-reply.none", "empty-reply.sse", "restart-finished.invoke1", "restart-finished.invoke2", "restart-unknown.invoke1", "restart-unknown.invoke2"].map((n) => `${n}.native.json`));
});
