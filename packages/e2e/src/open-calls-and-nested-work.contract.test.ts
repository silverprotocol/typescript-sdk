// Contract cases for a call that is left to the caller and for work under a call: what counts as open and what ends
// the count, what a reader of an input's standing makes of such a call, a result so far whose turn closed, two
// nested turns that name one call, and a turn's usage that lacks a reply. Where a rule can be broken, a reader with that one fault has to give another result.
import { AgEvent as Schema, ingestAgEvents, inputStanding, type JsonValue, Reducer } from "@silverprotocol/core";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Framework, replayNatives } from "./replay.js";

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

type Fault = "any later terminal ends it" | "a result does not end it" | "any result ends it for good" | "an ended input has no open call" | "a result so far ends it" | "a result so far after a final one starts it again";
/** The count of §7: a call that a paused turn lists is open until a later turn holds a result block for it that is not a result so far. A nested turn counts as standing where its parent stands. */
const openCalls = (result: Raw, fault?: Fault, standing?: string): string[] => {
  if (fault === "an ended input has no open call" && standing === "ended") return [];
  const all = turns(result);
  const place = (turnId: unknown): number => {
    let at = all.findIndex((one) => one["turnId"] === turnId);
    for (let parent = all[at]?.["parentTurnId"]; parent !== undefined; parent = all[at]?.["parentTurnId"]) at = all.findIndex((one) => one["turnId"] === parent);
    return at;
  };
  const open = new Set<string>();
  all.forEach((one, at) => {
    const outcome = (one["outcome"] ?? {}) as Raw;
    if (outcome["type"] !== "paused") return;
    for (const { toolCallId } of (outcome["openCalls"] ?? []) as { toolCallId: string }[]) {
      const blocks = resultBlocks(result, toolCallId);
      const final = ({ turnId, block }: { turnId: unknown; block: Raw }): boolean => place(turnId) > at && (fault === "a result so far ends it" || block["preliminary"] !== true);
      const ended = fault === "a result so far after a final one starts it again" ? blocks.some(final) && blocks.at(-1)?.block["preliminary"] !== true : blocks.some((one) => fault === "any result ends it for good" || final(one));
      const laterTerminal = all.some((later, where) => where > at && later["outcome"] !== undefined);
      if (fault === "a result does not end it" || !(ended || (fault === "any later terminal ends it" && laterTerminal))) open.add(toolCallId);
      else if (fault !== "any result ends it for good") open.delete(toolCallId);
    }
  });
  return [...open];
};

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

