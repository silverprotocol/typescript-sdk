/**
 * What a client reads about a failure, at every place where this package carries one: the fixed
 * text and the code by default, the reason with `carryErrorText`, and never a known form of a key.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, INVALID_REQUEST_TEXT, type JsonValue, publicNative, REQUEST_FAILED, Reducer, TOOL_FAILED, UnsupportedOptionError } from "@silverprotocol/core";
import { createOpenaiNormalizer } from "./index.js";

type Json = { [k: string]: JsonValue };

const KEY = "Fake7739abcdef0123";
const REASON = `city service said no: Bearer ${KEY} is over its limit`;
const CLEAN = "city service said no: Bearer [removed] is over its limit";
const SDK_SAID = `An error occurred while running the tool. Please try again. Error: Error: ${REASON}`;

const raw = (event: Json): Json => ({ type: "raw_model_stream_event", data: { type: "model", event } });
const item = (name: string, rawItem: Json, rest: Json = {}): Json => ({ type: "run_item_stream_event", name, item: { rawItem, ...rest } });
const created = raw({ type: "response.created", response: { id: "r1" } });
const end = (type: string, response: Json): Json => raw({ type, response: { id: "r1", output: [], ...response } });
const completed = end("response.completed", {});
const failed = (error: Json): Json => end("response.failed", { error });
const added = (id: string, name: string): Json => raw({ type: "response.output_item.added", item: { type: "function_call", id: `fc_${id}`, call_id: id, name, arguments: "" } });
const args = (id: string): Json => raw({ type: "response.function_call_arguments.done", item_id: `fc_${id}`, arguments: "{}" });
const answered = (output: JsonValue, callId = "c1"): Json => item("tool_output", { type: "function_call_result", callId, name: "look_up", status: "completed", output });
const hosted = (name: string, error: JsonValue): Json[] => [created, completed, item("tool_called", { type: "hosted_tool_call", id: "h1", name, status: "completed", providerData: { type: name, error } })];
/** The SDK marks a call that ran. A refused one has no mark. */
const RAN: Json = { executionStatus: "executed" };
const shell = (entries: Json[], mark: Json = RAN): Json[] => [created, completed, item("tool_output", { type: "shell_call_output", callId: "c1", output: entries }, mark)];
const entry = (stdout: string, stderr: string, exitCode: number | null): Json => ({ stdout, stderr, outcome: { type: "exit", exitCode } });
const patch = (status: string, output: string, mark: Json = RAN): Json[] => [created, completed, item("tool_output", { type: "apply_patch_call_output", callId: "c1", status, output }, mark)];

function run(natives: unknown[], carryErrorText?: boolean): { events: AgEvent[]; all: string } {
  const n = createOpenaiNormalizer({ invokeId: "i", ...(carryErrorText !== undefined ? { carryErrorText } : {}) });
  const events = [...natives.flatMap((native) => n.push(native as JsonValue)), ...n.flush()];
  const view = new Reducer();
  for (const event of events) {
    expect(AgEvent.safeParse(event).error).toBeUndefined();
    view.push(event);
  }
  expect(view.needsResync).toBe(false);
  const all = JSON.stringify([events, view.result()]);
  expect(all).not.toContain(KEY);
  return { events, all };
}
const one = (events: AgEvent[], type: string): AgEvent | undefined => events.find((e) => e.type === type);

