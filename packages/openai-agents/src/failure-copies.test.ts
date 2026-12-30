/** The words of a failure that a fixed text stands for: a copy of them doesn't go out beside it either (SPEC §8.0 item 54). */
import { type AgEvent, type JsonValue, REQUEST_FAILED, TOOL_FAILED } from "@silverprotocol/core";
import { describe, expect, it } from "vitest";
import { ReplacedTexts, withoutCopies } from "./failure-copies.js";
import { createOpenaiNormalizer, type OpenaiNormalizerOptions } from "./index.js";

type Json = { [k: string]: JsonValue };
const WORDS = "The bill 4711 can't be found at pay.example.";
const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const reply = (id: string, ...output: Json[]): Json[] => [raw({ type: "response.created", response: { id } }), raw({ type: "response.completed", response: { id, status: "completed", output } })];
const item = (name: string, rawItem: Json, more: Json = {}): Json => ({ type: "run_item_stream_event", name, item: { type: "x", rawItem, ...more } });
const hosted = (error: JsonValue): Json => ({ type: "mcp_call", id: "h", server_label: "s", name: "look", arguments: "{}", status: "failed", output: null, error });
const call: Json = { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "{}", status: "completed" };
const result = (more: Json = {}, own: Json = {}): Json => item("tool_output", { type: "function_call_result", callId: "c", name: "pay", status: "completed", output: "ok", ...own }, { output: "ok", ...more });
const thrown = (text: string): Json => result({}, { output: { type: "text", text: `An error occurred while running the tool. Please try again. Error: Error: ${text}` } });
const run = (natives: JsonValue[], options: OpenaiNormalizerOptions = {}): AgEvent[] => {
  const n = createOpenaiNormalizer({ invokeId: "i", ...options });
  return [...natives.flatMap((one) => n.push(one)), ...n.flush()];
};
const later = (note: JsonValue): Json => ({ type: "later", note });
const failedReply = (message: string): Json => raw({ type: "response.failed", response: { id: "r1", status: "failed", error: { code: "server_error", message } } });

/** Each way in which this package learns why something failed. */
const FAILURES: [string, (words: string) => Json[]][] = [
  ["a reply that failed", (w) => [raw({ type: "response.created", response: { id: "r1" } }), failedReply(w)]],
  ["an error event of the stream", (w) => [raw({ type: "error", message: w, code: "x" })]],
  ["a hosted call, in OpenAI's own item", (w) => reply("r1", hosted(w))],
  ["a hosted call, in the object of its error", (w) => reply("r1", hosted({ type: "http_error", code: 500, message: w }))],
  ["a hosted call, in the SDK's item alone", (w) => [...reply("r1"), item("tool_called", { type: "hosted_tool_call", id: "h", name: "mcp_call", status: "completed", providerData: { type: "mcp_call", id: "h", server_label: "s", name: "look", error: { type: "http_error", message: w } } })]],
  ["a function tool that threw", (w) => [...reply("r1", call), thrown(w)]],
  ["a shell tool that threw", (w) => [...reply("r1"), item("tool_output", { type: "shell_call_output", callId: "s", output: [{ stdout: "", stderr: w, outcome: { type: "exit", exitCode: null } }] }, { executionStatus: "executed" })]],
  ["a patch tool that threw", (w) => [...reply("r1"), item("tool_output", { type: "apply_patch_call_output", callId: "p", status: "failed", output: w }, { executionStatus: "executed" })]],
];

