/**
 * What core keeps of each event is enough: after an event that breaks the normalizer, everything that
 * follows is the same as with the whole events kept. On every recording, broken at every place.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgEvent, JsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "@silverprotocol/openai-agents";

const kept = vi.hoisted(() => ({ whole: false, chars: 0, breakNow: false }));
vi.mock("@silverprotocol/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@silverprotocol/core")>();
  const withAtomicPush: typeof core.withAtomicPush = (createInner, opts = {}) =>
    core.withAtomicPush(
      (role) => {
        const inner = createInner(role);
        // The one event that throws, after the inner normalizer has read it: its state has to be rebuilt.
        return { push: (native) => { const out = inner.push(native); if (kept.breakNow) { kept.breakNow = false; throw new Error("broken"); } return out; }, flush: () => inner.flush() };
      },
      { ...opts, remember: (native) => { const less = kept.whole ? native : (opts.remember?.(native) ?? native); kept.chars += JSON.stringify(less).length; return less; } },
    );
  return { ...core, withAtomicPush };
});
afterEach(() => Object.assign(kept, { whole: false, chars: 0, breakNow: false }));

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILES = [
  ...readdirSync(join(ROOT, "corpus")).map((s) => join("corpus", s, "openai.native.json")),
  ...readdirSync(join(ROOT, "fixtures/openai-hosted")).filter((f) => f.endsWith("native.json")).map((f) => join("fixtures/openai-hosted", f)),
].filter((f) => existsSync(join(ROOT, f)));
const read = (file: string): JsonValue[] => JSON.parse(readFileSync(join(ROOT, file), "utf8")) as JsonValue[];

function eventsOf(natives: readonly JsonValue[], brokenAt: number, whole: boolean): AgEvent[] {
  Object.assign(kept, { whole, chars: 0, breakNow: false });
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const out = natives.flatMap((native, i) => {
    kept.breakNow = i === brokenAt;
    return n.push(native);
  });
  return [...out, ...n.flush()];
}

describe("what is kept of an event for a rebuild", () => {
  it.each(FILES)("%s: broken at any place, the rest is the same", (file) => {
    const natives = read(file);
    // Every place in a short one, and at most sixty in a long one.
    const step = Math.max(1, Math.ceil(natives.length / 60));
    for (let at = 0; at < natives.length; at += step) expect(eventsOf(natives, at, false), `at ${at}`).toEqual(eventsOf(natives, at, true));
  });

  it("a refusal in the app's own long words: broken at any place, the rest is the same, and it stays a refusal", () => {
    const why = "Not on a Friday, please ask again next week. ".repeat(12);
    const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
    const calls = ["a", "b"].map((id): JsonValue => ({ type: "function_call", id: `f${id}`, call_id: id, name: "t", arguments: "" }));
    const shell: JsonValue = { type: "shell_call", id: "sh", call_id: "s", status: "completed", action: { commands: ["ls"] } };
    const item = (name: string, rawItem: JsonValue): JsonValue => ({ type: "run_item_stream_event", name, item: { rawItem, output: why } });
    const natives: JsonValue[] = [
      raw({ type: "response.created", response: { id: "r" } }),
      ...calls.map((call) => raw({ type: "response.output_item.added", item: call })),
      raw({ type: "response.completed", response: { id: "r", status: "completed", output: [shell] } }),
      { type: "__host_denied__", toolCallId: "a" },
      { type: "__host_denied__", toolCallId: "s" },
      item("tool_called", { type: "shell_call", id: "sh", callId: "s", status: "completed", action: { commands: ["ls"] } }),
      item("tool_output", { type: "function_call_result", callId: "a", name: "t", status: "completed", output: { type: "text", text: why } }),
      item("tool_output", { type: "shell_call_output", callId: "s", output: [{ stdout: "", stderr: why, outcome: { type: "exit", exitCode: null } }] }),
      item("tool_output", { type: "function_call_result", callId: "b", name: "t", status: "completed", output: { type: "text", text: why } }),
      raw({ type: "response.created", response: { id: "r2" } }),
      raw({ type: "response.completed", response: { id: "r2", status: "completed", output: [] } }),
    ];
    for (let at = 0; at < natives.length; at++) expect(eventsOf(natives, at, false), `at ${at}`).toEqual(eventsOf(natives, at, true));
    // An event broken after the refusals: they had gone out whole, and the call that ran is still one.
    const done = eventsOf(natives, natives.length - 2, false).flatMap((e) => (e.type === "tool.done" ? [[e.toolCallId, e.outcome, JSON.stringify(e.content).includes(why)]] : []));
    expect(done).toEqual([["a", "denied", true], ["s", "denied", true], ["b", "ok", true]]);
  });

  it("the test's break is one: it leaves an error in the stream", () => {
    const natives = read(FILES[0]!);
    expect(eventsOf(natives, 3, false).some((e) => e.type === "error")).toBe(true);
  });

  it("a large result, and what the API repeats of the request, are not kept", () => {
    const big = "x".repeat(50_000);
    const response = { id: "r", model: "m", instructions: big, tools: [{ type: "function", description: big }], output: [] };
    const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
    const natives: JsonValue[] = [
      raw({ type: "response.created", response }),
      raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "t", arguments: "" } }),
      raw({ type: "response.completed", response: { ...response, status: "completed" } }),
      { type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "function_call_result", callId: "c", name: "t", status: "completed", output: { type: "text", text: big } }, output: big } },
    ];
    expect(JSON.stringify(eventsOf(natives, -1, false))).toContain(big);
    expect(kept.chars).toBeLessThan(2_000);
    eventsOf(natives, -1, true);
    expect(kept.chars).toBeGreaterThan(300_000);
  });
});

describe("a run too long to be rebuilt", () => {
  it.each([[0, 0], [undefined, 2], [5, 5]])("with `spares: %s` it survives %s events that can't be read", (spares, survived) => {
    const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
    const n = createOpenaiNormalizer({ invokeId: "i", ...(spares !== undefined ? { spares } : {}) });
    n.push(raw({ type: "response.created", response: { id: "r" } }));
    for (let i = 0; i < 7000; i++) n.push(raw({ type: "response.output_text.delta", item_id: "m", delta: "x" }));
    let breaks = 0;
    for (; breaks < 20; breaks++) {
      kept.breakNow = true;
      if (n.push(raw({ type: "response.output_text.delta", item_id: "m", delta: "y" })).some((e) => e.type === "turn.abort")) break;
    }
    expect(breaks).toBe(survived);
  });

  it("a value that is no such number is refused at once", () => {
    for (const spares of [-1, 17, 1.5]) expect(() => createOpenaiNormalizer({ spares })).toThrow("spares");
  });
});

describe("the ids of a long run", () => {
  const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  /** A round with thinking, a text, a function call, a built-in call and a hosted MCP approval. */
  const round = (k: number): JsonValue[] => {
    const search = { type: "web_search_call", id: `ws${k}`, status: "completed", action: { type: "search", query: "q" } };
    const asked = { type: "mcp_approval_request", id: `mcpr${k}`, name: "look", arguments: "{}", server_label: "s" };
    return [
      raw({ type: "response.created", response: { id: `r${k}` } }),
      raw({ type: "response.output_item.added", item: { type: "reasoning", id: `rs${k}`, summary: [] } }),
      raw({ type: "response.output_item.added", item: { type: "message", id: `m${k}`, phase: "final_answer" } }),
      raw({ type: "response.output_text.delta", item_id: `m${k}`, delta: "Hi" }),
      raw({ type: "response.output_item.added", item: { type: "function_call", id: `f${k}`, call_id: `c${k}`, name: "t", arguments: "" } }),
      raw({ type: "response.completed", response: { id: `r${k}`, status: "completed", output: [{ type: "reasoning", id: `rs${k}`, summary: [{ type: "summary_text", text: "s" }] }, search, asked] } }),
      { type: "run_item_stream_event", name: "tool_called", item: { rawItem: { type: "hosted_tool_call", id: `ws${k}`, name: "web_search_call", status: "completed", providerData: search } } },
      { type: "run_item_stream_event", name: "tool_called", item: { rawItem: { type: "hosted_tool_call", id: `mcpr${k}`, name: "mcp_approval_request", providerData: asked } } },
      { type: "run_item_stream_event", name: "tool_called", item: { rawItem: { type: "hosted_tool_call", name: "mcp_approval_response", providerData: { type: "mcp_approval_response", approval_request_id: `mcpr${k}`, approve: true } } } },
      { type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "function_call_result", callId: `c${k}`, name: "t", status: "completed", output: "R" } } },
    ];
  };

  /** The first id of each list that is as long as the run after 7,000 rounds, whoever made it. Core keeps blocks of 5,000. */
  function growing(roundOf: (k: number) => JsonValue[]): string[] {
    const seen = new Set<Set<unknown> | Map<unknown, unknown>>();
    const [add, set] = [Set.prototype.add, Map.prototype.set];
    vi.spyOn(Set.prototype, "add").mockImplementation(function (this: Set<unknown>, v) { return add.call(seen, this), add.call(this, v); });
    vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, k, v) { return add.call(seen, this), set.call(this, k, v); });
    try {
      const n = createOpenaiNormalizer({ invokeId: "i", spares: 0 });
      for (let k = 0; k < 7000; k++) for (const native of roundOf(k)) n.push(native);
    } finally {
      vi.restoreAllMocks();
    }
    return [...new Set([...seen].filter((one) => one.size > 6000).map((one) => String([...one.keys()][0])))].sort();
  }

  it("lists of ids stop growing; only the ids of calls stay until the end", () => {
    expect(growing(round)).toEqual(["c0", "mcpr0"]);
  });

  it("a round that is cut in the middle of a call's arguments leaves nothing but the call's id", () => {
    const cut = (k: number): JsonValue[] => [
      raw({ type: "response.created", response: { id: `r${k}` } }),
      raw({ type: "response.output_item.added", item: { type: "function_call", id: `f${k}`, call_id: `c${k}`, name: "t", arguments: "" } }),
      raw({ type: "response.function_call_arguments.delta", item_id: `f${k}`, delta: '{"a":' }),
      raw({ type: "response.failed", response: { id: `r${k}`, error: { code: "server_error", message: "x" } } }),
    ];
    expect(growing(cut)).toEqual(["c0"]);
  });

  it("an approval that is answered a second time, however late, changes nothing", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    for (let k = 0; k < 1200; k++) for (const native of round(k)) n.push(native);
    const [answer] = round(0).filter((e) => JSON.stringify(e).includes("mcp_approval_response"));
    expect(n.push(answer!).filter((e) => e.type === "tool.done")).toEqual([]);
  });

  it("an event that comes twice is still known in the rounds before", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    for (let k = 0; k < 900; k++) for (const native of round(k)) n.push(native);
    const again = round(100).filter((e) => JSON.stringify(e).includes("response.completed"));
    expect(again.flatMap((e) => n.push(e))).toEqual([]);
  });
});