/** What the SDK, OpenAI or a provider words: the natives, where it stands, and what the code is. */
const WORDED: [what: string, natives: Json[], type: string, by: (text: string) => Json, fixed: string, clean?: string][] = [
  ["a failed reply", [created, failed({ message: REASON, code: "server_error" })], "turn.error", (message) => ({ message, code: "server_error" }), REQUEST_FAILED],
  ["the error event of the stream", [created, raw({ type: "error", message: REASON, code: "server_error", param: null })], "ext.openai.error", (message) => ({ message, code: "server_error" }), REQUEST_FAILED],
  ["a call to a hosted server, HTTP", hosted("mcp_call", { type: "http_error", code: 401, message: REASON }), "tool.done", (errorText) => ({ outcome: "error", errorText, errorCode: "http_error" }), TOOL_FAILED],
  ["a call to a hosted server, protocol", hosted("mcp_call", { type: "mcp_protocol_error", code: -32000, message: REASON }), "tool.done", (errorText) => ({ outcome: "error", errorText, errorCode: "mcp_protocol_error" }), TOOL_FAILED],
  ["a listing of a hosted server", hosted("mcp_list_tools", REASON), "tool.done", (errorText) => ({ outcome: "error", errorText }), TOOL_FAILED],
  ["an image", hosted("image_generation_call", { type: "image_generation_user_error", message: REASON }), "tool.done", (errorText) => ({ outcome: "error", errorText, errorCode: "image_generation_user_error" }), TOOL_FAILED],
  // The three ways to know what the SDK wrote for a tool of the app that threw.
  ["a function tool, by the SDK's sentence", [created, added("c1", "look_up"), args("c1"), completed, answered(SDK_SAID)], "tool.done", (text) => ({ content: [{ type: "text", text }] }), TOOL_FAILED, SDK_SAID.replace(REASON, CLEAN)],
  ["a function tool, its sentence in a text part", [created, added("c1", "look_up"), args("c1"), completed, answered({ type: "text", text: SDK_SAID })], "tool.done", (text) => ({ content: [{ type: "text", text }] }), TOOL_FAILED, SDK_SAID.replace(REASON, CLEAN)],
  ["a shell tool, by its one entry with no exit code", shell([entry("", REASON, null)]), "tool.done", (text) => ({ outcome: "error", content: [{ type: "text", text }], structuredContent: [entry("", text, null)] }), TOOL_FAILED],
  ["a patch tool, by the status failed", patch("failed", REASON), "tool.done", (text) => ({ outcome: "error", content: [{ type: "text", text }] }), TOOL_FAILED],
  ["the notice of a failed reply that has no explanation", [created, failed({ message: REASON, code: "x", misalignment: { error_type: "other" } })], "text.delta", (delta) => ({ delta }), REQUEST_FAILED],
];

describe("what the SDK, OpenAI or a provider says about a failure", () => {
  it.each(WORDED)("%s", (_, natives, type, by, fixed, clean = CLEAN) => {
    for (const carryErrorText of [undefined, false]) {
      const { events, all } = run(natives, carryErrorText);
      expect(one(events, type)).toMatchObject(by(fixed));
      expect(all).not.toContain("city service");
    }
    expect(one(run(natives, true).events, type)).toMatchObject(by(clean));
  });

  it("the error of a hosted call keeps its codes, and its message only on request", () => {
    const natives = hosted("mcp_call", { type: "http_error", code: 401, message: REASON, headers: { "x-any-name": KEY }, body: REASON });
    const error = (carryErrorText: boolean): unknown => Reflect.get(Reflect.get(one(run(natives, carryErrorText).events, "tool.done") ?? {}, "providerMetadata") ?? {}, "error");
    expect(error(false)).toEqual({ type: "http_error", code: 401 });
    expect(error(true)).toEqual({ type: "http_error", code: 401, message: CLEAN });
  });

  it("an app's own shell or patch tool that returns the SDK's form gets the fixed text too, by choice: it can't be told apart", () => {
    const own = "no such directory: build";
    for (const natives of [shell([entry("", own, null)]), patch("failed", own), [created, added("c1", "look_up"), args("c1"), completed, answered(`An error occurred while running the tool. Please try again. Error: ${own}`)]]) {
      expect(JSON.stringify(one(run(natives).events, "tool.done"))).not.toContain(own);
      expect(JSON.stringify(one(run(natives, true).events, "tool.done"))).toContain(own);
    }
  });

  it("the SDK's own fixed sentences stay", () => {
    for (const text of ["An error occurred while running the tool.", "An error occurred while running the tool. Please try again.", "Tool 'look_up' timed out after 100ms."]) {
      expect(one(run([created, added("c1", "look_up"), args("c1"), completed, answered(text)]).events, "tool.done")).toMatchObject({ content: [{ type: "text", text }] });
    }
  });

  it("a reason that is a code stays as text and code; one that is none gives the fixed text and no code", () => {
    const cut = (reason: string): AgEvent | undefined => one(run([created, end("response.incomplete", { incomplete_details: { reason } })]).events, "turn.error");
    expect(cut("max_output_tokens")).toMatchObject({ message: "max_output_tokens", code: "max_output_tokens" });
    expect(cut("it was too long")).toMatchObject({ message: REQUEST_FAILED });
    expect(cut("it was too long")).not.toHaveProperty("code");
    // The native finish reason is never left out.
    expect(one(run([created, end("response.completed", { incomplete_details: { reason: "it was too long" } })]).events, "turn.done")).toMatchObject({ finishReasonRaw: "it was too long" });
  });
});

