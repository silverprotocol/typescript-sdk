// A question for an approval, and the card of its call: what a yes lets run has to stand there.
import { describe, expect, it } from "vitest";
import { AgPausedAsk, type JsonValue, NOT_ALL_SHOWN, NOT_ALL_SHOWN_TO_CLIENT } from "@silverprotocol/core";
import { createOpenaiNormalizer, OPENAI_HOST_ASK, OPENAI_HOST_CLIENT_CALL, OPENAI_HOST_COMPLETE } from "./index.js";

/** What the turn's paused close names. */
function readClose(outcome: unknown): { asks: AgPausedAsk[]; openCalls?: unknown } {
  const asks: unknown = typeof outcome === "object" && outcome !== null ? Reflect.get(outcome, "asks") : undefined;
  const openCalls: unknown = typeof outcome === "object" && outcome !== null ? Reflect.get(outcome, "openCalls") : undefined;
  return { asks: Array.isArray(asks) ? asks.map((one) => AgPausedAsk.parse(one)) : [], ...(openCalls !== undefined ? { openCalls } : {}) };
}
type Item = { readonly [k: string]: JsonValue };
const raw = (event: object) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: Item) => ({ type: "run_item_stream_event", name, item: { type: "x", rawItem } });
const call = (args: string): Item => ({ type: "function_call", id: "f", callId: "c", name: "pay", arguments: args, status: "completed" });
const streamed = (args: string) => {
  const one = { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: args, status: "completed" };
  const reply = { id: "r", object: "response", created_at: 1, model: "m" };
  return [
    raw({ type: "response.created", response: { ...reply, status: "in_progress", output: [] } }),
    raw({ type: "response.output_item.added", output_index: 0, item: { ...one, arguments: "" } }),
    raw({ type: "response.function_call_arguments.done", output_index: 0, item_id: "f", arguments: args }),
    raw({ type: "response.output_item.done", output_index: 0, item: one }),
    raw({ type: "response.completed", response: { ...reply, status: "completed", output: [one] } }),
  ];
};
function ask(...natives: object[]) {
  const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
  const events = [...natives, { type: OPENAI_HOST_COMPLETE }].flatMap((e) => n.push(e as never)).concat(n.flush());
  const close = events.flatMap((e) => (e.type === "turn.done" ? [readClose(e.outcome)] : [])).at(-1);
  return { asks: events.flatMap((e) => (e.type === "hitl.ask" ? [e] : [])), close };
}
const asked = (card: string, request: string, ...first: object[]) => ask(...first, ...streamed(card), item("tool_called", call(card)), item("tool_approval_requested", call(request)));

describe("a question says so if the card has other arguments than the SDK asks about", () => {
  it.each([
    ["another value", '{"amount":1}', '{"amount":2}'],
    ["the same words of another type", '{"amount":1}', '{"amount":"1"}'],
    ["one more", '{"amount":1}', '{"amount":1,"to":"Ann"}'],
    ["one less", '{"amount":1,"to":"Ann"}', '{"amount":1}'],
    ["deep inside", '{"a":[{"b":1}]}', '{"a":[{"b":2}]}'],
  ])("%s", (_, card, request) => {
    const { asks, close } = asked(card, request);
    expect(asks).toMatchObject([{ kind: "approval", toolCallId: "c", message: NOT_ALL_SHOWN }]);
    expect(close).toMatchObject({ asks: [{ toolCallId: "c", message: NOT_ALL_SHOWN }] });
  });

  it.each([
    ["the same", '{"amount":1}', '{"amount":1}'],
    ["another order, and blanks", '{"amount":1,"to":{"a":1,"b":2}}', ' { "to": {"b":2, "a":1}, "amount": 1.0 } '],
    ["none", "", "{}"],
  ])("CONTROL: %s", (_, card, request) => {
    const { asks, close } = asked(card, request);
    expect(asks).toHaveLength(1);
    expect(asks[0]).not.toHaveProperty("message");
    expect(close?.asks[0]).not.toHaveProperty("message");
  });

  it("also after more than a thousand later calls", () => {
    const wire = (k: number) => ({ type: "function_call", id: `f${k}`, call_id: `c${k}`, name: "pay", arguments: "{}", status: "completed" });
    const later = Array.from({ length: 1100 }, (_, k) => [raw({ type: "response.output_item.added", output_index: k + 1, item: { ...wire(k), arguments: "" } }), raw({ type: "response.function_call_arguments.done", output_index: k + 1, item_id: `f${k}`, arguments: "{}" })]).flat();
    const stream = streamed('{"amount":1}');
    const messages = (request: string) => ask(...stream.slice(0, 3), ...later, ...stream.slice(3), item("tool_called", call('{"amount":1}')), item("tool_approval_requested", call(request))).asks.map(({ message }) => message);
    expect(messages('{"amount":2}')).toEqual([NOT_ALL_SHOWN]);
    expect(messages('{"amount":1}')).toEqual([undefined]);
  });

  it("a call of the app's client becomes a question then, with the words for it", () => {
    const named = { type: OPENAI_HOST_CLIENT_CALL, toolCallId: "c" };
    expect(asked('{"amount":1}', '{"amount":1}', named)).toMatchObject({ asks: [], close: { openCalls: [{ toolCallId: "c" }] } });
    const { asks, close } = asked('{"amount":1}', '{"amount":2}', named);
    expect(asks).toMatchObject([{ message: NOT_ALL_SHOWN_TO_CLIENT }]);
    expect(close).not.toHaveProperty("openCalls");
  });

  it("the app's own question, asked before, has it in the turn's close", () => {
    const own = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval", toolCallId: "c", message: "Pay?" } };
    const { close } = ask(...streamed('{"amount":1}'), item("tool_called", call('{"amount":1}')), own, item("tool_approval_requested", call('{"amount":2}')));
    expect(close?.asks.find((one) => one.askId === "q")).toMatchObject({ message: `Pay?\n${NOT_ALL_SHOWN}` });
  });

  it("the tools of OpenAI: a shell, a patch, a computer and a hosted server", () => {
    const kinds: [string, (word: string) => Item][] = [
      ["shell", (word) => ({ type: "shell_call", id: "s", callId: "c", status: "completed", action: { commands: [word] } })],
      ["patch", (word) => ({ type: "apply_patch_call", id: "p", callId: "c", status: "completed", operation: { type: "delete_file", path: word } })],
      ["computer", (word) => ({ type: "computer_call", id: "k", callId: "c", status: "completed", action: { type: "type", text: word } })],
      ["hosted", (word) => ({ type: "hosted_tool_call", id: "c", name: "mcp_approval_request", status: "in_progress", arguments: JSON.stringify({ word }), providerData: { type: "mcp_approval_request", id: "c", name: "send", server_label: "s", arguments: JSON.stringify({ word }) } })],
    ];
    for (const [kind, of] of kinds) {
      const messages = (request: Item) => ask(item("tool_called", of("a")), item("tool_approval_requested", request)).asks.map((one) => one.message);
      expect([kind, messages(of("a"))]).toEqual([kind, [undefined]]);
      expect([kind, messages(of("b"))]).toEqual([kind, [NOT_ALL_SHOWN]]);
    }
    const warned = { ...kinds[2]![1]("b"), providerData: { pending_safety_checks: [{ id: "x", message: "Look twice." }] } };
    expect(ask(item("tool_called", kinds[2]![1]("a")), item("tool_approval_requested", warned)).asks).toMatchObject([{ message: `OpenAI warns about this action:\nLook twice.\n${NOT_ALL_SHOWN}` }]);
  });
});