describe("a call left to the caller: what ends the count", () => {
  const first = run(start("p", { inputIds: ["a"] }), ...call("p", "x"), paused("p", ["x"]));
  const record = (runs: Raw[][], turnId = "p") => turns(read(...runs).result).find((one) => one["turnId"] === turnId);

  it("a later turn that ends well, is stopped or fails leaves the call open", () => {
    const later = [run(start("q"), done("q")), run(start("r"), { type: "turn.abort", turnId: "r", reason: "cancelled" }), run(start("s"), { type: "turn.error", turnId: "s", message: "m" })];
    for (let upTo = 0; upTo <= later.length; upTo += 1) {
      const fold = read(first, ...later.slice(0, upTo));
      expect(fold.needsResync).toBe(false);
      expect(openCalls(fold.result)).toEqual(["x"]);
    }
    expect(openCalls(read(first, ...later).result, "any later terminal ends it")).toEqual([]);
  });

  it("a result that a later turn holds ends it, and the paused turn's record stays as it folded", () => {
    const fold = read(first, run(...closing("h", "x")));
    expect(fold.needsResync).toBe(false);
    expect(openCalls(fold.result)).toEqual([]);
    expect(resultBlocks(fold.result, "x")).toMatchObject([{ turnId: "h", block: { outcome: "error", isError: true, errorText: "given up" } }]);
    expect(messages(fold.result).find((message) => message["turnId"] === "h")).toMatchObject({ role: "tool" });
    expect(record([first, run(...closing("h", "x"))])).toEqual(record([first]));
    expect(openCalls(fold.result, "a result does not end it")).toEqual(["x"]);
  });

  it("with that result's message removed the call is open again", () => {
    const fold = read(first, run(...closing("h", "x")), run({ type: "message.remove", id: "h:x:result" }));
    expect(fold.needsResync).toBe(false);
    expect(resultBlocks(fold.result, "x")).toEqual([]);
    expect(turns(fold.result)).toEqual(turns(read(first, run(...closing("h", "x"))).result));
    expect(openCalls(fold.result)).toEqual(["x"]);
  });

  it("a later paused turn that lists the call starts the count again, and a result later than that one ends it", () => {
    const again = run(start("p2"), paused("p2", ["x"]));
    const listed = read(first, run(...closing("h", "x")), again);
    expect(listed.needsResync).toBe(false);
    expect(openCalls(listed.result)).toEqual(["x"]);
    expect(openCalls(listed.result, "any result ends it for good")).toEqual([]);
    const ended = read(first, run(...closing("h", "x")), again, run(start("k"), result("k", "x"), done("k")));
    expect(ended.needsResync).toBe(false);
    expect(openCalls(ended.result)).toEqual([]);
    expect(resultBlocks(ended.result, "x").map(({ turnId }) => turnId)).toEqual(["h", "k"]);
  });

  const soFar = (turnId: string, text: string): Raw => result(turnId, "x", { more: true, content: [{ type: "text", text }] });

  it("a result so far in a later turn leaves the call open, and the final one that follows in that turn ends the count", () => {
    const open = read(first, run(start("k"), soFar("k", "half")));
    expect(open.needsResync).toBe(false);
    expect(resultBlocks(open.result, "x")).toMatchObject([{ turnId: "k", block: { preliminary: true } }]);
    expect(messages(open.result).find((message) => message["turnId"] === "k")).toMatchObject({ role: "tool" });
    expect(openCalls(open.result)).toEqual(["x"]);
    expect(openCalls(open.result, "a result so far ends it")).toEqual([]);
    const ended = read(first, run(start("k"), soFar("k", "half"), result("k", "x"), done("k")));
    expect(ended.needsResync).toBe(false);
    expect(resultBlocks(ended.result, "x")).toHaveLength(1);
    expect(resultBlocks(ended.result, "x")[0]?.block["preliminary"]).toBeUndefined();
    expect(openCalls(ended.result)).toEqual([]);
  });

  it.each([
    ["ends well", done("k")],
    ["is stopped", { type: "turn.abort", turnId: "k", reason: "cancelled" }],
    ["fails", { type: "turn.error", turnId: "k", message: "m" }],
  ] as [string, Raw][])("where the turn with the result so far %s the call stays open, and a final result in a still later turn ends the count", (_how, terminal) => {
    const half = [first, run(start("k"), soFar("k", "half"), terminal)];
    const open = read(...half);
    expect(open.needsResync).toBe(false);
    expect(openCalls(open.result)).toEqual(["x"]);
    const ended = read(...half, run(start("n"), result("n", "x"), done("n")));
    expect(ended.needsResync).toBe(false);
    expect(resultBlocks(ended.result, "x").map(({ turnId, block }) => [turnId, block["preliminary"]])).toEqual([["k", true], ["n", undefined]]);
    expect(resultBlocks(ended.result, "x")[0]).toEqual(resultBlocks(open.result, "x")[0]);
    expect(openCalls(ended.result)).toEqual([]);
  });

  it("a result so far that comes after a final one does not start the count again", () => {
    const fold = read(first, run(start("k"), result("k", "x"), done("k")), run(start("n"), soFar("n", "more"), done("n")));
    expect(fold.needsResync).toBe(false);
    expect(openCalls(fold.result)).toEqual([]);
    expect(openCalls(fold.result, "a result so far after a final one starts it again")).toEqual(["x"]);
  });

  it("a second final result in one invoke stops the reader; in a later invoke both stand", () => {
    expect(read(first, run(...closing("h", "x")), run(start("k"), result("k", "x"), done("k"))).needsResync).toBe(false);
    expect(read(first, run(...closing("h", "x"), start("k"), result("k", "x"), done("k"))).needsResync).toBe(true);
    expect(read(first, run(start("k"), result("k", "x"), done("k"), ...closing("h", "x"))).needsResync).toBe(true);
  });
});