describe.each(FAILURES)("the words of %s", (_, failure) => {
  it("don't go out again in what is passed on, at any depth; the rest does", () => {
    const events = run([...failure(WORDS), later({ a: [WORDS], b: "fine", longer: `Again: ${WORDS}` })], { carryOriginal: true });
    expect(events.find((e) => e.type === "ext.openai.unparsed" && Reflect.get(e, "name") === "later")).toMatchObject({ native: { note: { a: [REQUEST_FAILED], b: "fine", longer: `Again: ${WORDS}` } } });
  });
  it("go out if the app asked for them, and nothing else is different", () => {
    const natives = [...failure(WORDS), later(WORDS)];
    const asked = JSON.stringify(run(natives, { carryOriginal: true, carryErrorText: true }));
    expect(asked).toContain(`"note":"${WORDS}"`);
    const types = (events: AgEvent[]): string[] => events.map((e) => `${e.seq} ${e.type}`);
    expect(types(run(natives, { carryOriginal: true }))).toEqual(types(run(natives, { carryOriginal: true, carryErrorText: true })));
  });
});

describe("where a copy is looked for", () => {
  const before = reply("r1", hosted(WORDS));
  it("in a tool's `_meta` and the caller of its result, by default", () => {
    const [done] = run([...before, ...reply("r2", call), result({ customData: { _meta: { a: { b: WORDS }, c: "fine" } } }, { caller: { type: "program", callerId: WORDS } })]).filter((e) => e.type === "tool.done");
    expect(done).toMatchObject({ _meta: { a: { b: REQUEST_FAILED }, c: "fine" }, providerMetadata: { caller: { type: "program", callerId: REQUEST_FAILED } } });
  });
  it("in a block of another event that holds what nobody read", () => {
    const said = new ReplacedTexts();
    said.add(WORDS);
    const block = { type: "content.block", seq: 0, messageId: "m", block: { type: "provider-raw", vendor: "openai", raw: { say: [WORDS], keep: "fine" } } } as unknown as AgEvent;
    expect(withoutCopies(block, said)).toMatchObject({ block: { raw: { say: [REQUEST_FAILED], keep: "fine" } } });
  });
  it("not in a part of a new kind that a tool gave: the tool wrote it", () => {
    const [done] = run([...before, ...reply("r2", call), result({}, { output: [{ type: "new", say: WORDS, keep: "fine" }] })]).filter((e) => e.type === "tool.done");
    expect(done).toMatchObject({ content: [{ type: "provider-raw", raw: { type: "new", say: WORDS, keep: "fine" } }] });
  });
  it("not in what a tool gave after its call was given up, but in what stands beside it", () => {
    const transfer: Json = { type: "function_call", id: "f2", call_id: "t", name: "transfer_to_B", arguments: "{}", status: "completed" };
    const sdk = ({ call_id, ...one }: Json): Json => ({ ...one, callId: call_id! });
    const agents = { sourceAgent: { name: "A" }, targetAgent: { name: "B" } };
    const starts = [call, transfer].map((one, output_index) => raw({ type: "response.output_item.added", output_index, item: { ...one, arguments: "" } }));
    const [created, completed] = reply("r2", call, transfer);
    // The SDK never says that it runs `pay`: the handoff ends its turn.
    const late = (output: JsonValue): JsonValue[] => [
      ...before, created!, ...starts, completed!, item("handoff_requested", sdk(transfer)),
      item("handoff_occurred", { type: "function_call_result", callId: "t", name: "transfer_to_B", status: "completed", output: "ok" }, agents),
      result({}, { output, caller: { type: "program", callerId: WORDS } }), later("What the tool threw."),
    ];
    const dropped = (output: JsonValue) => run(late(output), { carryOriginal: true }).filter((e) => e.type === "ext.openai.dropped-call" && Reflect.has(e, "result"));
    expect(dropped(WORDS)).toMatchObject([{ result: { output: WORDS, caller: { type: "program", callerId: REQUEST_FAILED } } }]);
    expect(dropped([{ type: "new", say: [WORDS] }])).toMatchObject([{ result: { output: [{ type: "new", say: [WORDS] }] } }]);
    const sentence = { type: "text", text: "An error occurred while running the tool. Please try again. Error: Error: What the tool threw." };
    expect(dropped(sentence)).toMatchObject([{ result: { output: { text: TOOL_FAILED } } }]);
    expect(JSON.stringify(run(late(sentence), { carryOriginal: true }))).not.toContain("What the tool threw");
  });
  it("not in the texts and data of a tool, nor in what the model writes", () => {
    const text = { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: WORDS }] };
    const events = run([...before, ...reply("r2", call), result({ customData: { structuredContent: { say: WORDS } } }, { output: WORDS }), raw({ type: "response.created", response: { id: "r3" } }), raw({ type: "response.output_text.delta", item_id: "m", delta: WORDS }), raw({ type: "response.completed", response: { id: "r3", status: "completed", output: [text] } })]);
    expect(events.filter((e) => e.type === "tool.done").at(-1)).toMatchObject({ content: [{ type: "text", text: WORDS }], structuredContent: { say: WORDS } });
    expect(events.find((e) => e.type === "text.delta")).toMatchObject({ delta: WORDS });
  });
  it("not in what another normalizer has replaced", () => {
    run([...before]);
    expect(JSON.stringify(run([later(WORDS)], { carryOriginal: true }))).toContain(WORDS);
  });
  it("an error that the app pushes as it caught it counts; a text of the app's own doesn't", () => {
    const pushed = (one: unknown): string => {
      const n = createOpenaiNormalizer({ invokeId: "i", carryOriginal: true });
      return JSON.stringify([...n.push(raw({ type: "response.created", response: { id: "r" } })), ...n.push(one as JsonValue), ...n.push(later(WORDS))]);
    };
    expect(pushed(Object.assign(new Error(WORDS), { type: "__host_error__", code: "x" }))).not.toContain(WORDS);
    expect(pushed({ type: "__host_error__", code: "x", message: WORDS }).split(WORDS)).toHaveLength(3);
  });
});

