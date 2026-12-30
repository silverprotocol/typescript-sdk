/** The question's id: the stream and the converter make it with one function. */
import { type AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { askIdFor, replyOf } from "./ask-id.js";
import { createOpenaiInput, createOpenaiNormalizer, type OpenaiNormalizerOptions } from "./index.js";

type Json = { [k: string]: JsonValue };
const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: Json): Json => ({ type: "run_item_stream_event", name, item: { type: "x", rawItem } });
const pay = (more: Json = {}): Json => ({ type: "function_call", id: "f", callId: "c", name: "pay", arguments: '{"to":"Ann"}', status: "completed", ...more });
const shell = (action: Json): Json => ({ type: "shell_call", id: "s", callId: "c", status: "completed", action });
const patch = (operation: Json): Json => ({ type: "apply_patch_call", id: "p", callId: "c", status: "completed", operation });
const click = (action: Json): Json => ({ type: "computer_call", id: "u", callId: "c", status: "completed", action });

/** What the stream asks for `rawItem` in the reply `reply`. */
function asked(rawItem: Json, reply = "resp_1", options: OpenaiNormalizerOptions = {}): { askId: string; events: AgEvent[] } {
  const n = createOpenaiNormalizer({ invokeId: "i", ...options });
  const events = [raw({ type: "response.created", response: { id: reply } }), raw({ type: "response.completed", response: { id: reply, status: "completed", output: [] } }), item("tool_called", rawItem), item("tool_approval_requested", rawItem)].flatMap((e) => n.push(e));
  const [ask] = events.flatMap((e) => (e.type === "hitl.ask" ? [String(e.askId)] : []));
  return { askId: ask ?? "", events };
}
/** What the converter lists for it, in a saved run that stopped at the reply `reply`. */
const listed = (rawItem: unknown, reply?: string, more: object = {}): string | undefined =>
  createOpenaiInput().openAsks({ _lastTurnResponse: { responseId: reply }, getInterruptions: () => [{ rawItem }], approve: () => undefined, reject: () => undefined, addInput: () => undefined, ...more } as never)[0]?.ask.askId;

