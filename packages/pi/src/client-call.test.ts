/** A call that the app's client runs: the app names it by its id, and the turn waits for the client's result without a question. */
import { describe, expect, it } from "vitest";
import { type AgEvent, AgEvent as Event, JSON_SAFE_MAX_DEPTH, openCalls, Reducer } from "@silverprotocol/core";
import { createPiInput, createPiNormalizer, PI_HOST_ASK, PI_HOST_ASK_END, PI_HOST_CANCELLED, PI_HOST_CLIENT_CALL, PI_HOST_DENIED, PI_HOST_ERROR, type PiNormalizerOptions } from "./index.js";

type Obj = { [k: string]: any };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const call = (id: string, args: unknown = {}): Obj => ({ type: "toolCall", id, name: "pick", arguments: args });
const reply = (content: Obj[], more: Obj = {}): Obj => ({ role: "assistant", content, api: "a", provider: "p", model: "m", usage, stopReason: "toolUse", timestamp: 1, ...more });
const says = (...calls: Obj[]): Obj[] => [{ type: "message_start", message: reply([]) }, { type: "message_end", message: reply(calls) }];
const starts = (id: string, args: unknown = {}): Obj => ({ type: "tool_execution_start", toolCallId: id, toolName: "pick", args });
const names = (id: unknown): Obj => ({ type: PI_HOST_CLIENT_CALL, toolCallId: id });
const asks = (id: string, more: Obj = {}): Obj => ({ type: PI_HOST_ASK, ask: { askId: `q-${id}`, kind: "approval", message: "ok?", toolCallId: id, ...more } });
const blocked = (id: string, terminate = true): Obj => ({ type: "tool_execution_end", toolCallId: id, toolName: "pick", isError: true, result: { content: [{ type: "text", text: "Your client has it" }], details: {}, ...(terminate ? { terminate: true } : {}) } });
const ran = (id: string): Obj => ({ type: "tool_execution_end", toolCallId: id, toolName: "pick", isError: false, durationMs: 1, result: { content: [{ type: "text", text: "r" }], details: {} } });
const OPEN = [{ type: "agent_start" }, { type: "turn_start" }];
const TURN_END = { type: "turn_end", message: reply([]), toolResults: [] };
const CLOSE = { type: "agent_end", messages: [] };
function run(natives: readonly Obj[], options: PiNormalizerOptions = {}, invokeId = "i", fold = new Reducer()) {
  const n = createPiNormalizer({ invokeId, threadId: "T", ...options });
  const out = [...natives.flatMap((e) => n.push(e)), ...n.flush()] as AgEvent[];
  for (const e of out) {
    expect(Event.safeParse(e).success, JSON.stringify(e)).toBe(true);
    fold.push(e);
  }
  expect(fold.needsResync).toBe(false);
  const all = out as unknown as Obj[];
  return {
    all,
    asked: all.filter((e) => e["type"] === "hitl.ask"),
    close: all.filter((e) => /^turn\.(?:done|error|abort)$/.test(e["type"])).at(-1)!,
    results: all.filter((e) => e["type"] === "tool.done").map((e) => [e["toolCallId"], e["outcome"]]),
    signs: all.filter((e) => e["type"] === "ext.silverprotocol.unparsed").map((e) => [e["reason"], e["name"]]),
    open: openCalls(fold.result()).map((one) => one.toolCallId),
  };
}
const one = (...between: Obj[]): Obj[] => [...OPEN, ...says(call("c1")), starts("c1"), ...between, blocked("c1"), TURN_END, CLOSE];
const LEFT = { type: "paused", asks: [], openCalls: [{ toolCallId: "c1" }] };

