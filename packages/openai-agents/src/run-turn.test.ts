/** One run is one turn: what looks like the last reply, the sum of the replies, and what is open when a turn closes. */
import { describe, expect, it } from "vitest";
import { type AgEvent, type JsonValue, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer, type OpenaiNormalizerOptions } from "./index.js";
import { looksLast } from "./run-turn.js";

const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: JsonValue): JsonValue => ({ type: "run_item_stream_event", name, item: { rawItem } });
const created = (id: string): JsonValue => raw({ type: "response.created", response: { id } });
const ended = (id: string, more: { [k: string]: JsonValue } = {}): JsonValue => raw({ type: "response.completed", response: { id, status: "completed", output: [], ...more } });
const usage = (input_tokens: number): { [k: string]: JsonValue } => ({ usage: { input_tokens, output_tokens: 1, total_tokens: input_tokens + 1 } });
const says = (text: string, more: { [k: string]: JsonValue } = {}): JsonValue => ({ type: "message", id: `m_${text}`, role: "assistant", content: [{ type: "output_text", text }], ...more });
const answer = (id: string, text: string, more: { [k: string]: JsonValue } = {}): JsonValue[] => [created(id), raw({ type: "response.output_text.delta", item_id: `m_${text}`, delta: text }), ended(id, { output: [says(text)], ...more })];
const asks = (id: string, call: string): JsonValue[] => [created(id), raw({ type: "response.output_item.added", item: { type: "function_call", id: `f_${call}`, call_id: call, name: "look", arguments: "" } })];
const result = (callId: string): JsonValue => item("tool_output", { type: "function_call_result", callId, name: "look", status: "completed", output: "R" });
const COMPLETE: JsonValue = { type: "__host_complete__" };

function run(natives: JsonValue[], options: OpenaiNormalizerOptions = {}) {
  const n = createOpenaiNormalizer({ invokeId: "i", ...options });
  const events: AgEvent[] = [...natives.flatMap((native) => n.push(native)), ...n.flush()];
  const reducer = new Reducer();
  for (const event of events) reducer.push(event);
  expect(reducer.needsResync).toBe(false);
  return { events, turns: reducer.result().turns, texts: reducer.result().messages.flatMap((m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : []))) };
}

describe("what looks like the last reply", () => {
  const shell = { type: "shell_call", id: "s", call_id: "c" };
  const search = (execution: string) => ({ type: "tool_search_call", id: "t", call_id: "c", execution });
  it.each<[string, JsonValue[], boolean]>([
    ["a text", [says("Hi")], true],
    ["a text after a search that the provider ran", [{ type: "web_search_call", id: "w" }, says("Hi")], true],
    ["a refusal alone", [says("", { content: [{ type: "refusal", refusal: "No." }] })], false],
    ["a text and a refusal in one message", [says("", { content: [{ type: "refusal", refusal: "No." }, { type: "output_text", text: "Hi" }] })], true],
    ["a text, then a refusal", [says("Hi"), says("", { content: [{ type: "refusal", refusal: "No." }] })], false],
    ["a phase that is null", [says("Hi", { phase: null })], true],
    ["an item that this package doesn't know", [{ type: "news", id: "n" }, says("Hi")], false],
    ["reasoning and a compaction after the text", [says("Hi"), { type: "reasoning", id: "r" }, { type: "compaction", id: "k" }], true],
    ["a commentary", [says("Hi", { phase: "commentary" })], false],
    ["an empty text", [says("")], false],
    ["a text, then a commentary", [says("Hi"), says("More", { phase: "commentary" })], false],
    ["a call that the SDK runs, beside a text", [says("Hi"), shell], false],
    ["a command in the provider's container", [{ ...shell, environment: { type: "container_reference" } }, says("Hi")], true],
    ["a command on the app's side", [{ ...shell, environment: { type: "local" } }, says("Hi")], false],
    ["a function call", [says("Hi"), { type: "function_call", id: "f" }], false],
    ["a computer call", [says("Hi"), { type: "computer_call", id: "f" }], false],
    ["a patch", [says("Hi"), { type: "apply_patch_call", id: "f" }], false],
    ["an approval request", [says("Hi"), { type: "mcp_approval_request", id: "a" }], false],
    ["a tool search that the app runs", [search("client"), says("Hi")], false],
    ["a tool search that the provider ran", [search("server"), says("Hi")], true],
    ["reasoning alone", [{ type: "reasoning", id: "r" }], false],
  ])("%s", (_, output, last) => {
    expect(looksLast(output, (item) => (item as { type: string }).type !== "news")).toBe(last);
  });

  it("a reply whose end lists nothing", () => {
    for (const output of [undefined, null, [], "x", [null]]) expect(looksLast(output, () => true)).toBe(false);
  });
});