describe("what always goes out, without known forms of keys", () => {
  it("the answer of a hosted server's own tool: the one failure text that a client gets by default", () => {
    const natives = hosted("mcp_call", { type: "mcp_tool_execution_error", content: [{ type: "text", text: "No city called Pari." }, { type: "text", text: REASON }] });
    for (const carryErrorText of [false, true]) expect(one(run(natives, carryErrorText).events, "tool.done")).toMatchObject({ outcome: "error", errorText: `No city called Pari.\n${CLEAN}`, errorCode: "mcp_tool_execution_error" });
    for (const content of [[], [{ type: "image" }], "x"]) expect(one(run(hosted("mcp_call", { type: "mcp_tool_execution_error", content })).events, "tool.done")).toMatchObject({ errorText: TOOL_FAILED });
    // Another error with the same member is not the tool's answer.
    expect(one(run(hosted("mcp_call", { type: "http_error", content: [{ type: "text", text: REASON }] })).events, "tool.done")).toMatchObject({ errorText: TOOL_FAILED });
  });

  it("a command that failed, and the app's own text for a failed run", () => {
    for (const carryErrorText of [false, true]) {
      expect(one(run(shell([entry("out", REASON, 1)]), carryErrorText).events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: `out\n${CLEAN}` }], structuredContent: [entry("out", CLEAN, 1)] });
      // With no output, or with no exit code, it is still the command's own text.
      expect(one(run(shell([entry("", REASON, 1)]), carryErrorText).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: CLEAN }] });
      expect(one(run(shell([entry("out", REASON, null)]), carryErrorText).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: `out\n${CLEAN}` }] });
      expect(one(run([created, { type: "__host_error__", code: "model_error", message: REASON }], carryErrorText).events, "turn.error")).toMatchObject({ message: CLEAN, code: "model_error" });
    }
  });

  it("why a shell or patch call was refused: the SDK's sentence, or the app's own", () => {
    for (const [said, seen] of [["Tool execution was not approved.", "Tool execution was not approved."], ["Please ask me first", "Please ask me first"], [REASON, CLEAN]] as const) {
      for (const carryErrorText of [false, true]) {
        expect(one(run(shell([entry("", said, null)], {}), carryErrorText).events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: seen }], structuredContent: [entry("", seen, null)] });
        expect(one(run(patch("failed", said, {}), carryErrorText).events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: seen }] });
      }
    }
  });

  it("a call that was cancelled beside one that threw: its own fixed word, and nothing of what the other threw", () => {
    const cancelled = [
      item("tool_output", { type: "shell_call_output", callId: "c2", status: "incomplete", output: [{ stdout: "", stderr: "aborted", outcome: { type: "timeout" } }] }),
      item("tool_output", { type: "apply_patch_call_output", callId: "c3", status: "failed", output: "aborted" }),
    ];
    const natives = [...shell([entry("", REASON, null)]), ...cancelled];
    // The control: what the other one threw is in the run.
    expect(JSON.stringify(natives)).toContain("city service");
    const { events, all } = run(natives);
    expect(all).not.toContain("city service");
    expect(events.flatMap((e) => (e.type === "tool.done" ? [[e.toolCallId, e.content]] : []))).toEqual([
      ["c1", [{ type: "text", text: TOOL_FAILED }]],
      ["c2", [{ type: "text", text: "aborted" }]],
      ["c3", [{ type: "text", text: "aborted" }]],
    ]);
  });

  it("the notice of a failed reply: the whole object, and its explanation", () => {
    const text = `Bearer ${KEY}`;
    const misalignment = { detailed_explanation: `Held back. ${text}`, error_type: text, review_target: text, steer: { message: text }, later: [{ note: text }], count: 1 };
    const { events } = run([created, failed({ message: REASON, code: "x", misalignment })]);
    const clean = "Bearer [removed]";
    expect(events.find((e) => e.type === "text.start")).toMatchObject({ _meta: { "openai/misalignment": { detailed_explanation: `Held back. ${clean}`, error_type: clean, review_target: clean, steer: { message: clean }, later: [{ note: clean }], count: 1 } } });
    expect(one(events, "text.delta")).toMatchObject({ delta: `Held back. ${clean}` });
    const ordinary = { detailed_explanation: "Held back.", steer: { message: "Go on." }, later: { a: [null, true] } };
    expect(Reflect.get(run([created, failed({ message: "m", misalignment: ordinary })]).events.find((e) => e.type === "text.start") ?? {}, "_meta")).toEqual({ "openai/misalignment": ordinary });
  });

  it("a tool's ordinary output is not touched", () => {
    const text = "the page says: error 5, Authorization: see chapter 2";
    for (const natives of [[created, added("c1", "look_up"), args("c1"), completed, answered(text)], shell([entry(text, "", 0)]), patch("completed", text)]) expect(one(run(natives).events, "tool.done")).toMatchObject({ content: [{ type: "text", text }] });
  });
});

