/**
 * Block ids that repeat within one AI SDK run. Anthropic and Google number a step's blocks from 0 again in every step,
 * whatever their kind, and the SDK renames a repeat only within one kind: thinking 0, a tool, then text 0 comes through.
 * SPEC INV-BLOCK needs ids unique within an invoke, or the fold rejects the second block. The streams were recorded live
 * through the AI SDK (fixtures/vercel-signed, FIXTURES.md).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgEvent, Reducer, toWire, type JsonValue } from "@silverprotocol/core";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

type Part = { [k: string]: JsonValue };
const STREAMS = JSON.parse(readFileSync(new URL("../fixtures/vercel-signed/streams.json", import.meta.url), "utf8")) as { [name: string]: Part[] };
const run = (parts: readonly unknown[], invokeId = "a"): AgEvent[] => {
  const n = createVercelNormalizer({ invokeId, threadId: "t" });
  return [...parts.flatMap((p) => n.push(p)), ...n.flush()];
};
const fold = (...runs: AgEvent[][]) => {
  const r = new Reducer();
  for (const evs of runs) for (const e of evs) r.push(e);
  expect(r.needsResync).toBe(false);
  return r.result();
};
const STARTS = new Set(["text.start", "reasoning.start"]);
const startIds = (evs: AgEvent[]) => evs.flatMap((e) => (STARTS.has(e.type) && "id" in e ? [e.id as string] : []));
const step = (...parts: unknown[]) => [{ type: "start-step", request: {}, warnings: [] }, ...parts, { type: "finish-step", finishReason: "stop", usage: {}, response: { id: "r", modelId: "m" } }];
const whole = (...steps: unknown[][]) => [{ type: "start" }, ...steps.flat(), { type: "finish", finishReason: "stop", totalUsage: {} }];
const text = (id: string, t: string) => [{ type: "text-start", id }, { type: "text-delta", id, text: t }, { type: "text-end", id }];
const think = (id: string, t: string) => [{ type: "reasoning-start", id }, { type: "reasoning-delta", id, text: t }, { type: "reasoning-end", id }];
const texts = (r: ReturnType<typeof fold>) => r.messages.map((m) => m.content.map((b) => (b.type === "text" || b.type === "reasoning" ? `${b.type}:${b.text}` : b.type)).join("|"));

describe("block ids that repeat across steps", () => {
  it.each(Object.keys(STREAMS))("%s: the answer after the tool is in the fold, and the turn closes", (name) => {
    const parts = STREAMS[name]!;
    const native = parts.filter((p) => p["type"] === "text-start" || p["type"] === "reasoning-start").map((p) => p["id"]);
    expect(new Set(native).size).toBeLessThan(native.length); // the ids really repeat
    const evs = run(parts);
    for (const e of evs) expect(AgEvent.safeParse(toWire(e)).success, e.type).toBe(true);
    const result = fold(evs);
    const answer = parts.filter((p) => p["type"] === "text-delta").map((p) => p["text"]).join("");
    expect(answer.length).toBeGreaterThan(10);
    expect(result.messages.at(-1)!.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")).toBe(answer);
    expect(result.turns.map((t) => t.outcome)).toEqual([{ type: "success" }]);
    expect(new Set(startIds(evs)).size).toBe(startIds(evs).length);
  });

  it("the first use keeps the SDK's id; each repeat is named after its message", () => {
    const evs = run(whole(step(...think("0", "a"), ...text("1", "b")), step(...text("0", "c"), ...text("1", "d")), step(...text("0", "e"))));
    expect(startIds(evs)).toEqual(["0", "1", "msg_turn_a_1_s2:0", "msg_turn_a_1_s2:1", "msg_turn_a_1_s3:0"]);
    expect(texts(fold(evs))).toEqual(["reasoning:a|text:b", "text:c|text:d", "text:e"]);
  });

  it("text and reasoning under one id in one step stay apart, interleaved too", () => {
    const evs = run(whole(step({ type: "reasoning-start", id: "0" }, { type: "text-start", id: "0" }, { type: "reasoning-delta", id: "0", text: "r" }, { type: "text-delta", id: "0", text: "t" }, { type: "reasoning-delta", id: "0", text: "R" }, { type: "text-end", id: "0" }, { type: "reasoning-end", id: "0" })));
    expect(texts(fold(evs))).toEqual(["reasoning:rR|text:t"]);
  });

  it("one id opened twice in one step, a derived id the SDK also uses, and a tool call's id are all kept apart", () => {
    expect(texts(fold(run(whole(step(...text("0", "a"), ...text("0", "b"), ...text("0", "c"))))))).toEqual(["text:a|text:b|text:c"]);
    expect(texts(fold(run(whole(step(...text("0", "a"), ...text("msg_turn_a_1_s2:0", "b")), step(...text("0", "c"))))))).toEqual(["text:a|text:b", "text:c"]);
    const call = { type: "tool-call", toolCallId: "x", toolName: "t", input: {} };
    expect(texts(fold(run(whole(step(call, ...text("x", "after"))))))).toEqual(["tool-call|text:after"]);
  });

  it("the SDK's id arriving after an equal derived one gives way, and the same stream always gives the same ids", () => {
    const parts = whole(step(...text("0", "a")), step(...text("0", "b"), ...text("msg_turn_a_1_s2:0", "c"), ...text("msg_turn_a_1_s2:0", "d")));
    const evs = run(parts);
    expect(new Set(startIds(evs)).size).toBe(4);
    expect(texts(fold(evs))).toEqual(["text:a", "text:b|text:c|text:d"]);
    expect(JSON.stringify(run(parts))).toBe(JSON.stringify(evs));
  });

  it("three steps with thinking, text and parallel tools", () => {
    const call = (id: string) => ({ type: "tool-call", toolCallId: id, toolName: "t", input: {} });
    const result = (id: string) => ({ type: "tool-result", toolCallId: id, toolName: "t", input: {}, output: id });
    const evs = run(whole(step(...think("0", "a"), ...text("1", "b"), call("c1"), call("c2"), result("c2"), result("c1")), step(...think("0", "c"), call("c3"), result("c3")), step(...think("0", "d"), ...text("1", "e"))));
    expect(texts(fold(evs))).toEqual(["reasoning:a|text:b|tool-call|tool-call|tool-result|tool-result", "reasoning:c|tool-call|tool-result", "reasoning:d|text:e"]);
  });

  it("a resumed run folds beside the one before it, its tool result landing on the earlier call", () => {
    const first = run([{ type: "start" }, ...step(...think("0", "a"), ...text("1", "b")), ...step(...text("0", "c"), { type: "tool-call", toolCallId: "c", toolName: "t", input: {} }), { type: "finish", finishReason: "tool-calls", totalUsage: {} }]);
    const second = run([{ type: "start" }, { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, output: 1 }, ...step(...think("0", "d")), ...step(...text("0", "e")), { type: "finish", finishReason: "stop", totalUsage: {} }], "b");
    expect(texts(fold(first, second))).toEqual(["reasoning:a|text:b", "text:c|tool-call", "tool-result", "reasoning:d", "text:e"]);
  });

  it("a run that answers an approval folds beside the one that waited", () => {
    const ask = { type: "tool-approval-request", approvalId: "ap", toolCall: { toolCallId: "c" } };
    const waited = run([{ type: "start" }, ...step(...think("0", "a"), ...text("1", "b")), ...step(...text("0", "c"), { type: "tool-call", toolCallId: "c", toolName: "t", input: {} }, ask), { type: "finish", finishReason: "tool-calls", totalUsage: {} }]);
    const answered = run([{ type: "start" }, { type: "tool-result", toolCallId: "c", toolName: "t", input: {}, output: 1 }, ...step(...think("0", "d")), ...step(...text("0", "e")), { type: "finish", finishReason: "stop", totalUsage: {} }], "b");
    const result = fold(waited, answered);
    expect(result.turns.map((t) => t.outcome?.type)).toEqual(["paused", "success"]);
    expect(texts(result)).toEqual(["reasoning:a|text:b", "text:c|tool-call", "tool-result", "reasoning:d", "text:e"]);
  });

  it("a provider with unique ids keeps every one of them", () => {
    const evs = run(whole(step(...think("rs_1:0", "a"), ...text("msg_1", "b")), step(...think("rs_2:0", "c"), ...text("msg_2", "d"))));
    expect(startIds(evs)).toEqual(["rs_1:0", "msg_1", "rs_2:0", "msg_2"]);
  });

  it("a citation carried beside its block names the id the block was emitted under", () => {
    const cited = [{ type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "b" }, { type: "text-end", id: "0", citations: [{ source: { type: "source", sourceType: "document", id: "d", title: "T", mediaType: "text/plain" } }] }];
    const evs = run(whole(step(...text("0", "a")), step(...cited)));
    expect(evs.filter((e) => e.type === "ext.vercel.citations")).toMatchObject([{ textId: "msg_turn_a_1_s2:0" }]);
  });
  it("a stream that stops inside a repeated block ends that block, under its own id", () => {
    const evs = run([{ type: "start" }, ...step(...text("0", "a")), { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "0" }, { type: "text-delta", id: "0", text: "b" }]);
    expect(evs.filter((e) => e.type === "text.end").map((e) => e.id)).toEqual(["0", "msg_turn_a_1_s2:0"]);
    expect(texts(fold(evs))).toEqual(["text:a", "text:b"]);
  });

  it("two runs in one fold still work, each starting from the SDK's id", () => {
    const [a, b] = [run(whole(step(...text("0", "one")))), run(whole(step(...text("0", "two"))), "b")];
    expect([startIds(a), startIds(b)]).toEqual([["0"], ["0"]]);
    expect(texts(fold(a, b))).toEqual(["text:one", "text:two"]);
  });
});

describe("events stored by an earlier version", () => {
  const readme = readFileSync(new URL("../../vercel-ai/README.md", import.meta.url), "utf8");
  const snippet = /```js\n(\/\/ Pass ALL stored events[\s\S]*?)```/.exec(readme)![1]!;
  const repair = new Function(`${snippet}; return repairBlockIds;`)() as (events: AgEvent[]) => AgEvent[];
  // What an earlier version emitted: the SDK's ids, repeats included.
  const stored = (parts: readonly unknown[], invokeId?: string): AgEvent[] => {
    const native = parts.flatMap((p) => { const { type, id } = p as { type: string; id: string }; return type === "text-start" || type === "reasoning-start" ? [id] : []; });
    let at = -1;
    return run(parts, invokeId).map((e) => {
      if (STARTS.has(e.type)) at += 1;
      return /^(text|reasoning)\./.test(e.type) ? ({ ...e, id: native[at]! } as AgEvent) : e;
    });
  };
  const broken = (evs: AgEvent[]) => {
    const r = new Reducer();
    for (const e of evs) r.push(e);
    return r.needsResync;
  };

  it("the README's repair brings the answers back, over one run or several, and is safe to repeat", () => {
    const loops = Object.values(STREAMS);
    for (const parts of loops) {
      const evs = stored(parts);
      expect(broken(evs)).toBe(true);
      expect(texts(fold(repair(evs)))).toEqual(texts(fold(run(parts))));
    }
    const all = loops.flatMap((parts, i) => stored(parts, `r${i}`));
    const before = JSON.stringify(all);
    expect(fold(repair(all)).turns.map((t) => t.outcome?.type)).toEqual(loops.map(() => "success"));
    expect(JSON.stringify(all)).toBe(before);
    expect(repair(repair(all))).toEqual(repair(all));
  });
});