describe("what is open when a turn ends", () => {
  /** The text blocks that began and did not end, at each end of a top-level turn. */
  function openAtEnds(events: readonly AgEvent[]): string[] {
    const open = new Map<string, string | undefined>(); // a call's arguments have no event that ends them
    const left: string[] = [];
    for (const e of events) {
      if (e.type === "text.start") open.set(`text ${e.id}`, e.turnId);
      if (e.type === "text.end") open.delete(`text ${e.id}`);
      if (e.type === "turn.done" || e.type === "turn.error" || e.type === "turn.abort") for (const [key, turnId] of open) if (turnId === e.turnId) left.push(key), open.delete(key);
    }
    return left;
  }

  it.each(FILES)("%s: no text block", (file) => {
    const natives = read(file);
    expect(openAtEnds(eventsOf(natives, -1, false))).toEqual([]);
  });

  it("control: a text without its end is found", () => {
    expect(openAtEnds([{ type: "text.start", id: "t", turnId: "a" }, { type: "turn.done", turnId: "a" }] as unknown as AgEvent[])).toEqual(["text t"]);
  });

  it("a run that is cut in the middle of a text, with a call begun, whatever ends it", () => {
    const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
    const begun = [
      raw({ type: "response.created", response: { id: "r" } }),
      raw({ type: "response.output_text.delta", item_id: "m", delta: "Hal" }),
      raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "t", arguments: "" } }),
      raw({ type: "response.function_call_arguments.delta", item_id: "f", delta: '{"a":' }),
    ];
    const ends: JsonValue[][] = [
      [],
      [{ type: "__host_cancelled__" }],
      [{ type: "__host_error__", code: "x", message: "y" }],
      [raw({ type: "response.failed", response: { id: "r", error: { code: "server_error", message: "x" } } })],
      [raw({ type: "response.incomplete", response: { id: "r", incomplete_details: { reason: "max_output_tokens" }, output: [] } })],
      [raw({ type: "response.incomplete", response: { id: "r", incomplete_details: { reason: "content_filter" }, output: [] } })],
    ];
    expect(ends.map((end) => openAtEnds(eventsOf([...begun, ...end], -1, false)))).toEqual(ends.map(() => []));
  });
});