describe("a standing says nothing of a call left to the caller", () => {
  const report = (entry: Raw): Raw[] => run({ type: "input.update", threadId: "t", inputs: [{ inputId: "a", reportNumber: 1, turnIds: ["p"], running: [], asks: [], ...entry }] });
  const ask = { askId: "q1", kind: "approval" };
  const first = (asks: Raw[] = []) => run(start("p", { inputIds: ["a"] }), ...call("p", "x"), paused("p", ["x"], asks));
  const stands = (...runs: Raw[][]) => { const fold = read(...runs); return { needsResync: fold.needsResync, standing: inputStanding(fold.typed, "a").standing, open: openCalls(fold.result), result: fold.result }; };

  it("the input reads as ended while the call is counted as open, and a result under another input ends the count alone", () => {
    const before = stands(first(), report({}));
    expect(before).toMatchObject({ needsResync: false, standing: "ended", open: ["x"] });
    const after = stands(first(), report({}), run(start("k", { inputIds: ["b"] }), result("k", "x"), done("k")));
    expect(after).toMatchObject({ needsResync: false, standing: "ended", open: [] });
    expect(turns(after.result).find((one) => one["turnId"] === "p")).toEqual(turns(before.result).find((one) => one["turnId"] === "p"));
    expect(openCalls(before.result, "an ended input has no open call", before.standing)).toEqual([]);
  });

  it("with a question beside the call it waits while the record lists the question, and the call is open both times", () => {
    expect(stands(first([ask]), report({ asks: [ask] }))).toMatchObject({ standing: "waiting", open: ["x"] });
    expect(stands(first([ask]), report({ asks: [ask] }), report({ reportNumber: 2 }))).toMatchObject({ standing: "ended", open: ["x"] });
  });

  it("without a record the input is not known, and the call is still counted", () => {
    expect(stands(first())).toMatchObject({ standing: "unknown", open: ["x"] });
  });
});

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

describe("two nested turns that name one call", () => {
  const nested = (turnId: string): Raw[] => [
    { type: "subagent.start", turnId, parentTurnId: "P", toolCallId: "c1" },
    ...said(turnId, `${turnId}-m`),
    done(turnId),
    { type: "subagent.done", turnId, parentTurnId: "P" },
  ];
  const stream = run(start("P"), ...call("P", "c1").slice(0, 2), { type: "tool.done", turnId: "P", messageId: "P-m", toolCallId: "c1", content: [{ type: "text", text: "r" }], outcome: "ok" }, { type: "message.end", turnId: "P", id: "P-m" }, ...nested("N1"), ...nested("N2"), done("P"));

  it("both are held with their parent, their call and their own outcome, and each message lands in its own turn", () => {
    const fold = read(stream);
    expect(fold.needsResync).toBe(false);
    expect(turns(fold.result).filter((one) => one["parentTurnId"] === "P")).toMatchObject([
      { turnId: "N1", toolCallId: "c1", outcome: { type: "success" } },
      { turnId: "N2", toolCallId: "c1", outcome: { type: "success" } },
    ]);
    expect(resultBlocks(fold.result, "c1")).toMatchObject([{ turnId: "P", block: { outcome: "ok" } }]);
    expect(resultBlocks(fold.result, "c1")[0]?.block["preliminary"]).toBeUndefined();
    expect(messages(fold.result).filter((message) => message["id"] === "N1-m" || message["id"] === "N2-m").map((message) => message["turnId"])).toEqual(["N1", "N2"]);
  });
});

describe("the id of a question that names a call", () => {
  const CORPUS = new URL("../corpus/", import.meta.url);
  const recordings: [string, Framework, JsonValue[]][] = readdirSync(CORPUS).flatMap((name) => (["claude", "openai", "adk", "vercel", "pi"] as Framework[]).flatMap((framework): [string, Framework, JsonValue[]][] => {
    const [native, golden] = [new URL(`${name}/${framework}.native.json`, CORPUS), new URL(`${name}/${framework}.agjson.json`, CORPUS)];
    if (!existsSync(native) || !existsSync(golden)) return [];
    const asks = (JSON.parse(readFileSync(golden, "utf8")) as Raw[]).some((event) => event["type"] === "hitl.ask" && event["toolCallId"] !== undefined);
    return asks ? [[`${name}/${framework}`, framework, JSON.parse(readFileSync(native, "utf8")) as JsonValue[]]] : [];
  }));
  /** The ids of the questions that name a call, as the stream asks them and as its paused close lists them. */
  const named = (events: Raw[]): string[][] => [
    ...events.filter((event) => event["type"] === "hitl.ask" && event["toolCallId"] !== undefined).map((event) => ["asked", String(event["askId"]), String(event["toolCallId"])]),
    ...events.filter((event) => event["type"] === "turn.done").flatMap((event) => ((((event["outcome"] ?? {}) as Raw)["asks"] ?? []) as Raw[]).filter((ask) => ask["toolCallId"] !== undefined).map((ask) => ["listed", String(ask["askId"]), String(ask["toolCallId"])])),
  ];

  it("some recording of a pause holds such a question", () => {
    expect(recordings.length).toBeGreaterThan(0);
  });

  it.each(recordings)("%s: two instances built for different threads give the same ids for the same native events", async (_name, framework, native) => {
    const [one = [], other = []] = await Promise.all(["thread-one", "thread-two"].map(async (threadId) => named((await replayNatives(native, framework, { threadId })).agjson as unknown as Raw[])));
    expect(one.length).toBeGreaterThan(0);
    expect(other).toEqual(one);
  });
});


