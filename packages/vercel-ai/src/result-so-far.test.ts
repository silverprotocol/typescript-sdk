// A tool that yields gives a result so far before its last one. What a client learns when the last one doesn't come in the run.
import { AgEvent, Reducer } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { createVercelNormalizer } from "./index.js";

type Ev = { type: string; [k: string]: unknown };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const start = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }];
const call = (toolCallId: string) => ({ type: "tool-call", toolCallId, toolName: "work", input: {} });
const result = (output: unknown, more: object = {}) => ({ type: "tool-result", toolCallId: "c", toolName: "work", input: {}, output, ...more });
const soFar = result("half", { preliminary: true });
const end = [{ type: "finish-step", finishReason: "tool-calls", usage, response: {} }, { type: "finish", finishReason: "tool-calls", totalUsage: usage }];
const of = (events: Ev[], type: string) => events.filter((e) => e.type === type);
const pushed = (n: ReturnType<typeof createVercelNormalizer>, parts: object[]) => parts.flatMap((p) => n.push(p)) as unknown as Ev[];
const isRead = (events: Ev[]) => events.every((e) => AgEvent.safeParse(e).success);

describe("a call with a result so far is not left to the app", () => {
  /** What stands in `openCalls` of any end of a turn, after each part, with the end of the stream there and without. */
  const named = (parts: object[]) =>
    parts.flatMap((_, i) => {
      const n = createVercelNormalizer();
      const events = pushed(n, parts.slice(0, i + 1));
      const all = [...events, ...(n.flush() as unknown as Ev[])];
      expect(isRead(all)).toBe(true);
      return of(all, "turn.done").flatMap((e) => ((e["outcome"] as { openCalls?: { toolCallId: string }[] }).openCalls ?? []).map(({ toolCallId }) => toolCallId));
    });

  it("at every prefix of the run no end names it, and its one result says that more can come", () => {
    const parts = [...start, call("c"), soFar, ...end];
    expect(named(parts)).toEqual([]);
    const events = pushed(createVercelNormalizer(), parts);
    expect(of(events, "tool.done")).toMatchObject([{ toolCallId: "c", more: true }]);
    expect(of(events, "turn.done")).toHaveLength(1);
  });

  it("with a second call beside it that has no result, the paused end lists the second one alone", () => {
    for (const calls of [[call("c"), call("d"), soFar], [call("d"), call("c"), soFar], [call("c"), soFar, call("d")]]) {
      const parts = [...start, ...calls, ...end];
      const events = pushed(createVercelNormalizer(), parts);
      expect(of(events, "turn.done")).toMatchObject([{ outcome: { type: "paused", openCalls: [{ toolCallId: "d" }] } }]);
      expect(of(events, "tool.done")).toMatchObject([{ toolCallId: "c", more: true }]);
      expect(new Set(named(parts))).toEqual(new Set(["d"]));
    }
  });

  it("CONTROL: without the result so far, the end names the call", () => {
    expect(new Set(named([...start, call("c"), ...end]))).toEqual(new Set(["c"]));
  });
});

describe("the last result comes in a later run", () => {
  it("as a second result in a turn and a message of its own, and a client goes on", () => {
    const first = createVercelNormalizer();
    const cut = pushed(first, [...start, call("c"), soFar]);
    const sealed = first.flush() as unknown as Ev[];
    expect(of(sealed, "tool.done")).toEqual([]);

    const second = createVercelNormalizer();
    const later = [...pushed(second, [{ type: "start" }, result("whole"), ...start.slice(1), { type: "text-start", id: "1" }, { type: "text-delta", id: "1", text: "after" }, { type: "text-end", id: "1" }, { type: "finish-step", finishReason: "stop", usage, response: {} }, { type: "finish", finishReason: "stop", totalUsage: usage }]), ...(second.flush() as unknown as Ev[])];
    const [last, ...others] = of(later, "tool.done");
    expect(others).toEqual([]);
    expect(last).toMatchObject({ toolCallId: "c", outcome: "ok", content: [{ type: "text", text: "whole" }] });
    expect(last).not.toHaveProperty("more");
    expect(of(later, "tool.start")).toEqual([]);

    const all = [...cut, ...sealed];
    const turnOf = (events: Ev[]) => of(events, "turn.start").map((e) => e["turnId"]);
    const idsOf = (events: Ev[]) => events.flatMap((e) => (typeof e["messageId"] === "string" ? [e["messageId"]] : e.type === "message.start" ? [e["id"]] : []));
    expect(turnOf(later)).toHaveLength(1);
    expect(turnOf(all)).not.toContain(turnOf(later)[0]);
    expect(typeof last!["messageId"]).toBe("string");
    expect(idsOf(all)).not.toContain(last!["messageId"]);
    expect(isRead([...all, ...later])).toBe(true);

    const reader = new Reducer();
    for (const e of [...all, ...later]) reader.push(e as unknown as AgEvent);
    expect(reader.needsResync).toBe(false);
    const { messages } = reader.result();
    const results = messages.flatMap((m) => m.content).filter((b) => b.type === "tool-result");
    expect(results).toMatchObject([{ toolCallId: "c", preliminary: true, content: [{ type: "text", text: "half" }] }, { toolCallId: "c", content: [{ type: "text", text: "whole" }] }]);
    expect(results[1]).not.toHaveProperty("preliminary");
    expect(idsOf(all)).not.toContain(messages.find((m) => m.content.includes(results[1] as never))?.id);
    expect(JSON.stringify(messages)).toContain("after");
  });
});
