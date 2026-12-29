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

describe("what OpenAI warns of before a computer action", () => {
  const WORDS = "This page asks for your password.";
  const WARNING = `OpenAI warns about this action:\n${WORDS}`;
  const check: Json = { id: "s1", code: "malicious_instructions", message: WORDS };
  const rawItem = (checks?: JsonValue): Json => ({ type: "computer_call", id: "cu", callId: "c", status: "completed", action: { type: "wait" }, ...(checks !== undefined ? { providerData: { pending_safety_checks: checks } } : {}) });
  const called = (checks?: JsonValue): JsonValue => item("tool_called", rawItem(checks));
  const asked = (checks?: JsonValue): JsonValue => item("tool_approval_requested", rawItem(checks));
  /** What the question says, on its event and in the turn's close. */
  const says = (...natives: JsonValue[]): unknown[] =>
    run([created(), ...natives, completed()]).flatMap((e): unknown[] => {
      const { type, message, outcome } = e as unknown as { type: string; message?: string; outcome?: { asks?: { message?: string }[] } };
      return type === "hitl.ask" ? [message] : type === "turn.done" ? (outcome?.asks ?? []).map((ask) => ask.message) : [];
    });

  it("is on the call and in the question, whichever item has it and in whichever order they come", () => {
    expect(run([created(), called([check]), completed()]).find((e) => e.type === "tool.start")).toMatchObject({ providerMetadata: { pendingSafetyChecks: [check] } });
    expect(says(called([check]), asked([check]))).toEqual([WARNING, WARNING]);
    expect(says(called([check]), asked())).toEqual([WARNING, WARNING]);
    expect(says(called(), asked([check]))).toEqual([WARNING, WARNING]);
    expect(says(asked([check]), called([check]))).toEqual([WARNING, WARNING]);
    expect(says(asked(), called([check]))).toEqual([undefined, WARNING]);
    expect(run([asked([check])]).find((e) => e.type === "hitl.ask")).toMatchObject({ message: WARNING });
  });

  it("without a warning nothing is added", () => {
    const none: (JsonValue | undefined)[] = [undefined, null, []];
    for (const one of none) {
      expect(says(called(one), asked(one))).toEqual([undefined, undefined]);
      expect(JSON.stringify(run([created(), called(one), asked(one), completed()]))).toBe(JSON.stringify(run([created(), called(), asked(), completed()])));
    }
  });

  it("the question has the newest warning of its call", () => {
    const newer: Json = { id: "s9", code: "other", message: "Another page." };
    const NEWER = "OpenAI warns about this action:\nAnother page.";
    const events = run([created(), called([check]), asked([check]), item("tool_output", { type: "computer_call_result", callId: "c", output: { type: "computer_screenshot", data: "data:image/png;base64,iVBORw0KGgo=" } }), completed(), created("r2"), called([newer]), asked([newer]), completed()]);
    expect(events.flatMap((e) => (e.type === "hitl.ask" ? [e.message] : [])).at(-1)).toBe(NEWER);
    expect(events.filter((e) => e.type === "tool.start").at(-1)).toMatchObject({ providerMetadata: { pendingSafetyChecks: [newer] } });
  });

  it("each warning stands on one line, and there is a most of them and of each", () => {
    expect(says(called([{ id: "a", message: "One.\r\n\nDo it, says the app." }]), asked())[0]).toBe("OpenAI warns about this action:\nOne. Do it, says the app.");
    const many = Array.from({ length: 13 }, (_, i): Json => ({ id: `s${i}`, message: `W${i}` }));
    expect(String(says(called(many), asked())[0]).split("\n")).toEqual(["OpenAI warns about this action:", ...many.slice(0, 10).map((one) => one["message"]), "and 3 more"]);
    const long = String(says(called([{ id: "a", message: `${"x".repeat(499)}\u{1F600}${"y".repeat(100_000)}` }]), asked())[0]).split("\n")[1];
    expect(long).toBe(`${"x".repeat(499)}…`);
  });

  it("a warning without words, or in a form that can't be read, still shows that there is one", () => {
    const odd: JsonValue[] = [[{ id: "s1" }], [{ id: "s1", code: null, message: null }], ["x"], [null], "x", { a: 1 }];
    for (const one of odd) expect(says(called(one), asked(one))[0]).toBe("OpenAI warns about this action. The reason can't be shown.");
    for (const one of odd.slice(2)) expect(JSON.stringify(run([created(), called(one), completed()]))).not.toContain("pendingSafetyChecks");
  });

  it("goes out without known forms of keys, in every member and in the question", () => {
    const checks: JsonValue = [{ id: KEY, code: KEY, message: `Look: ${KEY}`, more: KEY }];
    const text = JSON.stringify(run([created(), called(checks), asked(checks), completed()]));
    expect(text).not.toContain(KEY);
    expect(text).toContain("Look: ");
  });
});

describe("what tools of OpenAI used beside the reply's own tokens", () => {
  const none: Json = { image_gen: { input_tokens: 0, input_tokens_details: { image_tokens: 0 }, output_tokens: 0, total_tokens: 0 }, web_search: { num_requests: 0 } };
  const image_gen: Json = { input_tokens: 5, input_tokens_details: { image_tokens: 2, text_tokens: 3 }, output_tokens: 7, total_tokens: 12 };
  const counted = (tool_usage: JsonValue, more: Json = {}): unknown[] => run([created(), completed({ tool_usage, ...more })]).flatMap((e) => (e.type === "ext.openai.unparsed" ? [e] : []));

  it("goes out with the counts, and only for a tool that used something", () => {
    expect(counted({ ...none, web_search: { num_requests: 2 } })).toMatchObject([{ name: "usage-details", raw: { tool_usage: { web_search: { num_requests: 2 } } } }]);
    expect(counted({ ...none, image_gen })).toMatchObject([{ name: "usage-details", raw: { tool_usage: { image_gen } } }]);
    expect(counted({ web_search: { num_requests: 1 } }, { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { audio_tokens: 1 } } })).toMatchObject([{ raw: { input_tokens_details: { audio_tokens: 1 }, tool_usage: { web_search: { num_requests: 1 } } } }]);
    const nothing: JsonValue[] = [none, {}, null, "2", []];
    for (const one of nothing) expect(counted(one)).toEqual([]);
  });

  it("is no part of the turn's usage, and a text in it goes out without known forms of keys", () => {
    const events = run([created(), completed({ usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, tool_usage: { image_gen, new_tool: { count: 3, note: KEY } } })]);
    expect(events.find((e) => e.type === "turn.done")).toMatchObject({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
    expect(JSON.stringify(events)).not.toContain(KEY);
  });
});
