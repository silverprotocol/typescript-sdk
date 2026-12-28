/**
 * Objects of the API or the SDK that are passed on as they came: a member that this package doesn't know goes out
 * without known forms of keys, however deep it stands. Everything else in them stays as it came, to the byte.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, type JsonValue } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };
const KEY = `sk-proj-${"Fa7ke".repeat(8)}`; // made up
const raw = (event: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: JsonValue, more: Json = {}): JsonValue => ({ type: "run_item_stream_event", name, item: { type: "an_item", rawItem, ...more } });
const created = (id = "r"): JsonValue => raw({ type: "response.created", response: { id } });
const completed = (response: Json = {}): JsonValue => raw({ type: "response.completed", response: { id: "r", status: "completed", output: [], ...response } });
const call = (id: string, name: string): JsonValue => raw({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: `f${id}`, call_id: id, name, arguments: "" } });
const hosted = (name: string, own: Json): JsonValue[] => [created(), completed(), item("tool_called", { type: "hosted_tool_call", id: "h", name, status: "completed", providerData: { type: name, id: "h", ...own } })];
const builtin = (rawItem: Json): JsonValue[] => [created(), completed(), item("tool_called", { id: "i", callId: "c", status: "completed", ...rawItem })];
const shell = (exitCode: number) => (m: Json): JsonValue[] => [...builtin({ type: "shell_call", action: { commands: ["ls"] } }), item("tool_output", { type: "shell_call_output", callId: "c", output: [{ stdout: "o", stderr: "e", outcome: { type: "exit", exitCode, ...m }, ...m }] })];

const said = raw({ type: "response.output_text.delta", item_id: "m", output_index: 0, content_index: 0, delta: "Hi" });
const noted = (m: Json): JsonValue => item("message_output_created", { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hi", providerData: { annotations: [{ type: "file_citation", file_id: "f", filename: "a.pdf", index: 1, ...m }] } }] });

/** Every such object, with `m` among its own members. */
const PLACES: [string, (m: Json) => JsonValue[]][] = [
  ["the details of a usage", (m) => [created(), completed({ usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { audio_tokens: 1, ...m }, output_tokens_details: { audio_tokens: 1, ...m } } })]],
  ["an annotation", (m) => [created(), completed(), item("message_output_created", { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hi", providerData: { annotations: [{ type: "file_citation", file_id: "f", filename: "a.pdf", index: 1, ...m }] } }] })]],
  ["an annotation while its text is open", (m) => [created(), said, noted(m), completed()]],
  ["an annotation after its reply has ended", (m) => [created(), said, completed(), noted(m)]],
  ["a compaction that came late", (m) => [created(), completed(), item("compaction_item_created", { type: "compaction", id: "k", encrypted_content: "gAAAA", ...m })]],
  ["the late result of a call that was given up", (m) => [created(), call("c", "transfer_to_B"), call("d", "t"), completed(), item("handoff_occurred", { type: "function_call_result", callId: "c", name: "transfer_to_B", status: "completed", output: { type: "text", text: "o" } }, { sourceAgent: { name: "A" }, targetAgent: { name: "B" } }), created("r2"), item("tool_output", { type: "function_call_result", callId: "d", name: "t", status: "completed", output: "late", providerData: { a: "b", ...m }, ...m })]],
  ["who called a tool", (m) => builtin({ type: "shell_call", action: { commands: ["ls"] }, caller: { type: "program", callerId: "p", ...m } })],
  ["what a hosted search was asked for", (m) => hosted("web_search_call", { action: { type: "search", query: "q", ...m } })],
  ["a shell call", (m) => builtin({ type: "shell_call", action: { commands: ["ls"], timeoutMs: 5, ...m } })],
  ["a patch", (m) => builtin({ type: "apply_patch_call", operation: { type: "delete_file", path: "a", ...m } })],
  ["a computer action", (m) => builtin({ type: "computer_call", action: { type: "type", text: "t", ...m } })],
  ["computer actions", (m) => builtin({ type: "computer_call", actions: [{ type: "type", text: "t", ...m }] })],
  ["what a shell command gave", shell(0)],
  ["what a failed shell command gave", shell(1)],
  ["a tool that a search found, and one in a group", (m) => [created(), completed(), item("tool_search_called", { type: "tool_search_call", id: "t", callId: "s", arguments: {} }), item("tool_search_output_created", { type: "tool_search_output", id: "o", callId: "s", status: "completed", tools: [{ type: "function", name: "f", description: "d", ...m }, { type: "namespace", name: "n", ...m, tools: [{ type: "function", name: "g", ...m }] }] })]],
  ["a page that a web search read", (m) => hosted("web_search_call", { action: { type: "search", query: "q", sources: [{ type: "url", url: "https://a.example", ...m }] } })],
  ["a hit in a file", (m) => hosted("file_search_call", { queries: ["q"], results: [{ file_id: "f", filename: "a", score: 1, text: "t", attributes: {}, ...m }] })],
  ["what a program gave", (m) => hosted("code_interpreter_call", { code: "1", outputs: [{ type: "logs", logs: "1", ...m }] })],
  ["a tool that a hosted server lists", (m) => hosted("mcp_list_tools", { server_label: "s", tools: [{ name: "n", input_schema: { type: "object" }, ...m }] })],
  ["a safety check that somebody accepted", (m) => [...builtin({ type: "computer_call", action: { type: "wait" } }), item("tool_output", { type: "computer_call_result", callId: "c", output: { type: "computer_screenshot", data: "data:image/png;base64,AAAA" }, providerData: { acknowledgedSafetyChecks: [{ id: "s", code: "c", message: "m", ...m }] } })]],
];
const run = (natives: JsonValue[]): AgEvent[] => {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  const events = [...natives.flatMap((e) => n.push(e)), ...n.flush()];
  for (const e of events) expect(AgEvent.safeParse(e).success).toBe(true);
  return events;
};
const count = (events: AgEvent[], text: string): number => JSON.stringify(events).split(text).length - 1;

describe("a member that nobody here knows", () => {
  it.each(PLACES)("%s: a key in it doesn't go out, however deep it stands", (_, natives) => {
    for (const value of [KEY, `see ${KEY} there`, [KEY], { a: [{ b: `x ${KEY}` }] }] satisfies JsonValue[]) {
      const events = run(natives({ brand_new: value }));
      expect(count(events, "brand_new")).toBeGreaterThan(0);
      expect(count(events, KEY)).toBe(0);
    }
  });

  it.each(PLACES)("%s: without a key it goes out as it came, and so does the rest", (_, natives) => {
    const plain = { a: ["words, a 9 and a link https://a.example/p?q=1"], n: 5, b: true, z: null };
    const events = run(natives({ brand_new: plain }));
    expect(count(events, JSON.stringify(plain))).toBeGreaterThan(0);
    const added = `,"brand_new":${JSON.stringify(plain)}`; // the arguments of a call stand there as a text too
    const rest = JSON.stringify(events).replaceAll(added, "").replaceAll(JSON.stringify(added).slice(1, -1), "");
    expect(rest).toBe(JSON.stringify(run(natives({}))));
  });

  it("the sentence of a safety check goes out without a key as well", () => {
    const said = PLACES.at(-1)![1]({ message: `Look at ${KEY} first.` });
    expect(count(run(said), KEY)).toBe(0);
    expect(count(run(said), " first.")).toBe(1);
  });

  it("what a model, a tool or the app wrote stays, also if it looks like a key", () => {
    for (const natives of [builtin({ type: "shell_call", action: { commands: [`echo ${KEY}`] } }), hosted("web_search_call", { action: { type: "search", query: KEY } }), builtin({ type: "apply_patch_call", operation: { type: "update_file", path: "a", diff: `+${KEY}` } })]) expect(count(run(natives), KEY)).toBeGreaterThan(0);
  });

  it("a sealed value that goes back to OpenAI stays to the byte", () => {
    const sealed = `gAAAAAB${"x7Yq-_9Z".repeat(30)}==`;
    const compaction = { type: "compaction", id: "k", encrypted_content: sealed, brand_new: KEY };
    for (const natives of [
      [created(), item("reasoning_item_created", { type: "reasoning", id: "rs", content: [], providerData: { encrypted_content: sealed } }), completed()],
      [created(), completed({ output: [compaction] })],
      PLACES.find(([name]) => name.startsWith("the late result"))![1]({ providerData: { encrypted_content: sealed } }),
    ]) {
      const events = run(natives);
      expect(count(events, sealed)).toBeGreaterThan(0);
      expect(count(events, KEY)).toBe(0);
    }
  });

  it("many of them in one native share its limit for long texts, and each is read once", () => {
    const long = `data:text/plain,${"some words ".repeat(36_000)}`; // 396,000 characters: two fit in the limit
    const members = (n: number): Json => Object.fromEntries(Array.from({ length: n }, (_, i) => [`new_${i}`, `${long}${i}`]));
    const sent = (natives: JsonValue[]): number => count(run(natives), "data:text/plain");
    const actions = (n: number): JsonValue[] => builtin({ type: "computer_call", actions: Array.from({ length: n }, () => ({ type: "wait", ...members(1) })) });
    // Each goes out twice: in the input, and in the text of the arguments.
    expect(sent(actions(2))).toBe(4);
    expect(sent(actions(6))).toBe(4);
    expect(sent(builtin({ type: "computer_call", action: { type: "wait", ...members(6) } }))).toBe(4);
  });
});