describe("a failure inside an event that is carried whole", () => {
  const carriedText = (natives: unknown[], carryErrorText: boolean): string => {
    const { events, all } = run(natives, carryErrorText);
    expect(all.includes("city service")).toBe(carryErrorText);
    return JSON.stringify(events.filter((e) => e.type === "ext.openai.unparsed" || e.type === "ext.openai.dropped-call"));
  };
  const live = Object.assign(new Error(REASON), { code: "ECONNRESET", headers: { "x-any-name": KEY } });
  const cases: [string, unknown[]][] = [
    ["an event of an unknown kind", [{ type: "later", keep: "K1", error: { message: REASON, code: "c0", headers: { "x-any-name": KEY } } }]],
    ["an exception in it", [{ type: "later", keep: "K1", nested: [{ error: live }] }]],
    ["a run item of an unknown name", [created, item("later", { type: "x", keep: "K1" }, { error: REASON })]],
    ["a part of a tool's result", [created, added("c1", "look_up"), args("c1"), completed, answered([{ type: "odd", keep: "K1", error: { message: REASON } }])]],
  ];
  it.each(cases)("%s: only the failure is replaced", (_, natives) => {
    for (const carryErrorText of [false, true]) expect(carriedText(natives, carryErrorText)).toContain("K1");
  });

  /** An event of an unknown kind says why something failed under a name of its own. */
  const named = (name: string): Json => ({ type: "later", keep: "K1", [name]: REASON });
  const NAMED: [string, Json][] = [
    ...["last_error", "lastError", "error_message", "errorMessage", "failure_reason", "error"].map((name): [string, Json] => [name, named(name)]),
    ["details beside a failed status", { type: "later", keep: "K1", step: { status: "failed", details: REASON } }],
    ["the reason a reply is incomplete", { type: "later", keep: "K1", incomplete_details: { reason: REASON } }],
    ["an object with an error's name", { type: "later", keep: "K1", last: { name: "APIError", message: REASON, headers: { "x-any-name": KEY } } }],
  ];
  it.each(NAMED)("%s: its words are replaced, or go out on request", (_, native) => {
    for (const carryErrorText of [false, true]) expect(carriedText([native], carryErrorText)).toContain("K1");
  });

  // What the SDK wrote for a tool that threw, inside an event of an unknown kind.
  const RESULTS: [string, Json][] = [
    ["a function tool's sentence", { type: "function_call_result", output: SDK_SAID }],
    ["the sentence in a text part", { type: "function_call_result", output: [{ type: "input_text", text: SDK_SAID }] }],
    ["a shell result", { type: "shell_call_output", output: [entry("", REASON, null)] }],
    ["a patch result", { type: "apply_patch_call_output", status: "failed", output: REASON }],
  ];
  it.each(RESULTS)("%s: replaced as in its place, or goes out on request", (_, result) => {
    const native = { type: "later", keep: "K1", wrapped: [{ item: result }] };
    expect(carriedText([native], false)).toContain(TOOL_FAILED);
    expect(carriedText([native], true)).toContain("K1");
    // The control: core alone doesn't know the form.
    expect(JSON.stringify(publicNative(native, { carryErrorText: false }))).toContain("city service");
  });

  it("any other text in it loses known forms of keys, whatever its name says", () => {
    const native = (value: string): Json => ({ type: "later", note: value, list: [{ remark: value }] });
    expect(one(run([native(`Bearer ${KEY}`)]).events, "ext.openai.unparsed")).toMatchObject({ native: native("Bearer [removed]") });
    for (const text of ["heavy rain today", "Hello", ""]) expect(one(run([native(text)]).events, "ext.openai.unparsed")).toMatchObject({ native: native(text) });
    const plain = { type: "later", weather: { cause: "heavy rain today" }, incomplete_details: { reason: "max_output_tokens" } };
    expect(one(run([plain]).events, "ext.openai.unparsed")).toMatchObject({ native: plain });
  });

  it("an Error that the app made a host error of: its code, its usage, its guardrail, and its message on request", () => {
    const error = Object.assign(new Error(REASON), { type: "__host_error__", code: "model_error", usage: { inputTokens: 3 }, guardrail: { type: "output", name: "g" }, headers: { "x-any-name": KEY } });
    for (const carryErrorText of [false, true]) {
      const { events } = run([created, error], carryErrorText);
      expect(one(events, "turn.error")).toMatchObject({ code: "model_error", message: carryErrorText ? CLEAN : REQUEST_FAILED, usage: { inputTokens: 3 } });
      expect(one(events, "guardrail.result")).toMatchObject({ guardrailName: "g", passed: false });
    }
  });

  it("an exception that was handed over as an event", () => {
    expect(carriedText([live], false)).not.toContain("x-any-name");
    expect(one(run([live]).events, "ext.openai.unparsed")).toMatchObject({ native: { name: "Error", code: "ECONNRESET" } });
    expect(carriedText([live], true)).toContain(CLEAN);
  });

  it("a result that comes after its call was given up at a handoff", () => {
    const natives = [
      created, added("h", "transfer_to_b"), args("h"), added("c1", "look_up"), args("c1"), completed,
      item("handoff_requested", { type: "function_call", callId: "h", name: "transfer_to_b", arguments: "{}" }),
      item("handoff_occurred", { type: "function_call_result", callId: "h", name: "transfer_to_b", status: "completed", output: "B" }, { targetAgent: { name: "B" } }),
    ];
    expect(carriedText([...natives, answered(SDK_SAID)], false)).toContain(`"output":"${TOOL_FAILED}"`);
    expect(carriedText([...natives, answered(SDK_SAID)], true)).toContain(CLEAN);
    // The same sentence as a text part, and in a list beside an ordinary part.
    for (const output of [{ type: "text", text: SDK_SAID }, [{ type: "input_text", text: "ok 1" }, { type: "input_text", text: SDK_SAID }]]) {
      expect(carriedText([...natives, answered(output)], false)).toContain(TOOL_FAILED);
    }
  });

  it("the notice beside an error stays with it", () => {
    const misalignment = { detailed_explanation: "Held back.", steer: { message: "Go on." } };
    expect(one(run([{ type: "later", error: { message: REASON, code: "c0", misalignment } }]).events, "ext.openai.unparsed")).toMatchObject({ native: { error: { code: "c0", misalignment } } });
  });

  it("a member called error in a tool's schema, and a null error, stay", () => {
    const tool = { type: "function", name: "f", parameters: { type: "object", properties: { error: { type: "string", description: "what went wrong" } } } };
    const native = { type: "later", error: null, tools: [tool] };
    expect(one(run([native]).events, "ext.openai.unparsed")).toMatchObject({ native });
  });
});

