/** A result so far when its turn closes: it stays as it is, and a later invoke's final result lands in a message of its own. */
import { describe, expect, it } from "vitest";
import { AgEvent as Schema, type JsonValue } from "./agjson.js";
import { ingestAgEvents } from "./ingest.js";
import { Reducer } from "./reduce.js";

type Raw = Record<string, unknown>;

/** One invoke: its events numbered from 0, each checked against the producer's schema. */
const run = (...events: Raw[]): Raw[] => events.map((event, seq) => {
  const numbered = { ...event, seq };
  expect(Schema.safeParse(numbered).success, JSON.stringify(numbered)).toBe(true);
  return numbered;
});
const read = (...runs: Raw[][]) => {
  const reader = new Reducer();
  for (const event of ingestAgEvents(structuredClone(runs.flat()) as unknown as JsonValue[])) reader.push(event);
  return { needsResync: reader.needsResync, typed: reader.result(), result: JSON.parse(JSON.stringify(reader.result())) as Raw };
};
const turns = (result: Raw): Raw[] => (result["turns"] ?? []) as Raw[];
const messages = (result: Raw): Raw[] => (result["messages"] ?? []) as Raw[];
const resultBlocks = (result: Raw, call: string): { turnId: unknown; block: Raw }[] =>
  messages(result).flatMap((message) => ((message["content"] ?? []) as Raw[]).filter((block) => block["type"] === "tool-result" && block["toolCallId"] === call).map((block) => ({ turnId: message["turnId"], block })));

const start = (turnId: string, more: Raw = {}): Raw => ({ type: "turn.start", turnId, threadId: "t", ...more });
const done = (turnId: string, more: Raw = {}): Raw => ({ type: "turn.done", turnId, finishReason: "stop", outcome: { type: "success" }, ...more });
const paused = (turnId: string, calls: string[], asks: Raw[] = []): Raw => done(turnId, { finishReason: "paused", outcome: { type: "paused", asks, openCalls: calls.map((toolCallId) => ({ toolCallId })) } });
const call = (turnId: string, id: string, message = `${turnId}-m`): Raw[] => [
  { type: "message.start", id: message, role: "assistant", turnId, threadId: "t" },
  { type: "tool.start", turnId, messageId: message, toolCallId: id, name: "pick" },
  { type: "message.end", turnId, id: message },
];
const result = (turnId: string, id: string, more: Raw = {}): Raw => ({ type: "tool.done", turnId, messageId: `${turnId}:${id}:result`, toolCallId: id, content: [{ type: "text", text: "r" }], outcome: "ok", ...more });
const closing = (turnId: string, id: string): Raw[] => [start(turnId), result(turnId, id, { outcome: "error", isError: true, errorText: "given up", content: [{ type: "text", text: "given up" }] }), done(turnId, { finishReason: "unknown" })];
const said = (turnId: string, message: string): Raw[] => [
  { type: "message.start", id: message, role: "assistant", turnId, threadId: "t" },
  { type: "text.start", turnId, messageId: message, id: `${message}-b` },
  { type: "text.delta", turnId, messageId: message, id: `${message}-b`, delta: "w" },
  { type: "text.end", turnId, messageId: message, id: `${message}-b` },
  { type: "message.end", turnId, id: message },
];

