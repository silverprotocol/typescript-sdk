import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AgBlock, ingestAgEvent, readStoredAgMessage, Reducer, type AgEvent, type JsonValue, type Normalizer } from "@silverprotocol/core";
import { createAdkNormalizer } from "@silverprotocol/google-adk";
import { createClaudeNormalizer } from "@silverprotocol/claude-agent-sdk";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";
import { createPiNormalizer } from "@silverprotocol/pi";
import { createVercelNormalizer } from "@silverprotocol/vercel-ai";

type Raw = Record<string, unknown>;
type Fold = { state?: unknown; messages: { id: string; content: Raw[]; metadata?: Raw }[]; turns: Raw[] };

/** A reader: the consuming ingest, then the reducer. */
class Reader {
  readonly reducer = new Reducer();
  give(...events: Raw[]): this {
    for (const one of events) this.reducer.push(ingestAgEvent(one as unknown as JsonValue) as AgEvent);
    return this;
  }
  /** Which part of the condition is set: messages, state. */
  get waits(): [boolean, boolean] {
    return [this.reducer.resync.messages, this.reducer.resync.state];
  }
  get fold(): Fold {
    return this.reducer.result() as unknown as Fold;
  }
}
const drive = (n: Normalizer, natives: readonly unknown[]): AgEvent[] => [...natives.flatMap((one) => n.push(one as never)), ...n.flush()];
const read = (events: readonly AgEvent[]): Reader => new Reader().give(...(events as unknown as Raw[]));
const terminals = (events: readonly AgEvent[]): Raw[] => (events as unknown as Raw[]).filter((one) => ["turn.done", "turn.error", "turn.abort"].includes(String(one["type"])));

const turn = (seq: number, turnId = "t"): Raw => ({ type: "turn.start", seq, turnId, threadId: "h" });
const message = (seq: number, id = "m"): Raw => ({ type: "message.start", seq, id, role: "assistant", turnId: "t", threadId: "h" });
const state = (seq: number, snapshot: unknown): Raw => ({ type: "state.snapshot", seq, snapshot });
const delta = (seq: number, patch: unknown): Raw => ({ type: "state.delta", seq, patch });
const failing = (seq: number): Raw => delta(seq, [{ op: "replace", path: "/zz", value: 1 }]);
const messages = (seq: number, list: unknown = []): Raw => ({ type: "messages.snapshot", seq, messages: list });
const closed = (seq: number, more: Raw = {}): Raw => ({ type: "turn.done", seq, turnId: "t", outcome: { type: "success" }, finishReason: "stop", ...more });
const deep = (): unknown => Array.from({ length: 1100 }).reduce<unknown>((inner) => [inner], 1);

const counted = { input_tokens: 1, output_tokens: 1 };
const claude = (type: string, more: Raw): Raw => ({ type, uuid: `u-${type}`, session_id: "s1", parent_tool_use_id: null, ...more });
const answer = (id: string, content: Raw[], stop: string | null): Raw => claude("assistant", { uuid: `u-${id}`, message: { id, type: "message", role: "assistant", model: "m", content, stop_reason: stop, usage: counted } });
const result = (stop: string): Raw => claude("result", { subtype: "success", is_error: false, result: "a", stop_reason: stop, usage: counted, modelUsage: {}, total_cost_usd: 0, permission_denials: [] });
const totals = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const vercelEnd = (reason: string): Raw[] => [
  { type: "finish-step", finishReason: reason, rawFinishReason: reason, usage: totals, response: { id: "r", modelId: "m", timestamp: "2026-01-01T00:00:00.000Z" } },
  { type: "finish", finishReason: reason, rawFinishReason: reason, totalUsage: totals }];
const vercelText: Raw[] = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", text: "a" }, { type: "text-end", id: "t" }];

const piUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const piMessage = (content: Raw[], stopReason = "pending"): Raw => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage: piUsage, stopReason, timestamp: 1 });
const piEnd = (content: Raw[], stopReason: string): Raw[] => [{ type: "message_end", message: piMessage(content, stopReason) }, { type: "turn_end", message: piMessage(content, stopReason), toolResults: [] }, { type: "agent_end", messages: [] }];
const piOpen: Raw[] = [{ type: "agent_start" }, { type: "turn_start" }, { type: "message_start", message: piMessage([]) }];