describe("the runtime's own message about a request it did not send", () => {
  it("is replaced whole where the reason goes out", async () => {
    const said = await fetch("http://127.0.0.1:1", { headers: { authorization: `a\n${KEY}` } }).then(() => "", (e: Error) => e.message);
    expect(said).toContain(KEY);
    const text = `An error occurred while running the tool. Please try again. Error: TypeError: ${said}`;
    expect(one(run([created, added("c1", "look_up"), args("c1"), completed, answered(text)], true).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: INVALID_REQUEST_TEXT }] });
  });
});

describe("carryErrorText", () => {
  it("accepts true and false only, and says so when the normalizer is created", () => {
    for (const value of ["true", "false", 0, 1, null, {}]) expect(() => createOpenaiNormalizer({ carryErrorText: value as unknown as boolean })).toThrow(UnsupportedOptionError);
  });
});

describe("one native with many long texts that nobody knows", () => {
  const long = (i: number): string => `data:text/plain,${"some words ".repeat(36_000)}${i}`; // 396,000 characters: two fit in the limit
  const parts = Array.from({ length: 6 }, (_, i): JsonValue => ({ type: "odd", v: long(i) }));
  const raw = (data: JsonValue): JsonValue => ({ type: "raw_model_stream_event", data });
  const model = (event: JsonValue): JsonValue => raw({ type: "model", event });
  const reply = (id: string): JsonValue => raw({ type: "response_done", response: { id, usage: {}, output: [{ type: "message", role: "assistant", content: parts }] } });
  const passed = (events: AgEvent[]): number => (JSON.stringify(events).match(/data:text\/plain/g) ?? []).length;

  it("the parts of a reply share one limit, and the next native has a new one", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const first = n.push(reply("a"));
    expect(first.filter((e) => e.type === "ext.openai.unparsed")).toHaveLength(6);
    expect(passed(first)).toBe(2);
    expect(passed(n.push(reply("b")))).toBe(2);
  });

  it("so do the parts of a tool's result", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    n.push(model({ type: "response.created", response: { id: "r" } }));
    n.push(model({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "f", call_id: "c", name: "t", arguments: "" } }));
    n.push(model({ type: "response.completed", response: { id: "r", status: "completed", output: [] } }));
    const events = n.push({ type: "run_item_stream_event", name: "tool_output", item: { type: "tool_call_output_item", rawItem: { type: "function_call_result", callId: "c", name: "t", status: "completed", output: parts }, output: "x" } });
    expect(events.filter((e) => e.type === "ext.openai.unparsed")).toHaveLength(6);
    expect(passed(events)).toBe(2);
  });

  it("one long text is read once: it goes out whole, wherever it stands", () => {
    const text = `data:text/plain,${"some words ".repeat(54_545)}end`; // 600,000 characters: a second reading would leave it out
    const odd: JsonValue = { type: "odd", v: text };
    const opened = [
      model({ type: "response.created", response: { id: "r" } }),
      model({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "f", call_id: "c", name: "t", arguments: "" } }),
      model({ type: "response.completed", response: { id: "r", status: "completed", output: [] } }),
    ];
    const item = (name: string, rawItem: JsonValue): JsonValue => ({ type: "run_item_stream_event", name, item: { type: "an_item", rawItem } });
    for (const [before, native] of [
      [[], raw({ type: "response_done", response: { id: "a", usage: {}, output: [{ type: "message", role: "assistant", content: [odd] }] } })],
      [opened, item("tool_output", { type: "function_call_result", callId: "c", name: "t", status: "completed", output: [odd] })],
      [[], { type: "odd_event", v: text }],
      [[], item("an_odd_name", odd)],
    ] satisfies [JsonValue[], JsonValue][]) {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      before.forEach((e) => n.push(e));
      expect(JSON.stringify(n.push(native))).toContain(text);
    }
  });
});