describe("two calls of a thread under one id, and a question that names it", () => {
  const args = (turnId: string, amount: number): Raw[] => [...call(turnId, "c").slice(0, 2), { type: "tool.args.assembled", turnId, messageId: `${turnId}-m`, toolCallId: "c", input: { amount } }, { type: "message.end", turnId, id: `${turnId}-m` }];
  const a1 = { askId: "a1", kind: "approval", toolCallId: "c" };
  const a2 = { askId: "a2", kind: "approval", toolCallId: "c" };
  const first: Raw[] = [start("t1"), ...args("t1", 1), paused("t1", [], [a1])];
  const second: Raw[] = [start("t2"), ...args("t2", 2), result("t2", "c"), done("t2")];
  const third: Raw[] = [start("t3"), { type: "hitl.ask", turnId: "t3", ...a2 }, paused("t3", [], [a2])];
  const calls = (of: Raw): { turnId: unknown; input: unknown }[] => messages(of).flatMap((message) => ((message["content"] ?? []) as Raw[]).filter((block) => block["type"] === "tool-call" && block["toolCallId"] === "c").map((block) => ({ turnId: message["turnId"], input: block["input"] })));
  const asks = (of: Raw, turnId: string) => (((turns(of).find((one) => one["turnId"] === turnId) ?? {})["outcome"] ?? {}) as Raw)["asks"];

  it("both calls stand, each paused turn keeps its question as it came, and nothing links a question to a call", () => {
    const fold = read(run(...first), run(...second), run(...third));
    expect(fold.needsResync).toBe(false);
    expect(calls(fold.result)).toEqual([{ turnId: "t1", input: { amount: 1 } }, { turnId: "t2", input: { amount: 2 } }]);
    expect(asks(fold.result, "t1")).toEqual([a1]);
    expect(asks(fold.result, "t3")).toEqual([a2]);
    expect(messages(fold.result).filter((message) => message["turnId"] === "t3")).toEqual([]);
    // The newest call with that id is not the one that the first question's turn holds.
    expect(calls(fold.result).at(-1)?.input).not.toEqual(calls(fold.result).find((one) => one.turnId === "t1")?.input);
  });

  it("in one invoke the second call under that id stops the reader", () => {
    expect(read(run(...first, ...second)).needsResync).toBe(true);
  });
});

const CORPUS = new URL("../corpus/", import.meta.url);
const FRAMEWORKS: Framework[] = ["claude", "openai", "adk", "vercel", "pi"];
const goldens: [string, Framework, Raw[]][] = readdirSync(CORPUS).flatMap((name) => FRAMEWORKS.flatMap((framework): [string, Framework, Raw[]][] => {
  const golden = new URL(`${name}/${framework}.agjson.json`, CORPUS);
  return existsSync(golden) ? [[`${name}/${framework}`, framework, JSON.parse(readFileSync(golden, "utf8")) as Raw[]]] : [];
}));