describe("the turn of a run", () => {
  it("has the sum of its replies' usage, and the last one's finish reason", () => {
    const first = [...asks("a", "c"), ended("a", { ...usage(10), incomplete_details: { reason: "odd" } }), result("c")];
    expect(run([...first, ...answer("b", "Hi", usage(5))]).turns).toMatchObject([{ turnId: "turn_a", finishReason: "stop", usage: { inputTokens: 15, outputTokens: 2, totalTokens: 17 } }]);
  });

  it("has no usage when one of its replies reported none", () => {
    for (const [x, y] of [[usage(10), {}], [{}, usage(5)]] as const) expect(run([...asks("a", "c"), ended("a", x), result("c"), ...answer("b", "Hi", y)]).turns[0]).not.toHaveProperty("usage");
  });

  it("that fails in the middle of a reply has no sum: that reply's part is not known", () => {
    const { turns } = run([...asks("a", "c"), ended("a", usage(10)), result("c"), created("b"), { type: "__host_error__", code: "x", message: "m" }]);
    expect(turns).toMatchObject([{ outcome: { type: "error" } }]);
    expect(turns[0]).not.toHaveProperty("usage");
  });

  describe("that the app closes with an error and a usage of its own", () => {
    const failed = (own: { [k: string]: JsonValue }) => ({ type: "__host_error__", code: "x", message: "m", usage: { cumulative: false, ...own } });
    const own = { inputTokens: 5, outputTokens: 5, totalTokens: 10 };
    const ends = (...natives: Parameters<typeof run>[0]) => run(natives).turns[0]!.usage;
    const two = (x: { [k: string]: JsonValue }, y: { [k: string]: JsonValue }) => [...asks("a", "c"), ended("a", x), result("c"), ...asks("b", "d"), ended("b", y), result("d")];

    it("has the sum of its replies and of the report", () => {
      expect(ends(...two(usage(10), usage(3)), failed(own))).toEqual({ cumulative: false, inputTokens: 18, outputTokens: 7, totalTokens: 25 });
      expect(ends(created("a"), failed(own))).toEqual({ cumulative: false, ...own });
    });
    it("counts a reply that broke off as the report's", () => {
      expect(ends(...asks("a", "c"), ended("a", usage(10)), result("c"), created("b"), failed(own))).toEqual({ cumulative: false, inputTokens: 15, outputTokens: 6, totalTokens: 21 });
      for (const [told, sum] of [[{ costUsd: 1 }, undefined], [{ outputTokens: 5 }, { cumulative: false, outputTokens: 6 }]] as const) expect(ends(...asks("a", "c"), ended("a", usage(10)), result("c"), created("b"), failed(told))).toEqual(sum);
    });
    it("has no count that a finished reply lacks", () => {
      expect(ends(...two(usage(10), {}), failed(own))).toBeUndefined();
      expect(ends(...two({}, usage(10)), failed(own))).toBeUndefined();
      expect(ends(...two(usage(10), { usage: { input_tokens: 1, total_tokens: 1 } }), failed(own))).toEqual({ cumulative: false, inputTokens: 16, totalTokens: 22 });
      expect(ends(...two(usage(10), usage(3)), failed({ ...own, cacheReadTokens: 2, costUsd: 1 }))).toEqual({ cumulative: false, inputTokens: 18, outputTokens: 7, totalTokens: 25 });
    });
    it("keeps a count that the report lacks, but no total", () => {
      expect(ends(...two(usage(10), usage(3)), failed({ outputTokens: 5 }))).toEqual({ cumulative: false, inputTokens: 13, outputTokens: 7 });
    });
  });

  it("begins its sum anew when a second turn opens", () => {
    // The second answer comes after a guess that was wrong.
    expect(run([...answer("a", "One", usage(10)), ...answer("b", "Two", usage(5))]).turns).toMatchObject([{ usage: { inputTokens: 10 } }, { usage: { inputTokens: 5 } }]);
  });

  it("that opens for an error alone has no usage, whatever the turn before it had", () => {
    const { turns } = run([...answer("a", "One", usage(10)), { type: "__host_error__", code: "x", message: "m" }]);
    expect(turns).toMatchObject([{ usage: { inputTokens: 10 } }, { outcome: { type: "error" } }]);
    expect(turns[1]).not.toHaveProperty("usage");
  });

  it("stays open for a question that the app reports, whatever it says of the end", () => {
    const ask = { type: "__host_ask__", ask: { askId: "approval_x", kind: "approval", toolCallId: "x" } };
    expect(run([...answer("a", "Hi"), ask, COMPLETE], { hostCompletion: true }).turns).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "approval_x" }] } }]);
  });

  it("keeps the app's word that came too early, until nothing is open", () => {
    const natives = [...asks("a", "c"), ended("a"), result("c"), ...answer("b", "Hi")];
    // In the last reply: before its text, and before its end.
    for (const i of [5, 6]) {
      const { turns, texts } = run([...natives.slice(0, i), { type: "__host_complete__", result: 1 }, ...natives.slice(i)], { hostCompletion: true });
      expect(turns).toMatchObject([{ outcome: { type: "success", result: 1 }, finishReason: "stop" }]);
      expect(texts).toEqual(["Hi"]);
    }
    // And before the result of a tool that ends the run.
    expect(run([...asks("a", "c"), ended("a"), COMPLETE, result("c")], { hostCompletion: true }).turns).toMatchObject([{ outcome: { type: "success" } }]);
  });

  it("closes on the app's word though a listed search never streamed its item, and not while a call has no result", () => {
    const listed = [created("a"), raw({ type: "response.output_text.delta", item_id: "m", delta: "Hi" }), ended("a", { output: [{ type: "web_search_call", id: "w" }, says("Hi")] })];
    expect(run([...listed, COMPLETE], { hostCompletion: true }).turns).toMatchObject([{ outcome: { type: "success" } }]);
    expect(run(listed, { hostCompletion: true }).turns).toMatchObject([{ outcome: { type: "aborted" } }]);
    expect(run([...asks("a", "c"), ended("a"), COMPLETE], { hostCompletion: true }).turns).toMatchObject([{ outcome: { type: "aborted" } }]);
  });

  it("ends every message before it closes, also for a reply that fails while an earlier call waits", () => {
    const { events, turns } = run([...asks("a", "c"), ended("a"), created("b"), raw({ type: "response.failed", response: { id: "b", error: { code: "server_error", message: "m" } } })]);
    const closed = events.findIndex((e) => e.type === "turn.error");
    expect(events.filter((e) => e.type === "message.end")).toHaveLength(2);
    expect(events.slice(closed).some((e) => e.type === "message.end")).toBe(false);
    expect(turns).toMatchObject([{ turnId: "turn_a", outcome: { type: "error" } }]);
  });

  it("is what an event about a later reply names", () => {
    const late = item("message_output_created", { type: "message", id: "m_x", role: "assistant", content: [{ type: "refusal", refusal: "No." }] });
    const { events } = run([...asks("a", "c"), ended("a"), result("c"), created("b"), ended("b"), late], { hostCompletion: true });
    expect(events.find((e) => e.type === "ext.openai.late-message")).toMatchObject({ text: "No.", forTurnId: "turn_a" });
  });
});