/** A hosted call as the SDK's converter makes it from the API's item. */
const call = (name: string, status: string, output: string | undefined, own: Json = {}): Json[] => [
  created,
  completed,
  item("tool_called", {
    providerData: { type: name, id: "h1", ...(name === "mcp_call" ? { name: "find", server_label: "crm", arguments: "{}", status } : { code: "1/0", container_id: "cntr" }), ...own },
    id: "h1",
    type: "hosted_tool_call",
    name,
    status: name === "mcp_call" ? "completed" : status,
    ...(output !== undefined ? { output } : {}),
  }),
];
/** Keys that nobody has: one of a known form, one that only its name marks, one in a header. */
const SECRETS = [`sk-proj-${KEY}${KEY}${KEY}`, `password=${KEY}`, `Authorization: Bearer ${KEY}`];
/** One run, with nothing checked of what it holds. */
const plain = (natives: Json[]): AgEvent[] => {
  const n = createOpenaiNormalizer({ invokeId: "i" });
  return [...natives.flatMap((native) => n.push(native)), ...n.flush()];
};

describe("what a hosted call that failed gave back", () => {
  const printed = (logs: string): Json => ({ outputs: [{ type: "logs", logs }, { type: "image", url: "https://x.example/plot.png" }] });
  const content = (events: AgEvent[]): unknown => (one(events, "tool.done") as { content?: unknown } | undefined)?.content;

  for (const status of ["failed", "incomplete"]) {
    it(`${status}: the fixed text stands for a server's words, and with carryErrorText they come without known forms of keys`, () => {
      for (const secret of SECRETS) {
        const natives = call("mcp_call", status, `db7 said no: ${secret} is over its limit`);
        const { events, all } = run(natives);
        expect(one(events, "tool.done")).toMatchObject({ outcome: "error", isError: true, content: [{ type: "text", text: TOOL_FAILED }] });
        expect(all).not.toContain("db7");
        expect(JSON.stringify(content(run(natives, true).events))).toMatch(/db7 said no: .*\[removed\]/);
      }
    });

    it(`${status}: what a program printed goes out without known forms of keys, and its pictures stay`, () => {
      for (const secret of SECRETS) {
        const natives = call("code_interpreter_call", status, undefined, printed(`line 1\ndb7 said no: ${secret} is over its limit`));
        for (const carry of [undefined, true]) {
          const { events } = run(natives, carry);
          expect(one(events, "tool.done")).toMatchObject({ outcome: "error", isError: true });
          expect(JSON.stringify(content(events))).toMatch(/line 1\\ndb7 said no: .*\[removed\]/);
          expect(content(events)).toMatchObject([{ data: [{ type: "logs" }, { type: "image", url: "https://x.example/plot.png" }] }]);
        }
      }
    });
  }

  it("the same beside an error, and with an error alone as the sign", () => {
    for (const status of ["failed", "completed"]) {
      const natives = call("mcp_call", status, REASON, { error: { type: "http_error", code: 500, message: REASON } });
      expect(one(run(natives).events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: TOOL_FAILED }], errorText: TOOL_FAILED });
      expect(one(run(natives, true).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: CLEAN }], errorText: CLEAN });
    }
  });

  it("nothing given back stays nothing", () => {
    expect(content(run(call("mcp_call", "failed", "")).events)).toEqual([]);
    expect(content(run(call("code_interpreter_call", "failed", undefined, printed(""))).events)).toMatchObject([{ data: [{ logs: "" }, {}] }]);
    expect(content(run(call("code_interpreter_call", "failed", undefined, { outputs: null })).events)).toEqual([]);
  });

  it("the data of an image that was cut short stays, and a text in its place is a reason", () => {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    expect(content(run(call("image_generation_call", "incomplete", data)).events)).toMatchObject([{ type: "file", source: { data } }]);
    expect(content(run(call("image_generation_call", "failed", REASON)).events)).toEqual([{ type: "text", text: TOOL_FAILED }]);
  });

  it("control: what a call that went well gave back is untouched, and so is one in a state that is no failure", () => {
    for (const status of ["completed", "calling"]) {
      for (const secret of SECRETS) {
        const text = `the page says: ${secret}\n`;
        expect(content(plain(call("mcp_call", status, text)))).toEqual([{ type: "text", text }]);
        expect(content(plain(call("code_interpreter_call", status, undefined, printed(text))))).toEqual([{ type: "data", name: "code_interpreter_outputs", data: [{ type: "logs", logs: text }, { type: "image", url: "https://x.example/plot.png" }] }]);
      }
    }
  });
});