describe("which texts make copies", () => {
  const note = (words: string): unknown => run([...reply("r1", hosted(words)), later(words)], { carryOriginal: true }).flatMap((e) => (e.type === "ext.openai.unparsed" ? [Reflect.get(Object(Reflect.get(e, "native")), "note")] : []))[0];
  it.each(["failed", "http_503", "ECONNREFUSED", "rate-limited", "q".repeat(24)])("not one in the form of a code: %s", (words) => expect(note(words)).toBe(words));
  it.each(["q".repeat(25), "db.internal:5432", "https://ann:fake@host.example/x", "/srv/app/pay.ts", "name=fake", "ann@host.example", "a.b", "two words"])("any other: %s", (words) => expect(note(words)).not.toBe(words));
  it("a known form of a key does, however short", () => {
    const said = new ReplacedTexts();
    const key = `AKIA${"IOSFODNN7EXAMPLE"}`;
    said.add(key);
    expect(withoutCopies({ type: "tool.done", seq: 0, toolCallId: "c", content: [], outcome: "ok", _meta: { a: key } }, said)).toMatchObject({ _meta: { a: REQUEST_FAILED } });
  });
  it("what a tool threw does, without the SDK's sentence and with its name", () => {
    for (const words of [WORDS, `Error: ${WORDS}`]) expect(JSON.stringify(run([...reply("r1", call), thrown(WORDS), later(words)], { carryOriginal: true }))).not.toContain(WORDS);
  });
  it("our own sentences and an empty text don't", () => {
    const said = new ReplacedTexts();
    for (const text of ["", REQUEST_FAILED, TOOL_FAILED]) said.add(text);
    expect(said.size).toBe(0);
  });
  it("the oldest of very many are forgotten", () => {
    const said = new ReplacedTexts();
    for (let i = 0; i < 1200; i++) said.add(`Reason number ${i}.`);
    expect([said.size, said.has("Reason number 0."), said.has("Reason number 1199.")]).toEqual([1000, false, true]);
  });
  it("an event without a copy is the same object", () => {
    const said = new ReplacedTexts();
    said.add(WORDS);
    const event: AgEvent = { type: "tool.done", seq: 0, toolCallId: "c", content: [{ type: "text", text: WORDS }], outcome: "ok", _meta: { a: 1 } };
    expect(withoutCopies(event, said)).toBe(event);
  });
});
