/**
 * What a client reads about a failure, at every place where this package carries one: the reason
 * and the code, and never a known form of a key.
 */
import { describe, expect, it } from "vitest";
import { AgEvent, INVALID_REQUEST_TEXT, type JsonValue, Reducer } from "@silverprotocol/core";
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
/** The SDK marks a call that ran. A refused one has no mark. */
const RAN: Json = { executionStatus: "executed" };
const answered = (output: JsonValue, callId = "c1", mark: Json = RAN): Json => item("tool_output", { type: "function_call_result", callId, name: "look_up", status: "completed", output }, mark);
const hosted = (name: string, error: JsonValue): Json[] => [created, completed, item("tool_called", { type: "hosted_tool_call", id: "h1", name, status: "completed", providerData: { type: name, error } })];
const shell = (entries: Json[]): Json[] => [created, completed, item("tool_output", { type: "shell_call_output", callId: "c1", output: entries })];
const entry = (stdout: string, stderr: string, exitCode: number | null): Json => ({ stdout, stderr, outcome: { type: "exit", exitCode } });
const patch = (status: string, output: string): Json[] => [created, completed, item("tool_output", { type: "apply_patch_call_output", callId: "c1", status, output })];

function run(natives: unknown[]): { events: AgEvent[]; all: string } {
  const n = createOpenaiNormalizer({ invokeId: "i" });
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

/** What the SDK, OpenAI or a provider words: the natives, where it stands, and the code. */
const WORDED: [what: string, natives: Json[], type: string, by: (text: string) => Json, clean?: string][] = [
  ["a failed reply", [created, failed({ message: REASON, code: "server_error" })], "turn.error", (message) => ({ message, code: "server_error" })],
  ["the error event of the stream", [created, raw({ type: "error", message: REASON, code: "server_error", param: null })], "ext.openai.error", (message) => ({ message, code: "server_error" })],
  ["a call to a hosted server, HTTP", hosted("mcp_call", { type: "http_error", code: 401, message: REASON }), "tool.done", (errorText) => ({ outcome: "error", errorText })],
  ["a call to a hosted server, protocol", hosted("mcp_call", { type: "mcp_protocol_error", code: -32000, message: REASON }), "tool.done", (errorText) => ({ outcome: "error", errorText })],
  ["a listing of a hosted server", hosted("mcp_list_tools", REASON), "tool.done", (errorText) => ({ outcome: "error", errorText })],
  ["an image", hosted("image_generation_call", { type: "image_generation_user_error", message: REASON }), "tool.done", (errorText) => ({ outcome: "error", errorText })],
  ["a function tool, by the SDK's sentence", [created, added("c1", "look_up"), args("c1"), completed, answered(SDK_SAID)], "tool.done", (text) => ({ content: [{ type: "text", text }] }), SDK_SAID.replace(REASON, CLEAN)],
  ["a function tool, its sentence in a text part", [created, added("c1", "look_up"), args("c1"), completed, answered({ type: "text", text: SDK_SAID })], "tool.done", (text) => ({ content: [{ type: "text", text }] }), SDK_SAID.replace(REASON, CLEAN)],
  ["a shell tool, by its one entry with no exit code", shell([entry("", REASON, null)]), "tool.done", (text) => ({ outcome: "error", content: [{ type: "text", text }], structuredContent: [entry("", text, null)] })],
  ["a patch tool, by the status failed", patch("failed", REASON), "tool.done", (text) => ({ outcome: "error", content: [{ type: "text", text }] })],
  ["the notice of a failed reply that has no explanation", [created, failed({ message: REASON, code: "x", misalignment: { error_type: "other" } })], "text.delta", (delta) => ({ delta })],
];

describe("what the SDK, OpenAI or a provider says about a failure", () => {
  it.each(WORDED)("%s", (_, natives, type, by, clean = CLEAN) => {
    expect(one(run(natives).events, type)).toMatchObject(by(clean));
  });

  it("the error of a hosted call with no message gives its short facts, never the whole object", () => {
    const natives = hosted("mcp_call", { type: "http_error", code: 401, headers: { "x-any-name": KEY } });
    expect(one(run(natives).events, "tool.done")).toMatchObject({ errorText: '{"code":401,"type":"http_error"}' });
  });

  it("the SDK's own fixed sentences stay", () => {
    for (const text of ["An error occurred while running the tool.", "An error occurred while running the tool. Please try again.", "Tool 'look_up' timed out after 100ms."]) {
      expect(one(run([created, added("c1", "look_up"), args("c1"), completed, answered(text)]).events, "tool.done")).toMatchObject({ content: [{ type: "text", text }] });
    }
  });

  it("a reason that is a code stays as text and code; one that is none stays as the text only", () => {
    const cut = (reason: string): AgEvent | undefined => one(run([created, end("response.incomplete", { incomplete_details: { reason } })]).events, "turn.error");
    expect(cut("max_output_tokens")).toMatchObject({ message: "max_output_tokens", code: "max_output_tokens" });
    expect(cut("it was too long")).toMatchObject({ message: "it was too long" });
    expect(cut("it was too long")).not.toHaveProperty("code");
    // The native finish reason is never left out.
    expect(one(run([created, end("response.completed", { incomplete_details: { reason: "it was too long" } })]).events, "turn.done")).toMatchObject({ finishReasonRaw: "it was too long" });
  });
});

describe("what always goes out, without known forms of keys", () => {
  it("the answer of a hosted server's own tool", () => {
    const natives = hosted("mcp_call", { type: "mcp_tool_execution_error", content: [{ type: "text", text: "No city called Pari." }, { type: "text", text: REASON }] });
    expect(one(run(natives).events, "tool.done")).toMatchObject({ outcome: "error", errorText: `No city called Pari.\n${CLEAN}` });
  });

  it("a command that failed, and the app's own text for a failed run", () => {
    expect(one(run(shell([entry("out", REASON, 1)])).events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: `out\n${CLEAN}` }], structuredContent: [entry("out", CLEAN, 1)] });
    // With no output, or with no exit code, it is still the command's own text.
    expect(one(run(shell([entry("", REASON, 1)])).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: CLEAN }] });
    expect(one(run(shell([entry("out", REASON, null)])).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: `out\n${CLEAN}` }] });
    expect(one(run([created, { type: "__host_error__", code: "model_error", message: REASON }]).events, "turn.error")).toMatchObject({ message: CLEAN, code: "model_error" });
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

  it("why a call was refused, with every other word", () => {
    const call = [created, added("c1", "look_up"), args("c1"), completed];
    const computer = (message: string): Json => item("tool_output", { type: "computer_call_result", callId: "c1", output: { type: "computer_screenshot", data: "data:image/png;base64,AA==", providerData: { approvalStatus: "rejected", message } } });
    const repeated = (text: string): Json => item("message_output_created", { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] });
    for (const [said, seen] of [["Tool execution was not approved.", "Tool execution was not approved."], ["Please ask me first: error 5, token 7 ", "Please ask me first: error 5, token 7 "], [REASON, CLEAN]] as const) {
      for (const output of [said, { type: "text", text: said }, [{ type: "input_text", text: said }]]) {
        const { events, all } = run([...call, answered(output, "c1", {})]);
        expect(one(events, "tool.done")).toMatchObject({ content: [{ type: "text", text: seen }] });
        if (said !== seen) expect(all).not.toContain(said);
      }
      expect(one(run([created, completed, computer(said), repeated(said)]).events, "ext.openai.late-message")).toMatchObject({ text: seen });
    }
    expect(one(plain([...call, answered(REASON)]), "tool.done")).toMatchObject({ content: [{ type: "text", text: REASON }] });
  });

  it("a tool's ordinary output is not touched", () => {
    const text = "the page says: error 5, Authorization: see chapter 2";
    for (const natives of [[created, added("c1", "look_up"), args("c1"), completed, answered(text)], shell([entry(text, "", 0)]), patch("completed", text)]) expect(one(run(natives).events, "tool.done")).toMatchObject({ content: [{ type: "text", text }] });
  });
});

