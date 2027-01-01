/** Pi says one failure in several events. A long text of it is read for keys once in a turn, and not at all where a fixed text takes its place. */
import { describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ count: 0 }));
vi.mock("@silverprotocol/core", async (original) => {
  const core = await original<typeof import("@silverprotocol/core")>();
  return { ...core, publicErrorText: (text: string) => (text.length > 1_000 && reads.count++, core.publicErrorText(text)) };
});
const { REQUEST_FAILED, TOOL_FAILED } = await import("@silverprotocol/core");
const { createPiNormalizer, PI_HOST_DENIED } = await import("./index.js");
type Options = Parameters<typeof createPiNormalizer>[0];

type Obj = { [k: string]: any };
const LONG = "It did not work. ".repeat(100);
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const reply = (content: Obj[], more: Obj = {}): Obj => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 1, ...more });
const call = (id: string): Obj => ({ type: "toolCall", id, name: "t", arguments: {} });
/** One turn in which each call ends with this result. */
function turn(result: Obj, ids = ["c1"], before: Obj[] = []): Obj[] {
  const m = reply(ids.map(call));
  const messages = ids.map((toolCallId) => ({ role: "toolResult", toolCallId, toolName: "t", content: structuredClone(result["content"]), details: {}, isError: true, ...(result["terminate"] === true ? {} : { durationMs: 1 }), timestamp: 1 }));
  const ended = ids.flatMap((toolCallId) => [{ type: "tool_execution_start", toolCallId, toolName: "t", args: {} }]).concat(ids.map((toolCallId) => ({ type: "tool_execution_end", toolCallId, toolName: "t", args: {}, isError: true, ...(result["terminate"] === true ? {} : { durationMs: 1 }), result: structuredClone(result) })));
  return [{ type: "turn_start" }, { type: "message_end", message: m }, ...before, ...ended, ...messages.flatMap((message) => [{ type: "message_start", message }, { type: "message_end", message }]), { type: "turn_end", message: m, toolResults: messages }];
}
function run(natives: Obj[], options: Options = {}): { read: number; out: Obj[] } {
  reads.count = 0;
  const n = createPiNormalizer({ invokeId: "i", ...options });
  const out = [{ type: "agent_start" }, ...natives, { type: "agent_end", messages: [] }].flatMap((e) => n.push(structuredClone(e))).concat(n.flush()) as Obj[];
  return { read: reads.count, out };
}
const results = (out: Obj[]): string[] => out.flatMap((e) => (e["type"] === "tool.done" ? [e["content"][0]?.text] : []));
const content = [{ type: "text", text: LONG }];

describe("the readings of a long text of a failure", () => {
  it("none where the fixed text goes out", () => {
    expect(run(turn({ content, details: {} }))).toMatchObject({ read: 0 });
    expect(results(run(turn({ content, details: {} })).out)).toEqual([TOOL_FAILED]);
    expect(run(turn({ content, details: {} }, ["c1", "c1"]))).toMatchObject({ read: 0 }); // two calls with one id
    const failed = reply([], { stopReason: "error", errorMessage: LONG });
    const { read, out } = run([{ type: "turn_start" }, { type: "message_start", message: failed }, { type: "message_end", message: failed }, { type: "turn_end", message: failed, toolResults: [] }]);
    expect([read, out.at(-1)!["message"]]).toEqual([0, REQUEST_FAILED]);
  });
  it("one where it goes out itself", () => {
    const own = { content, details: {}, isError: true };
    expect(run(turn(own))).toMatchObject({ read: 1 });
    expect(results(run(turn(own)).out)).toEqual([LONG]);
    expect(run(turn({ ...own, content: [{ type: "text", text: "no" }], structuredContent: { log: LONG } }))).toMatchObject({ read: 1 });
    expect(run(turn({ content, details: {} }), { carryErrorText: true })).toMatchObject({ read: 1 });
    const refused = run(turn({ content, details: {}, terminate: true }, ["c1"], [{ type: PI_HOST_DENIED, toolCallId: "c1" }]));
    expect([refused.read, results(refused.out)]).toEqual([1, [LONG]]);
    const failed = reply([], { stopReason: "error", errorMessage: LONG });
    expect(run([{ type: "turn_start" }, { type: "message_start", message: failed }, { type: "message_end", message: failed }, { type: "turn_end", message: failed, toolResults: [] }], { carryErrorText: true })).toMatchObject({ read: 1 });
  });
  it("one in each turn: nothing of it is kept longer", () => {
    expect(run([...turn({ content, details: {}, isError: true }), ...turn({ content, details: {}, isError: true }, ["c2"])])).toMatchObject({ read: 2 });
  });
  it("gives every event a copy of its own", () => {
    const structuredContent = { log: LONG, more: { a: 1 } };
    const n = createPiNormalizer({ invokeId: "i" });
    const out: Obj[] = [];
    for (const e of [{ type: "agent_start" }, ...turn({ content, details: {}, isError: true, structuredContent }, ["c1", "c2"])]) for (const one of n.push(e) as Obj[]) {
      if (one["type"] === "tool.done") one["structuredContent"].more.a = 2; // an app changes what it got
      out.push(one);
    }
    n.flush();
    expect(out.filter((e) => e["type"] === "tool.done")).toHaveLength(2);
    expect(structuredContent.more.a).toBe(1);
    const seen: number[] = [];
    const again = createPiNormalizer({ invokeId: "i" });
    for (const e of [{ type: "agent_start" }, ...turn({ content, details: {}, isError: true, structuredContent }, ["c1", "c2"])]) for (const one of again.push(e) as Obj[]) if (one["type"] === "tool.done") seen.push(one["structuredContent"].more.a++);
    expect(seen).toEqual([1, 1]);
  });
});
