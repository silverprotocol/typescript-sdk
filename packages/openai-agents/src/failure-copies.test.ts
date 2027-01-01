/** A failure's text goes out without known forms of keys. A copy of it, in what is only passed on, loses them too. */
import { type AgEvent, type JsonValue } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { CleanedTexts, failureText, withoutCopies } from "./failure-copies.js";
import { createOpenaiNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const KEY = `sk-proj-${"a1B2c3D4".repeat(6)}`;
const WORDS = `The bill can't be read with ${KEY}.`;
const LEFT = "The bill can't be read with [removed].";
const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const reply = (id: string, ...output: Json[]): Json[] => [raw({ type: "response.created", response: { id } }), raw({ type: "response.completed", response: { id, status: "completed", output } })];
const item = (name: string, rawItem: Json, more: Json = {}): Json => ({ type: "run_item_stream_event", name, item: { type: "x", rawItem, ...more } });
const call: Json = { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "{}", status: "completed" };
const result = (more: Json = {}, own: Json = {}): Json => item("tool_output", { type: "function_call_result", callId: "c", name: "pay", status: "completed", output: "ok", ...own }, { output: "ok", executionStatus: "executed", ...more });
const passedOn = result({ customData: { _meta: { a: [{ b: WORDS }], own: `mine: ${KEY}` } } }, { caller: { type: "program", callerId: WORDS } });
const run = (...natives: unknown[]): AgEvent[] => {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  return [...natives.flatMap((one) => n.push(one as JsonValue)), ...n.flush()];
};
const done = (events: AgEvent[]) => events.filter((e) => e.type === "tool.done").at(-1);

const FAILURES: [string, unknown[]][] = [
  ["a reply that failed", [raw({ type: "response.created", response: { id: "r1" } }), raw({ type: "response.failed", response: { id: "r1", status: "failed", error: { code: "x", message: WORDS } } })]],
  ["an error event of the stream", [raw({ type: "error", message: WORDS, code: "x" })]],
  ["a hosted call", [...reply("r1"), item("tool_called", { type: "hosted_tool_call", id: "h", name: "mcp_call", status: "completed", providerData: { type: "mcp_call", id: "h", server_label: "s", name: "look", error: { type: "http_error", message: WORDS } } })]],
  ["a patch tool that threw", [...reply("r1"), item("tool_output", { type: "apply_patch_call_output", callId: "p", status: "failed", output: WORDS })]],
];

describe.each(FAILURES)("the text of %s", (_, failure) => {
  it("has lost its key, and so has a copy in what is passed on; everything else there is as it came", () => {
    const events = run(...failure, ...reply("r2", call), passedOn);
    expect(JSON.stringify(events)).toContain(LEFT);
    expect(done(events)).toMatchObject({ _meta: { a: [{ b: LEFT }], own: `mine: ${KEY}` }, providerMetadata: { caller: { type: "program", callerId: LEFT } } });
  });
});

describe("what is no copy", () => {
  it("control: without a failure, what a tool or the app gave goes out as it came", () => {
    expect(done(run(...reply("r2", call), passedOn))).toMatchObject({ _meta: { a: [{ b: WORDS }], own: `mine: ${KEY}` }, providerMetadata: { caller: { callerId: WORDS } } });
  });
  it("a tool's own result, and another run", () => {
    const [failure] = FAILURES.map(([, natives]) => natives);
    expect(done(run(...failure!, ...reply("r2", call), result({}, { output: WORDS })))).toMatchObject({ content: [{ type: "text", text: WORDS }] });
    expect(done(run(...reply("r2", call), passedOn))).toMatchObject({ _meta: { a: [{ b: WORDS }] } });
  });
  it("a failure that had nothing to lose changes nothing", () => {
    const kept = new CleanedTexts();
    expect(kept.during(() => failureText("two words"))).toBe("two words");
    expect(kept.size).toBe(0);
  });
  it("an event without one is the same object, and the oldest of very many are forgotten", () => {
    const kept = new CleanedTexts();
    for (let i = 0; i < 1200; i++) kept.note(`${i} ${WORDS}`, `${i} ${LEFT}`);
    expect([kept.size, kept.of(`0 ${WORDS}`), kept.of(`1199 ${WORDS}`)]).toEqual([1000, undefined, `1199 ${LEFT}`]);
    const event: AgEvent = { type: "tool.done", seq: 0, toolCallId: "c", content: [], outcome: "ok", _meta: { a: 1 } };
    expect(withoutCopies(event, kept)).toBe(event);
  });
});