describe("§10.100: a cut reply's finish reason, whatever the outcome", () => {
  const adk = (reason: string): Raw[] => [{ invocationId: "i", author: "a", id: "e1", content: { role: "model", parts: [{ text: "a" }] }, finishReason: reason }];
  const cases: [string, () => Normalizer, unknown[], unknown[]][] = [
    ["claude", () => createClaudeNormalizer({ invokeId: "i1" }), [answer("m1", [{ type: "text", text: "a" }], "max_tokens"), result("max_tokens")], [answer("m1", [{ type: "text", text: "a" }], "end_turn"), result("end_turn")]],
    ["adk", () => createAdkNormalizer({ invokeId: "i1" }), adk("MAX_TOKENS"), adk("STOP")],
    ["vercel", () => createVercelNormalizer({ invokeId: "i1" }), [...vercelText, ...vercelEnd("length")], [...vercelText, ...vercelEnd("stop")]],
    ["pi", () => createPiNormalizer({ invokeId: "i1" }), [...piOpen, ...piEnd([{ type: "text", text: "a" }], "length")], [...piOpen, ...piEnd([{ type: "text", text: "a" }], "stop")]],
  ];
  it.each(cases)("%s: one turn.done that says token_limit, and the same reply uncut says something else", (_name, make, cut, whole) => {
    const events = drive(make(), cut);
    expect(terminals(events).map((one) => [one["type"], one["finishReason"]])).toEqual([["turn.done", "token_limit"]]);
    const reader = read(events);
    expect(reader.reducer.needsResync).toBe(false);
    expect(reader.fold.turns.map((one) => one["finishReason"])).toEqual(["token_limit"]);
    expect(terminals(drive(make(), whole)).map((one) => one["finishReason"])).not.toContain("token_limit");
  });
  it("openai: a response that ends incomplete, by its event or by its status", () => {
    const text = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "a", annotations: [] }] };
    const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });
    const end = (type: string, status: string): Raw => raw({ type, response: { id: "r1", status, model: "m", output: [text], incomplete_details: { reason: "max_output_tokens" }, usage: { ...counted, total_tokens: 2 } } });
    for (const last of [end("response.incomplete", "incomplete"), end("response.completed", "incomplete")]) {
      const events = drive(createOpenaiNormalizer({ invokeId: "i1" }), [raw({ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } }), last]);
      expect(terminals(events).map((one) => [one["type"], one["finishReason"]])).toEqual([["turn.done", "token_limit"]]);
      expect(read(events).reducer.needsResync).toBe(false);
    }
  });
});

describe("§10.101: a tool call's input before and without assembled arguments", () => {
  const call = [turn(0), message(1), { type: "tool.start", seq: 2, toolCallId: "c1", name: "f", messageId: "m" }];
  it("(a) the reducer seeds {} and lands no result", () => {
    const reader = new Reader().give(...call, { type: "tool.args.delta", seq: 3, toolCallId: "c1", delta: '{"n":' }, { type: "message.end", seq: 4, id: "m" }, closed(5, { finishReason: "token_limit" }));
    const content = reader.fold.messages[0]?.content ?? [];
    expect(content.map((one) => [one["type"], one["input"]])).toEqual([["tool-call", {}]]);
    expect(AgBlock.safeParse(content[0]).success).toBe(true);
    expect(AgBlock.safeParse({ ...content[0], input: undefined }).success).toBe(false);
    expect(reader.waits).toEqual([false, false]);
  });
  it("(b) vercel: arguments that the cut left in pieces are no result, and the flush assembles nothing", () => {
    const open = [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, { type: "tool-input-start", id: "c1", toolName: "f" }, { type: "tool-input-delta", id: "c1", delta: '{"n":' }];
    const events = drive(createVercelNormalizer({ invokeId: "i1" }), [...open, ...vercelEnd("length")]) as unknown as Raw[];
    expect(events.filter((one) => one["type"] === "tool.done")).toEqual([]);
    const end = events.findIndex((one) => one["type"] === "message.end");
    expect(end).toBeGreaterThan(0);
    expect(events.slice(end).filter((one) => one["type"] === "tool.args.assembled")).toEqual([]);
    const n = createVercelNormalizer({ invokeId: "i1" });
    for (const one of open) n.push(one as never);
    expect(n.flush().filter((one) => one.type === "tool.args.assembled")).toEqual([]);
  });
});