describe("a failure inside an event that is carried whole", () => {
  const carriedText = (natives: unknown[]): string => {
    const { events, all } = run(natives);
    expect(all).toContain("city service");
    return JSON.stringify(events.filter((e) => e.type === "ext.openai.unparsed" || e.type === "ext.openai.dropped-call"));
  };
  const live = Object.assign(new Error(REASON), { code: "ECONNRESET", headers: { "x-any-name": KEY } });
  const cases: [string, unknown[]][] = [
    ["an event of an unknown kind", [{ type: "later", keep: "K1", error: { message: REASON, code: "c0", headers: { "x-any-name": KEY } } }]],
    ["an exception in it", [{ type: "later", keep: "K1", nested: [{ error: live }] }]],
    ["a run item of an unknown name", [created, item("later", { type: "x", keep: "K1" }, { error: REASON })]],
  ];
  it.each(cases)("%s: only the failure is replaced", (_, natives) => {
    const carried = carriedText(natives);
    expect(carried).toContain("K1");
    expect(carried).not.toContain("x-any-name");
  });

  it("a part of a tool's result that carryToolImagesAndFiles carries", () => {
    const n = createOpenaiNormalizer({ invokeId: "i", carryToolImagesAndFiles: true });
    const natives = [created, added("c1", "look_up"), args("c1"), completed, answered([{ type: "odd", keep: "K1", error: { message: REASON } }])];
    expect(one(natives.flatMap((native) => n.push(native)), "ext.openai.unparsed")).toMatchObject({ part: { type: "odd", keep: "K1", error: { message: CLEAN } } });
  });

  /** An event of an unknown kind says why something failed under a name of its own. */
  const named = (name: string): Json => ({ type: "later", keep: "K1", [name]: REASON });
  const NAMED: [string, Json][] = [
    ...["last_error", "lastError", "error_message", "errorMessage", "failure_reason", "error"].map((name): [string, Json] => [name, named(name)]),
    ["details beside a failed status", { type: "later", keep: "K1", step: { status: "failed", details: REASON } }],
    ["the reason a reply is incomplete", { type: "later", keep: "K1", incomplete_details: { reason: REASON } }],
    ["an object with an error's name", { type: "later", keep: "K1", last: { name: "APIError", message: REASON, headers: { "x-any-name": KEY } } }],
  ];
  it.each(NAMED)("%s: its words go out without known forms of keys", (_, native) => {
    expect(carriedText([native])).toContain("K1");
  });

  // What the SDK wrote for a tool that threw, inside an event of an unknown kind.
  const RESULTS: [string, Json][] = [
    ["a function tool's sentence", { type: "function_call_result", output: SDK_SAID }],
    ["the sentence in a text part", { type: "function_call_result", output: [{ type: "input_text", text: SDK_SAID }] }],
    ["a shell result", { type: "shell_call_output", output: [entry("", REASON, null)] }],
    ["a patch result", { type: "apply_patch_call_output", status: "failed", output: REASON }],
  ];
  it.each(RESULTS)("%s: goes out without known forms of keys", (_, result) => {
    expect(carriedText([{ type: "later", keep: "K1", wrapped: [{ item: result }] }])).toContain("K1");
  });

  it("any other text in it loses known forms of keys, whatever its name says", () => {
    const native = (value: string): Json => ({ type: "later", note: value, list: [{ remark: value }] });
    expect(one(run([native(`Bearer ${KEY}`)]).events, "ext.openai.unparsed")).toMatchObject({ native: native("Bearer [removed]") });
    for (const text of ["heavy rain today", "Hello", ""]) expect(one(run([native(text)]).events, "ext.openai.unparsed")).toMatchObject({ native: native(text) });
    const plain = { type: "later", weather: { cause: "heavy rain today" }, incomplete_details: { reason: "max_output_tokens" } };
    expect(one(run([plain]).events, "ext.openai.unparsed")).toMatchObject({ native: plain });
  });

  it("an Error that the app made a host error of: its code, its usage, its guardrail, its message", () => {
    const error = Object.assign(new Error(REASON), { type: "__host_error__", code: "model_error", usage: { inputTokens: 3 }, guardrail: { type: "output", name: "g" }, headers: { "x-any-name": KEY } });
    const { events } = run([created, error]);
    expect(one(events, "turn.error")).toMatchObject({ code: "model_error", message: CLEAN, usage: { inputTokens: 3 } });
    expect(one(events, "guardrail.result")).toMatchObject({ guardrailName: "g", passed: false });
  });

  it("an exception that was handed over as an event", () => {
    expect(carriedText([live])).toContain(CLEAN);
  });

  it("a result that comes after its call was given up at a handoff", () => {
    const natives = [
      created, added("h", "transfer_to_b"), args("h"), added("c1", "look_up"), args("c1"), completed,
      item("handoff_requested", { type: "function_call", callId: "h", name: "transfer_to_b", arguments: "{}" }),
      item("handoff_occurred", { type: "function_call_result", callId: "h", name: "transfer_to_b", status: "completed", output: "B" }, { targetAgent: { name: "B" } }),
    ];
    expect(carriedText([...natives, answered(SDK_SAID)])).toContain(CLEAN);
    // The same sentence as a text part, and in a list beside an ordinary part.
    for (const output of [{ type: "text", text: SDK_SAID }, [{ type: "input_text", text: "ok 1" }, { type: "input_text", text: SDK_SAID }]]) {
      expect(carriedText([...natives, answered(output)])).toContain(CLEAN);
    }
    // The reason why a call did not run: no known form of a key, and every other word.
    const late = (mark: Json): unknown => plain([...natives, answered(REASON, "c1", mark)]).filter((e) => e.type === "ext.openai.dropped-call").at(-1);
    expect(late({})).toMatchObject({ result: { output: CLEAN } });
    expect(late(RAN)).toMatchObject({ result: { output: REASON } });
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
    expect(one(run([created, added("c1", "look_up"), args("c1"), completed, answered(text)]).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: INVALID_REQUEST_TEXT }] });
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
    const n = createOpenaiNormalizer({ invokeId: "i", carryToolImagesAndFiles: true });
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
      const n = createOpenaiNormalizer({ invokeId: "i", carryToolImagesAndFiles: true });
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
  for (const status of ["failed", "incomplete"]) {
    it(`${status}: its text goes out without known forms of keys`, () => {
      for (const secret of SECRETS) {
        const done = one(run(call("mcp_call", status, `db7 said no: ${secret} is over its limit`)).events, "tool.done");
        expect(done).toMatchObject({ outcome: "error", isError: true });
        expect(JSON.stringify(done)).toMatch(/db7 said no: .*\[removed\]/);
      }
    });
  }

  it("the same beside an error, and with an error alone as the sign", () => {
    for (const status of ["failed", "completed"]) {
      const { events } = run(call("mcp_call", status, REASON, { error: { type: "http_error", code: 500, message: REASON } }));
      expect(one(events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: CLEAN }], errorText: CLEAN });
    }
  });

  it("the data of an image that was cut short stays, and a text in its place loses the key", () => {
    const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    expect(one(run(call("image_generation_call", "incomplete", data)).events, "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: data }] });
    expect(one(run(call("image_generation_call", "failed", REASON)).events, "tool.done")).toMatchObject({ content: [{ type: "text", text: CLEAN }] });
  });

  it("control: what a call that went well gave back is untouched, and so is one in a state that is no failure", () => {
    for (const status of ["completed", "calling"]) {
      for (const secret of SECRETS) {
        const text = `the page says: ${secret}\n`;
        expect(one(plain(call("mcp_call", status, text)), "tool.done")).toMatchObject({ outcome: "ok", content: [{ type: "text", text }] });
      }
    }
  });
});

describe("a result that is marked as cut short, or of which one command failed", () => {
  const cutFunction = (output: JsonValue, status = "incomplete"): Json[] => [created, added("c1", "look_up"), args("c1"), completed, item("tool_output", { type: "function_call_result", callId: "c1", name: "look_up", status, output }, RAN)];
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