describe("a turn's usage that lacks a reply", () => {
  const COUNTERS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "toolUseInputTokens", "totalTokens"];
  const reply = (id: string, usage?: Raw): Raw[] => [...said("u", id).slice(0, -1), { type: "message.end", turnId: "u", id, ...(usage === undefined ? {} : { usage }) }];
  const counted = { inputTokens: 10, outputTokens: 5 };
  const stream = (usage?: Raw): Raw[] => run(start("u"), ...reply("m1", counted), ...reply("m2"), done("u", usage === undefined ? {} : { usage }));
  const message = (of: Raw, id: string) => messages(of).find((one) => one["id"] === id) ?? {};

  it("the fold keeps the turn's usage as it came, a member it does not know included, and adds nothing to it", () => {
    const usage = { ...counted, zzNotDefined: true };
    const fold = read(stream(usage));
    const record = (turns(fold.result)[0] ?? {})["usage"] as Raw;
    expect(fold.needsResync).toBe(false);
    expect(record).toEqual(usage);
    expect(message(fold.result, "m1")["usage"]).toEqual(counted);
    expect("usage" in message(fold.result, "m2")).toBe(false);
    expect(COUNTERS.reduce((sum, key) => sum + (typeof record[key] === "number" ? record[key] : 0), 0)).toBe(15);
    // A reader that keeps only the members it knows does not hold what the event carried.
    expect(Object.fromEntries(Object.entries(usage).filter(([key]) => key in counted))).not.toEqual(record);
  });

  it("with no usage on the turn's end the turn's record has none", () => {
    const fold = read(stream());
    expect(fold.needsResync).toBe(false);
    expect("usage" in (turns(fold.result)[0] ?? {})).toBe(false);
    expect(message(fold.result, "m1")["usage"]).toEqual(counted);
    expect("usage" in message(fold.result, "m2")).toBe(false);
  });

  it("in the recordings of the packages whose messages carry each reply's counts, no reply under a counted turn lacks them", () => {
    const named: Framework[] = ["claude", "pi", "vercel"];
    const exceptions: string[] = [];
    const rows = FRAMEWORKS.map((framework) => {
      let [turnsChecked, messagesChecked] = [0, 0];
      const lacking: string[] = [];
      for (const [name, of, events] of goldens) {
        if (of !== framework) continue;
        const top = new Set(events.filter((event) => event["type"] === "turn.start").map((event) => event["turnId"]));
        const countedTurns = new Set(events.filter((event) => (event["type"] === "turn.done" || event["type"] === "turn.error") && top.has(event["turnId"]) && COUNTERS.some((key) => key in ((event["usage"] ?? {}) as Raw))).map((event) => event["turnId"]));
        const ends = new Map(events.filter((event) => event["type"] === "message.end").map((event) => [event["id"], event]));
        const takenBack = new Set(events.filter((event) => event["type"] === "message.remove").map((event) => event["id"]));
        turnsChecked += countedTurns.size;
        for (const event of events) {
          if (event["type"] !== "message.start" || event["role"] !== "assistant" || !countedTurns.has(event["turnId"]) || takenBack.has(event["id"])) continue;
          messagesChecked += 1;
          if (ends.get(event["id"])?.["usage"] === undefined) lacking.push(`${name}:${String(event["id"])}`);
        }
      }
      return { framework, turns: turnsChecked, messages: messagesChecked, lacking };
    });
    console.info(rows.map((row) => `${row.framework}: ${row.turns} turns, ${row.messages} messages, ${row.lacking.length} without counts`).join("\n"));
    for (const row of rows.filter((one) => named.includes(one.framework))) {
      expect(row.turns, row.framework).toBeGreaterThan(0);
      expect(row.messages, row.framework).toBeGreaterThan(0);
      expect(row.lacking.filter((one) => !exceptions.some((seed) => one.startsWith(`${seed}/`))), row.framework).toEqual([]);
    }
  });
});

describe("a paused close and a result so far", () => {
  it("no recording's paused close names as open a call that holds a result so far in that turn", () => {
    let closes = 0;
    const named: string[] = [];
    for (const [name, , events] of goldens) {
      for (const close of events.filter((event) => event["type"] === "turn.done" && ((event["outcome"] ?? {}) as Raw)["type"] === "paused")) {
        closes += 1;
        for (const { toolCallId } of ((((close["outcome"] ?? {}) as Raw)["openCalls"] ?? []) as { toolCallId: string }[])) {
          const last = events.filter((event) => event["type"] === "tool.done" && event["toolCallId"] === toolCallId && event["turnId"] === close["turnId"]).at(-1);
          if (last?.["more"] === true) named.push(`${name}:${toolCallId}`);
        }
      }
    }
    expect(closes).toBeGreaterThan(0);
    expect(named).toEqual([]);
  });

  it("a close that does name such a call is told from one that does not", () => {
    const half: Raw = { type: "tool.done", turnId: "p", messageId: "p-m", toolCallId: "x", more: true, content: [{ type: "text", text: "half" }], outcome: "ok" };
    const fold = read(run(start("p"), ...call("p", "x").slice(0, 2), half, { type: "message.end", turnId: "p", id: "p-m" }, paused("p", ["x"])));
    const listed = (((turns(fold.result)[0] ?? {})["outcome"] ?? {}) as Raw)["openCalls"] as { toolCallId: string }[];
    expect(listed.filter(({ toolCallId }) => resultBlocks(fold.result, toolCallId).some(({ turnId, block }) => turnId === "p" && block["preliminary"] === true))).toEqual([{ toolCallId: "x" }]);
  });
});