describe("§10.101 (b): a call whose arguments the cut left in pieces", () => {
  const open = (event: Raw): Raw => claude("stream_event", { event });
  const raw = (event: Raw): Raw => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  const item = { type: "function_call", id: "f1", call_id: "c1", name: "f", arguments: "" };
  const piCall = [{ type: "toolCall", id: "c1", name: "f", arguments: {} }];
  const cases: [string, () => Normalizer, Raw[], Raw[]][] = [
    ["claude", () => createClaudeNormalizer({ invokeId: "i1" }), [
      open({ type: "message_start", message: { id: "m1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: counted } }),
      open({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c1", name: "f", input: {} } }),
      open({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"n":' } })],
      [open({ type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: counted }), result("max_tokens")]],
    ["openai", () => createOpenaiNormalizer({ invokeId: "i1" }), [
      raw({ type: "response.created", response: { id: "r1", status: "in_progress", model: "m", output: [] } }),
      raw({ type: "response.output_item.added", output_index: 0, item }), raw({ type: "response.function_call_arguments.delta", item_id: "f1", output_index: 0, delta: '{"n":' })],
      [raw({ type: "response.incomplete", response: { id: "r1", status: "incomplete", model: "m", output: [{ ...item, status: "incomplete", arguments: '{"n":' }], incomplete_details: { reason: "max_output_tokens" }, usage: { ...counted, total_tokens: 2 } } })]],
    ["pi", () => createPiNormalizer({ invokeId: "i1" }), [...piOpen,
      { type: "message_update", message: piMessage(piCall), assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: piMessage(piCall) } },
      { type: "message_update", message: piMessage(piCall), assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: '{"n":', partial: piMessage(piCall) } }], piEnd(piCall, "length")],
  ];
  it.each(cases)("%s: the call has no result, its input comes before the message ends if at all, and a cut stream assembles nothing", (_name, make, start, end) => {
    const events = drive(make(), [...start, ...end]) as unknown as Raw[];
    expect(events.filter((one) => one["type"] === "tool.start")).toHaveLength(1);
    expect(events.filter((one) => one["type"] === "tool.args.delta").length).toBeGreaterThan(0);
    expect(events.filter((one) => one["type"] === "tool.done")).toEqual([]);
    const closes = events.findIndex((one) => one["type"] === "message.end");
    expect(closes).toBeGreaterThan(0);
    expect(events.slice(closes).filter((one) => one["type"] === "tool.args.assembled")).toEqual([]);
    const cut = make();
    for (const one of start) cut.push(one as never);
    expect(cut.flush().filter((one) => one.type === "tool.args.assembled")).toEqual([]);
  });
});

describe("§10.102: a tool call not run because its reply was cut", () => {
  it("vercel: a whole call beside a length reason, and no result of the framework: no tool.done", () => {
    const call = { type: "tool-call", toolCallId: "c1", toolName: "f", input: { n: 1 } };
    const events = drive(createVercelNormalizer({ invokeId: "i1" }), [{ type: "start" }, { type: "start-step", request: {}, warnings: [] }, call, ...vercelEnd("length")]);
    expect(events.filter((one) => one.type === "tool.start")).toHaveLength(1);
    expect(events.filter((one) => one.type === "tool.done")).toEqual([]);
  });
  it("claude: the framework's own error result for the call is an error and not a refusal", () => {
    const back = claude("user", { message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", is_error: true, content: "The arguments could not be read." }] } });
    const events = drive(createClaudeNormalizer({ invokeId: "i1" }), [answer("m1", [{ type: "tool_use", id: "c1", name: "f", input: {} }], "max_tokens"), back, answer("m2", [{ type: "text", text: "a" }], "end_turn"), result("end_turn")]) as unknown as Raw[];
    expect(events.filter((one) => one["type"] === "tool.done").map((one) => [one["toolCallId"], one["outcome"]])).toEqual([["c1", "error"]]);
  });
});

describe("§10.104: what a reducer does while a part of its condition is set", () => {
  const usage = { inputTokens: 1, outputTokens: 1 };
  it("(a) the state part alone: messages go on, a state change waits, a snapshot ends it", () => {
    const reader = new Reader().give(turn(0), state(1, { a: 1 }));
    for (const one of [failing(2), message(3), delta(4, { a: 2 }), { type: "message.end", seq: 5, id: "m", usage }, closed(6, { usage })]) expect(reader.give(one).waits).toEqual([false, true]);
    expect([reader.fold.messages.length, (reader.fold.turns[0]?.["outcome"] as Raw)["type"], reader.fold.state]).toEqual([1, "success", { a: 1 }]);
    expect([reader.give(state(7, { a: 2 })).waits, reader.fold.state]).toEqual([[false, false], { a: 2 }]);
    const start = (): Reader => new Reader().give(turn(0), state(1, { a: 1 }));
    expect(start().give(failing(2), messages(3)).waits).toEqual([false, true]);
    expect(start().give(failing(2), message(4)).waits).toEqual([true, true]);
    const twice = start().give(message(2), failing(3), message(4));
    expect([twice.waits, twice.give(state(5, {})).waits, twice.give(messages(6)).waits]).toEqual([[true, true], [true, false], [false, false]]);
  });
  it.each([["whose body fails the schema", (seq: number) => messages(seq, "x"), (seq: number) => ({ ...state(seq, {}), turnId: 7 })],
    ["nested past the bound", (seq: number) => messages(seq, [{ id: "z", role: "user", content: [], metadata: { k: deep() } }]), (seq: number) => state(seq, deep())]] as [string, (seq: number) => Raw, (seq: number) => Raw][])("(b) a snapshot %s keeps its number", (_name, badMessages, badState) => {
    const first = new Reader().give(turn(0), state(1, { a: 1 }), badMessages(2), badMessages(3), messages(4));
    expect([first.waits, first.fold.state, first.give(message(5)).fold.messages.length]).toEqual([[false, false], { a: 1 }, 1]);
    const second = new Reader().give(turn(0), badMessages(1), badMessages(2), messages(2, [{ id: "z", role: "user", content: [] }]));
    expect([second.waits[0], second.fold.messages]).toEqual([true, []]);
    const third = new Reader().give(turn(0), state(1, { a: 1 }), failing(2), badState(3), state(4, { a: 2 }));
    expect([third.waits, third.fold.state]).toEqual([[false, false], { a: 2 }]);
  });
  it("(c) the caller can tell which part is set", () => {
    const reader = new Reader().give(turn(0), state(1, { a: 1 }), message(3));
    expect([reader.waits, reader.give(messages(4)).waits, reader.give(state(5, {})).waits]).toEqual([[true, true], [false, true], [false, false]]);
  });
  it("(d) a sign that arrives on the stream sets nothing", () => {
    for (const ignoredType of ["messages.snapshot", "state.snapshot"]) {
      const reader = new Reader().give(turn(0), { type: "ext.agjson.ignored", seq: 1, ignoredType }, message(2));
      expect([reader.waits, reader.fold.messages.length]).toEqual([[false, false], 1]);
    }
  });
});

describe("§10.105: what a fold holds of a framework's own values", () => {
  it("(a) no ext event of a recording folds", () => {
    const root = new URL("../corpus/", import.meta.url);
    const held = new Map<string, number>();
    const fold = (events: AgEvent[], reducer = new Reducer()): unknown => (events.forEach((one) => reducer.push(one)), [reducer.result(), reducer.needsResync]);
    const isExt = (one: AgEvent): boolean => one.type.startsWith("ext.") && one.type !== "ext.agjson.ignored";
    for (const dir of readdirSync(root, { withFileTypes: true }).filter((one) => one.isDirectory())) for (const name of ["claude", "openai", "adk", "vercel", "pi"]) {
      const file = new URL(`${dir.name}/${name}.agjson.json`, root);
      if (!existsSync(file)) continue;
      const events = JSON.parse(readFileSync(file, "utf8")) as AgEvent[];
      if (!events.some((one) => isExt(one) && Object.keys(one).length > 2)) continue;
      held.set(name, (held.get(name) ?? 0) + 1);
      expect(fold(events.map((one) => (isExt(one) ? ({ type: one.type, seq: one.seq } as AgEvent) : one))), `${dir.name}/${name}`).toEqual(fold(events));
    }
    // No recording of ADK holds one.
    expect([...held.keys()].sort()).toEqual(["claude", "openai", "pi", "vercel"]);
  });
  it("(b) a late value goes to its message, and is kept in storage", () => {
    const run = [turn(0), message(1), { type: "text.start", seq: 2, id: "b", messageId: "m" }, { type: "text.end", seq: 3, id: "b" }, { type: "message.end", seq: 4, id: "m" }, closed(5)];
    const late = (messageId: string): Raw => ({ type: "message.metadata", seq: 6, messageId, metadata: { "zz/leaf": "LEAF" } });
    const reader = new Reader().give(...run, late("m"));
    expect([reader.waits, reader.fold.messages[0]?.metadata]).toEqual([[false, false], { "zz/leaf": "LEAF" }]);
    expect(JSON.stringify(readStoredAgMessage(JSON.parse(JSON.stringify(reader.fold.messages[0]))))).toContain('"zz/leaf":"LEAF"');
    const nobody = new Reader().give(...run, late("none"));
    expect([nobody.waits, nobody.fold]).toEqual([[false, false], new Reader().give(...run).fold]);
    const block = new Reader().give(...run, { type: "content.block", seq: 6, turnId: "t", messageId: "m", block: { type: "data", name: "n", data: "LEAF" } });
    expect([block.waits[0], JSON.stringify(block.fold).includes("LEAF")]).toEqual([true, false]);
  });
});