describe("a result that is marked as cut short, or of which one command failed", () => {
  const cutFunction = (output: JsonValue, status = "incomplete"): Json[] => [created, added("c1", "look_up"), args("c1"), completed, item("tool_output", { type: "function_call_result", callId: "c1", name: "look_up", status, output })];
  const cutProgram = (output: string, status = "incomplete"): Json[] => [created, completed, item("tool_output", { type: "program_output", callId: "c1", status, output })];

  it("a function's text and a program's print lose known forms of keys", () => {
    for (const secret of SECRETS) {
      const words = `db7 said no: ${secret} is over its limit`;
      for (const natives of [cutFunction(words), cutFunction({ type: "text", text: words }), cutFunction([{ type: "input_text", text: words }, { type: "input_text", text: "b" }]), cutProgram(words)]) {
        const done = one(run(natives).events, "tool.done");
        expect(done).toMatchObject({ outcome: "error", isError: true });
        expect(JSON.stringify(done)).toMatch(/db7 said no: .*\[removed\]/);
      }
    }
    // What the SDK itself writes for a run that was stopped.
    expect(one(run(cutFunction({ type: "text", text: "aborted" })).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: "aborted" }] });
  });

  it("each command of a shell result with one failure", () => {
    const natives = shell([entry(REASON, "", 0), entry("", "x", 1)]);
    expect(one(run(natives).events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: CLEAN }, { type: "text", text: "x" }], structuredContent: [entry(CLEAN, "", 0), entry("", "x", 1)] });
  });

  it("control: the same results that went well are untouched", () => {
    for (const natives of [cutFunction(REASON, "completed"), cutProgram(REASON, "completed"), shell([entry(REASON, "", 0), entry("", "", 0)])]) {
      expect(one(plain(natives), "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "text", text: REASON }] });
    }
  });

  it("a text that a provider sealed stays as it was, by the name of its member, at any depth", () => {
    const names = ["encrypted_content", "encryptedContent", "signature", "thoughtSignature", "thought_signature", "encrypted_stdout", "encrypted_index", "encryptedValue"];
    const values = [`sk-proj-${"Ab3de".repeat(9)}`, `EqQB${"Ab3de".repeat(40)}sk-proj-${"Ab3de".repeat(9)}==`, `${"QUJD".repeat(60)}==`];
    for (const name of names) {
      for (const value of values) {
        const sealed = { [name]: value, later: { list: [{ [name]: value }] } };
        const done = one(run(shell([{ ...entry("", REASON, 1), ...sealed }])).events, "tool.done");
        expect(done).toMatchObject({ outcome: "error", structuredContent: [{ stderr: CLEAN, ...sealed }] });
      }
    }
    // Control: a name that only looks like one, and what stands beside a sealed text.
    for (const name of ["encrypted", "encryptedly", "my_encrypted_content", "signatures"]) {
      const natives = shell([{ ...entry("", REASON, 1), [name]: `Bearer ${KEY}`, encrypted_stdout: "QUJD", note: `Bearer ${KEY}` }]);
      expect(JSON.stringify(one(run(natives).events, "tool.done"))).toContain('"encrypted_stdout":"QUJD"');
    }
  });
});