describe("a message without an id", () => {
  const own = (text: string): JsonValue => item("message_output_created", { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
  const refused = [created("a"), ended("a", { output: [{ type: "computer_call", id: "cu", call_id: "c" }] }), item("tool_called", { type: "computer_call", id: "cu", callId: "c", status: "completed", action: { type: "wait" } }), item("tool_output", { type: "computer_call_result", callId: "c", output: { type: "computer_screenshot", data: "data:image/png;base64,AA==", providerData: { approvalStatus: "rejected", message: "Not run." } } })];

  // A server that gives its messages no id gives their pieces none either.
  const nameless = (pieces: string[], more: { [k: string]: JsonValue } = {}): JsonValue[] => [
    created("a"),
    raw({ type: "response.output_item.added", output_index: 0, item: { type: "message", content: [], ...more } }),
    ...pieces.map((delta) => raw({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta })),
    ended("a", { output: [{ type: "message", content: [{ type: "output_text", text: pieces.join("") }], ...more }] }),
    own(pieces.join("")),
  ];

  it("streams its text as it comes, once and without an error", () => {
    const { events, texts, turns } = run(nameless(["Hi ", "there."]));
    expect(events.map((e) => e.type)).toEqual(["turn.start", "message.start", "text.start", "text.delta", "text.delta", "text.end", "message.end", "turn.done"]);
    expect(texts).toEqual(["Hi there."]);
    expect(turns).toMatchObject([{ outcome: { type: "success" } }]);
    expect(run(nameless(["Hi "], { phase: "commentary" })).events.find((e) => e.type === "text.start")).toMatchObject({ phase: "interim", providerMetadata: { phase: "commentary" } });
  });

  it("two of them in one reply, with two parts each, stay apart", () => {
    const at = (output_index: number, content_index: number) => raw({ type: "response.output_text.delta", item_id: null, output_index, content_index, delta: `${output_index}${content_index}` });
    const message = (i: number) => ({ type: "message", content: [0, 1].map((j) => ({ type: "output_text", text: `${i}${j}` })) });
    expect(run([created("a"), at(0, 0), at(0, 1), at(1, 0), at(1, 1), ended("a", { output: [message(0), message(1)] })]).texts).toEqual(["00", "01", "10", "11"]);
  });

  it("a piece without a place in the reply is no error: the text comes with the reply's end", () => {
    const { events, texts } = run([created("a"), raw({ type: "response.output_text.delta", delta: "Hi" }), ended("a", { output: [{ type: "message", content: [{ type: "output_text", text: "Hi" }] }] })]);
    expect(texts).toEqual(["Hi"]);
    expect(events.some((e) => e.type === "error")).toBe(false);
    // Two messages can say the same.
    const same = { type: "message", content: [{ type: "output_text", text: "Hi" }] };
    expect(run([created("a"), ended("a", { output: [same, same] })]).texts).toEqual(["Hi", "Hi"]);
  });

  it("a refusal without an id is shown once, without an error", () => {
    const part = { type: "refusal", refusal: "No." };
    const { events, texts } = run([created("a"), raw({ type: "response.refusal.delta", output_index: 0, delta: "No." }), raw({ type: "response.refusal.done", output_index: 0, refusal: "No." }), ended("a", { output: [{ type: "message", content: [part] }] }), item("message_output_created", { type: "message", role: "assistant", content: [part] }), COMPLETE]);
    expect(texts).toEqual(["No."]);
    expect(events.filter((e) => e.type === "error" || e.type.startsWith("ext."))).toEqual([]);
  });

  it("the SDK's words for a refused computer call are in the call's result, and in no message", () => {
    const { events, texts } = run([...refused, own("Not run."), own("I stopped."), COMPLETE]);
    expect(texts).toEqual(["I stopped."]);
    expect(events.filter((e) => e.type === "ext.openai.late-message")).toMatchObject([{ text: "Not run.", forTurnId: "turn_a" }]);
    expect(JSON.stringify(events.find((e) => e.type === "tool.done"))).toContain("Not run.");
  });

  it("only the very next one is: later, the same words are an answer", () => {
    expect(run([...refused, own("Not run."), own("Not run."), COMPLETE]).texts).toEqual(["Not run."]);
  });
});