describe("a call that the app names as its client's", () => {
  it("is left to the client: the paused turn lists it, and nobody is asked", () => {
    const { asked, close, results, open, all } = run(one(names("c1")));
    expect([asked, close["outcome"], close["finishReason"], results, open]).toEqual([[], LEFT, "paused", [], ["c1"]]);
    expect(JSON.stringify(all)).not.toContain("Your client has it");
    expect(run(one(names("c1"), names("c1"))).close["outcome"]).toEqual(LEFT);
    expect(run([...OPEN, ...says(call("c1")), names("c1"), starts("c1"), blocked("c1"), TURN_END, CLOSE]).close["outcome"]).toEqual(LEFT); // before Pi's own start
  });
  it("CONTROL: without the report the run closes as before, asked or not", () => {
    expect(run(one()).close["outcome"]).toMatchObject({ type: "success" });
    const { asked, close } = run(one(asks("c1")));
    expect([asked.length, close["outcome"]]).toMatchObject([1, { type: "paused", asks: [{ askId: "q-c1" }] }]);
    expect(close["outcome"]).not.toHaveProperty("openCalls");
  });
  it("changes nothing for a call that isn't named, and the two wait together", () => {
    const both = (...reports: Obj[]): Obj[] => [...OPEN, ...says(call("c1"), call("c2"), call("c3")), starts("c1"), ...reports, starts("c2"), asks("c2"), starts("c3"), names("c3"), blocked("c3"), blocked("c2"), blocked("c1"), TURN_END, CLOSE];
    expect(run(both(names("c1"))).close["outcome"]).toMatchObject({ type: "paused", asks: [{ toolCallId: "c2" }], openCalls: [{ toolCallId: "c1" }, { toolCallId: "c3" }] });
    const without = (list: Obj[]): Obj[] => list.filter((e) => e["type"] !== "turn.done").map(({ seq: _, ...e }) => e);
    const named = run([...OPEN, ...says(call("c1"), call("c2")), starts("c1"), names("c1"), starts("c2"), asks("c2"), blocked("c2"), blocked("c1"), TURN_END, CLOSE]);
    const plain = run([...OPEN, ...says(call("c1"), call("c2")), starts("c1"), asks("c1"), starts("c2"), asks("c2"), blocked("c2"), blocked("c1"), TURN_END, CLOSE]);
    expect(without(named.all)).toEqual(without(plain.all).filter((e) => e["askId"] !== "q-c1"));
  });
  it("is named by the app's own question alone while that is open", () => {
    for (const more of [{}, { toolCallId: undefined, metadata: { requestCallId: "c1" } }]) {
      const { close } = run(one(names("c1"), asks("c1", { kind: "form", ...more })));
      expect(close["outcome"]["asks"]).toMatchObject([{ askId: "q-c1" }]);
      expect(close["outcome"]).not.toHaveProperty("openCalls");
    }
    expect(run(one(names("c1"), asks("c1"), { type: PI_HOST_ASK_END, askId: "q-c1" })).close["outcome"]).toEqual(LEFT);
  });
  it("isn't left to the client once it has a result, a no included", () => {
    const over = (end: Obj, ...before: Obj[]) => run([...OPEN, ...says(call("c1")), starts("c1"), names("c1"), ...before, end, TURN_END, CLOSE]);
    expect(over(ran("c1"))).toMatchObject({ results: [["c1", "ok"]], close: { outcome: { type: "success" } }, open: [] });
    expect(over(blocked("c1", false))).toMatchObject({ results: [["c1", "error"]], open: [] });
    expect(over(blocked("c1"), { type: PI_HOST_DENIED, toolCallId: "c1" })).toMatchObject({ results: [["c1", "denied"]], open: [] });
    // A queued message makes Pi go on: the model has read the block as the call's result.
    expect(run([...one(names("c1")).slice(0, -1), { type: "turn_start" }, ...says(), TURN_END, CLOSE])).toMatchObject({ results: [["c1", "error"]], open: [] });
  });
  it("only at a run's normal end", () => {
    const parked = one(names("c1")).slice(0, -1);
    const failed = reply([], { stopReason: "error", errorMessage: "x" });
    for (const [end, type] of [[[{ type: PI_HOST_CANCELLED }, CLOSE], "turn.abort"], [[{ type: PI_HOST_ERROR, message: "x" }], "turn.error"], [[{ type: "message_start", message: failed }, { type: "message_end", message: failed }, { type: "turn_end", message: failed, toolResults: [] }, CLOSE], "turn.error"], [[], "turn.abort"]] as [Obj[], string][]) {
      const { close, open, all } = run([...parked, ...end]);
      expect([close["type"], open]).toEqual([type, []]);
      expect(all.some((e) => e["outcome"]?.openCalls !== undefined)).toBe(false);
    }
    // Beside a question that waits: that one still does.
    const both = [...OPEN, ...says(call("c1"), call("c2")), starts("c1"), names("c1"), starts("c2"), asks("c2"), blocked("c1"), blocked("c2"), TURN_END];
    expect(run([...both, { type: PI_HOST_ERROR, message: "x" }])).toMatchObject({ results: [["c1", "error"]], open: [] });
    expect(run(both).signs).toContainEqual(["unplaced", "tool_execution_end"]); // a cut stream lands no result, and says so
    expect(run(both)).toMatchObject({ results: [], open: [], close: { outcome: { type: "paused", asks: [{ toolCallId: "c2" }] } } });
  });
  it("a report that can't be read, or that is for no open call, says so and changes nothing", () => {
    for (const id of [undefined, 7, null, { a: 1 }]) expect(run(one(names(id))).all.filter((e) => e["type"] === "error")).toMatchObject([{ code: "malformed_host_report" }]);
    for (const list of [one(names("c2")), one(names("pick")), [names("c1"), ...one()], [...OPEN, ...says(call("c1")), starts("c1"), ran("c1"), names("c1"), TURN_END, CLOSE], [...one(), names("c1")]]) {
      const { signs, asked, close, open } = run(list);
      expect(signs).toContainEqual(["unplaced", PI_HOST_CLIENT_CALL]);
      expect([asked, close["outcome"]["type"], open]).toEqual([[], "success", []]);
    }
  });
  const deep = (n: number): unknown => (n === 0 ? "x" : { a: deep(n - 1) });
  it("of which the events lack something stays a question, and says so in words of its own", () => {
    for (const args of [{ a: 5, deep: deep(JSON_SAFE_MAX_DEPTH) }, JSON.parse('{"a":5,"__proto__":{"b":1}}')]) {
      const list = (...between: Obj[]): Obj[] => [...OPEN, ...says(call("c1", args)), starts("c1", args), ...between, blocked("c1"), TURN_END, CLOSE];
      const { asked, close, open } = run(list(names("c1")));
      const message = "Not all details of this call can be shown, so it shouldn't run. Please say no.";
      expect(asked).toMatchObject([{ kind: "approval", toolCallId: "c1", message }]);
      expect(close["outcome"]).toMatchObject({ type: "paused", asks: [{ askId: asked[0]!["askId"], message }] });
      expect([close["outcome"]["openCalls"], open]).toEqual([undefined, []]);
      expect(Object.keys(close["outcome"]["asks"][0]).sort()).toEqual(["askId", "kind", "message", "toolCallId"]); // as the event has it
      expect(run(list(asks("c1"))).asked[0]!["message"]).toMatch(/^ok\?\n.*If you say yes, it runs with those too\.$/);
    }
  });
});