describe("the id of a question", () => {
  it.each([["a function", pay()], ["a shell", shell({ commands: ["ls"], timeoutMs: 5 })], ["a patch", patch({ type: "delete_file", path: "a" })], ["a computer", click({ type: "click", x: 1, y: 2 })]])("is the same in the stream and in the converter: %s", (_, rawItem) => {
    const { askId } = asked(rawItem);
    expect(askId).toMatch(/^approval_c@[0-9a-f]{32}$/);
    expect(listed(rawItem, "resp_1")).toBe(askId);
    expect(listed(JSON.parse(JSON.stringify(rawItem)), "resp_1")).toBe(askId);
    expect(asked(rawItem, "resp_2").askId).not.toBe(askId);
  });

  it("is another one for another tool, action or argument", () => {
    const all = [pay(), pay({ callId: "d" }), pay({ name: "pay2" }), pay({ arguments: '{"to":"Bob"}' }), pay({ arguments: '{"to":["Ann"]}' }), shell({ commands: ["ls"] }), shell({ commands: ["rm"] }), shell({ commands: ["ls"], timeoutMs: 1 }), click({ type: "click", x: 1, y: 2 }), click({ type: "click", x: 1, y: 3 })];
    expect(new Set(all.map((one) => asked(one).askId)).size).toBe(all.length);
  });

  it("says nothing of a member that the client isn't sent, whatever the app has turned on", () => {
    const secret = (value: string): Json[] => [shell({ commands: ["ls"], zz_new: value }), patch({ type: "delete_file", path: "a", password: value }), click({ type: "wait", zz_new: value })];
    for (const [i, one] of secret("A").entries()) {
      const other = secret("B")[i]!;
      expect(asked(one).askId).toBe(asked(other).askId);
      expect(JSON.stringify(asked(one).events)).not.toMatch(/"A"/);
      // With the original, more goes out than the id is made from, and the converter needn't know of it.
      expect(asked(one, "resp_1", { carryOriginal: true }).askId).toBe(listed(one, "resp_1"));
    }
  });

  it("no option of the normalizer changes it", () => {
    const options: OpenaiNormalizerOptions[] = [{ carryOriginal: true }, { carryErrorText: true }, { carryCost: true }, { carryToolList: true }, { hostCompletion: true }, { agentName: "Z" }, { threadId: "t" }, { spares: 5 }, { grantModes: () => [{ id: "once" }] }];
    for (const rawItem of [pay(), shell({ commands: ["ls"], zz_new: 1 }), patch({ type: "delete_file", path: "a" })]) {
      const { askId } = asked(rawItem);
      for (const one of [...options, Object.assign({}, ...options) as OpenaiNormalizerOptions]) expect(asked(rawItem, "resp_1", { ...one, invokeId: "another" }).askId).toBe(askId);
    }
  });

  it("arguments count by their values as the event has them, to 900 levels", () => {
    const deep = (levels: number, bottom: number): Json => pay({ arguments: `${"[".repeat(levels)}${bottom}${"]".repeat(levels)}` });
    expect(asked(deep(900, 1)).askId).not.toBe(asked(deep(900, 2)).askId);
    expect(asked(deep(5000, 1)).askId).toBe(asked(deep(5000, 2)).askId);
    const id = (text: string) => asked(pay({ arguments: text })).askId;
    const same = id('{"a":1,"b":[2]}');
    // The last of two members with one name counts.
    for (const text of ['{ "b": [2.0], "a": 1 }', '{"a":3,"a":1,"b":[2]}']) expect([text, id(text)]).toEqual([text, same]);
    for (const text of ['{"a":1}', '{"a":1,"b":["2"]}', '{"a":1,"b":[2],"c":null}', '{"a":1,"b":', "a text", ""]) expect([text, id(text) === same]).toEqual([text, false]);
    expect(id("")).toBe(id("{}"));
    expect(id("no JSON")).not.toBe(id("no JSON either"));
  });

  it("without an id of the reply, only the action counts", () => {
    for (const none of [undefined, "", "FAKE_ID"]) expect(listed(pay(), none)).toBe(askIdFor("c", pay(), ""));
    expect(listed(pay({ arguments: "{}" }), "FAKE_ID")).not.toBe(listed(pay(), "FAKE_ID"));
  });

  it("a hosted MCP server's request keeps its own", () => {
    const request: Json = { type: "hosted_tool_call", id: "mcpr_1", name: "mcp_approval_request", status: "completed", providerData: { type: "mcp_approval_request", id: "mcpr_1", name: "pay", server_label: "s", arguments: "{}" } };
    expect([asked(request).askId, listed(request, "resp_1")]).toEqual(["approval_mcpr_1", "approval_mcpr_1"]);
  });

  it("takes a call id with the sign in it, and an object that is no plain JSON; nothing throws", () => {
    expect(asked(pay({ callId: "a@b" })).askId).toMatch(/^approval_a@b@[0-9a-f]{32}$/);
    expect(listed({ ...shell({ commands: ["ls"] }), action: { commands: ["ls"], maxOutputLength: undefined, zz: () => 1 } }, "resp_1")).toBe(asked(shell({ commands: ["ls"] })).askId);
    for (const odd of [{ type: "shell_call", callId: "c" }, { type: "apply_patch_call", callId: "c" }, { type: "computer_call", callId: "c" }, { type: "function_call", callId: "c" }, { callId: "c" }]) expect(listed(odd, "resp_1")).toMatch(/^approval_c@/);
  });
});

describe("a request inside an agent that is used as a tool", () => {
  const waits = (rawItem: Json, responseId: string, inner: Json = {}): string => JSON.stringify({ lastModelResponse: { responseId }, currentStep: { type: "next_step_interruption", data: { interruptions: [{ rawItem }] } }, pendingAgentToolRuns: inner });
  const state = (...runs: string[]): object => ({ _lastTurnResponse: { responseId: "outer" }, _pendingAgentToolRuns: new Map(runs.map((run, i) => [`k${i}`, run])) });

  it("has the reply of its own run, at any depth", () => {
    expect(replyOf(state(waits(pay(), "inner")), pay())).toBe("inner");
    expect(replyOf(state(waits(pay(), "middle", { k: waits(pay(), "deepest") })), pay())).toBe("deepest");
    expect(replyOf(state(waits(pay(), "one"), waits(pay({ callId: "d" }), "two")), pay({ callId: "d" }))).toBe("two");
  });
  it("control: one of the outer run has the outer reply, and what can't be read is passed over", () => {
    expect(replyOf(state(waits(pay(), "inner")), pay({ callId: "other" }))).toBe("outer");
    expect(replyOf(state("{", "null", "7", waits(pay(), "inner")), pay())).toBe("inner");
    expect(replyOf({}, pay())).toBeUndefined();
  });
});