describe("a result so far whose turn closed", () => {
  const A = [{ type: "text", text: "A" }];
  const B = [{ type: "text", text: "B" }];
  const opened: Raw[] = [start("p"), ...call("p", "c1").slice(0, 2), { type: "tool.done", turnId: "p", messageId: "p-m", toolCallId: "c1", more: true, content: A, outcome: "ok" }];
  const sealed: Raw[] = [...opened, { type: "message.end", turnId: "p", id: "p-m" }];
  const terminals: [string, Raw][] = [
    ["a stop", { type: "turn.abort", turnId: "p", reason: "cancelled" }],
    ["a failure", { type: "turn.error", turnId: "p", message: "m" }],
    ["a good end", done("p")],
    ["a pause", paused("p", [])],
  ];
  const kept = run(...sealed, { type: "turn.abort", turnId: "p", reason: "cancelled" });
  const later = run(start("k"), result("k", "c1", { content: B }), done("k", { usage: { inputTokens: 3, outputTokens: 2 } }));
  const snapshot = (of: Raw): Raw[] => run({ type: "messages.snapshot", threadId: "t", messages: of["messages"], turns: of["turns"] });
  const firstTurn = (of: Raw) => turns(of).find((one) => one["turnId"] === "p");

  it("it folds to one block that is still a result so far, under the turn that closed", () => {
    const fold = read(kept);
    expect(fold.needsResync).toBe(false);
    expect(resultBlocks(fold.result, "c1")).toMatchObject([{ turnId: "p", block: { content: A, preliminary: true } }]);
    expect(turns(fold.result)[0]).toMatchObject({ turnId: "p", outcome: { type: "aborted" } });
  });

  it.each(terminals)("after %s a later invoke's final result lands beside it, and nothing of the first turn changes", (_how, terminal) => {
    const before = read(run(...sealed, terminal));
    const fold = read(run(...sealed, terminal), later);
    expect(fold.needsResync).toBe(false);
    expect(resultBlocks(fold.result, "c1")).toMatchObject([{ turnId: "p", block: { content: A, preliminary: true } }, { turnId: "k", block: { content: B } }]);
    expect(resultBlocks(fold.result, "c1")[1]?.block["preliminary"]).toBeUndefined();
    expect(messages(fold.result).find((message) => message["id"] === "k:c1:result")).toMatchObject({ role: "tool", turnId: "k" });
    expect(resultBlocks(fold.result, "c1")[0]).toEqual(resultBlocks(before.result, "c1")[0]);
    expect(firstTurn(fold.result)).toEqual(firstTurn(before.result));
    expect(turns(fold.result).find((one) => one["turnId"] === "k")).toMatchObject({ outcome: { type: "success" }, usage: { inputTokens: 3, outputTokens: 2 } });
  });

  it.each(terminals)("after %s a reader that starts from a snapshot of that point folds the same as one that read it all", (_how, terminal) => {
    const whole = read(run(...sealed, terminal), later);
    const joined = read(snapshot(read(run(...sealed, terminal)).result), later);
    expect([whole.needsResync, joined.needsResync]).toEqual([false, false]);
    expect(joined.result["messages"]).toEqual(whole.result["messages"]);
    expect(joined.result["turns"]).toEqual(whole.result["turns"]);
  });

  it("in one invoke, a final result under a parent that is still open lands beside the nested turn's result so far", () => {
    const head: Raw[] = [start("t0"), ...said("t0", "m0"), { type: "subagent.start", turnId: "p", parentTurnId: "t0" }, ...sealed.slice(1), { type: "turn.abort", turnId: "p", reason: "cancelled" }, { type: "subagent.done", turnId: "p", parentTurnId: "t0" }];
    const final: Raw = { type: "tool.done", turnId: "t0", messageId: "m2", toolCallId: "c1", content: B, outcome: "ok" };
    const before = read(run(...head));
    const fold = read(run(...head, final));
    expect(fold.needsResync).toBe(false);
    expect(resultBlocks(fold.result, "c1").map(({ turnId, block }) => [turnId, block["preliminary"]])).toEqual([["p", true], ["t0", undefined]]);
    expect(resultBlocks(fold.result, "c1")[0]).toEqual(resultBlocks(before.result, "c1")[0]);
    expect(firstTurn(fold.result)).toEqual(firstTurn(before.result));
    const joined = read(snapshot(before.result), run(final));
    expect(joined.needsResync).toBe(false);
    expect(joined.result["messages"]).toEqual(fold.result["messages"]);
  });

  it.each([
    ["no message", {}],
    ["the message of the closed turn", { messageId: "p-m" }],
    ["a message that nothing uses", { messageId: "new" }],
  ] as [string, Raw][])("a result that names the closed turn and %s stops the reader and changes nothing", (_which, where) => {
    const before = read(kept);
    const fold = read(kept, run({ type: "tool.done", turnId: "p", toolCallId: "c1", content: B, outcome: "ok", ...where }));
    expect(fold.needsResync).toBe(true);
    expect(fold.result).toEqual(before.result);
  });

  it("while the turn is open, a final result still replaces the result so far", () => {
    const fold = read(run(...opened, { type: "tool.done", turnId: "p", messageId: "p-m", toolCallId: "c1", content: B, outcome: "ok" }));
    expect(fold.needsResync).toBe(false);
    expect(resultBlocks(fold.result, "c1")).toMatchObject([{ turnId: "p", block: { content: B } }]);
    expect(resultBlocks(fold.result, "c1")[0]?.block["preliminary"]).toBeUndefined();
  });

  it("a later invoke's own result so far and then its final one fold onto one second block", () => {
    const B1 = [{ type: "text", text: "B1" }];
    const half = read(kept, run(start("k"), result("k", "c1", { more: true, content: B1 })));
    expect(half.needsResync).toBe(false);
    expect(resultBlocks(half.result, "c1")).toMatchObject([{ turnId: "p", block: { content: A, preliminary: true } }, { turnId: "k", block: { content: B1, preliminary: true } }]);
    const fold = read(kept, run(start("k"), result("k", "c1", { more: true, content: B1 }), result("k", "c1", { content: B }), done("k")));
    expect(fold.needsResync).toBe(false);
    expect(resultBlocks(fold.result, "c1")).toMatchObject([{ turnId: "p", block: { content: A, preliminary: true } }, { turnId: "k", block: { content: B } }]);
    expect(resultBlocks(fold.result, "c1")[1]?.block["preliminary"]).toBeUndefined();
    expect(resultBlocks(fold.result, "c1")[0]).toEqual(resultBlocks(read(kept).result, "c1")[0]);
  });

  it("where the first invoke was cut with its message open, a reader that stayed holds one block and one from a snapshot holds two", () => {
    // The snapshot here is taken at a point at which no delivery is allowed: the case states only what each reader holds.
    const cut = [run(...opened), run(start("q"), done("q"))];
    const final = run(start("k"), result("k", "c1", { content: B }), done("k"));
    const stayed = read(...cut, final);
    const joined = read(snapshot(read(...cut).result), final);
    expect([stayed.needsResync, joined.needsResync]).toEqual([false, false]);
    expect(resultBlocks(stayed.result, "c1")).toHaveLength(1);
    expect(resultBlocks(joined.result, "c1")).toHaveLength(2);
  });
});