describe("the pause of such a call", () => {
  const input = createPiInput<{ type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }, Obj>();
  const held = (id: string, more: Obj = {}) => ({ toolCall: { type: "toolCall" as const, id, name: "pick", arguments: {} }, assistantMessage: reply([call(id)], more["at"] === undefined ? {} : { timestamp: more["at"] }), ...(more["askId"] === undefined ? {} : { askId: more["askId"] as string }), ...(more["runBy"] === undefined ? {} : { runBy: "client" as const }) });

  it("takes the client's result, which closes the call", () => {
    const fold = new Reducer();
    const { close } = run(one(names("c1")), {}, "i", fold);
    const pause = input.paused(close["outcome"], [held("c1", { runBy: 1 })]);
    expect(pause).toMatchObject([{ runBy: "client", ask: { kind: "approval", toolCallId: "c1" }, toolCall: { id: "c1" } }]);
    const { native, report } = input.answers(pause, [{ results: [{ toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "picked" }] }] }], { started: [] });
    expect(native.calls).toEqual([]);
    const next = native.prompt([]).flatMap((message) => [{ type: "message_start", message }, { type: "message_end", message }]);
    const after = run([...report, { type: "agent_start" }, { type: "turn_start" }, ...next, ...says(), TURN_END, CLOSE], {}, "j", fold);
    expect([after.results, after.open]).toEqual([[["c1", "ok"]], []]);
  });
  it("a yes for it is refused, and the client's no is a result", () => {
    const pause = input.paused(run(one(names("c1"))).close["outcome"], [held("c1", { runBy: 1 })]);
    expect(input.check(pause, [{ answers: [{ askId: pause[0]!.ask.askId, status: "resolved" }] }], { started: [] }).refused).toHaveLength(1);
    expect(input.answers(pause, [{ results: [{ toolCallId: "c1", outcome: "denied", content: [] }] }], { started: [] }).report).toEqual([{ type: PI_HOST_DENIED, toolCallId: "c1" }]);
  });
  it("keeps the order of the calls, and leaves out one that nothing waits for", () => {
    const outcome = { type: "paused" as const, asks: [{ askId: "q2", kind: "approval" as const, toolCallId: "c2" }, { askId: "made", kind: "approval" as const, toolCallId: "c4" }], openCalls: [{ toolCallId: "c1" }] };
    const pause = input.paused(outcome, [held("c1", { runBy: 1 }), held("c2", { askId: "q2" }), held("c3", { askId: "q3" }), held("c4", { runBy: 1 }), held("c5", { runBy: 1 }), held("c6")]);
    expect(pause.map((p) => [p.toolCall.id, p.ask.toolCallId, p.runBy])).toEqual([["c1", "c1", "client"], ["c2", "c2", undefined], ["c4", "c4", "client"]]);
    expect([pause[1]!.ask.askId, pause[2]!.ask.askId]).toEqual(["q2", "made"]);
    for (const other of [{ type: "success" as const }, null, { type: "paused" as const, asks: [] }]) expect(input.paused(other, [held("c1", { runBy: 1 })])).toEqual([]);
  });
  it("an id that came twice in one run: the later call is the one that waits", () => {
    const again = [...OPEN, ...says(call("c1")), starts("c1"), ran("c1"), TURN_END, { type: "turn_start" }, ...says(call("c1")), starts("c1"), names("c1"), blocked("c1"), TURN_END, CLOSE];
    const { close } = run(again);
    const wire = close["outcome"]["openCalls"][0]["toolCallId"] as string;
    expect(wire).not.toBe("c1");
    const pause = input.paused(close["outcome"], [held("c1", { runBy: 1, at: 1 }), held("c1", { runBy: 1, at: 2 })]);
    expect(pause.map((p) => [p.ask.toolCallId, p.assistantMessage["timestamp"]])).toEqual([[wire, 2]]);
  });
  it("one that can't be shown whole: the open question has the sentence for the client's call", () => {
    expect(input.openAsks(input.paused(run(one(names("c1"))).close["outcome"], [held("c1", { runBy: 1 })]))[0]!.ask).not.toHaveProperty("message"); // nothing is missing
    const call = { toolCall: { ...held("c1").toolCall, arguments: JSON.parse('{"__proto__":{"b":1}}') as Record<string, unknown> }, assistantMessage: {} };
    expect(input.openAsks([{ ...call, runBy: "client", ask: { askId: "q", kind: "approval" } }])[0]!.ask.message).toMatch(/Please say no\.$/);
    expect(input.openAsks([{ ...call, ask: { askId: "q", kind: "approval" } }])[0]!.ask.message).toMatch(/it runs with those too\.$/);
  });
});
