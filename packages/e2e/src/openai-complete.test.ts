/**
 * How a run ended, and its checked answer, by the app's report: on the real Agents SDK with a scripted
 * model. The SDK's stream has only the text of an answer, never the value it has checked.
 */
import { describe, expect, it } from "vitest";
import { Agent, handoff, run, setTracingDisabled, tool } from "@openai/agents";
import { type AgEvent, type AgTurnRecord, Reducer } from "@silverprotocol/core";
import { createOpenaiNormalizer, OPENAI_HOST_ASK, OPENAI_HOST_COMPLETE } from "@silverprotocol/openai-agents";
import { askOf } from "./openai-ask-ids.js";
import { z } from "zod";

setTracingDisabled(true);

type Item = { [k: string]: unknown };
type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;
const says = (text: string): Item[] => [{ type: "message", id: `m_${text}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }];
const call = (name: string): Item[] => [{ type: "function_call", id: `fc_${name}`, callId: name, name, arguments: "{}", status: "completed" }];
let models = 0;
/** The rounds as the API's own events, so that the text streams. */
function model(...replies: Item[][]): Model {
  const stem = `r${++models}_`;
  let count = 0;
  const made = {
    getResponse: () => Promise.reject(new Error("not used")),
    async *getStreamedResponse() {
      const id = `${stem}${++count}`;
      const output = replies.shift() ?? [];
      const usage = { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
      const raw = (event: Item) => ({ type: "model", event });
      yield raw({ type: "response.created", response: { id } });
      for (const item of output) {
        const [part] = Array.isArray(item["content"]) ? (item["content"] as Item[]) : [];
        if (part !== undefined) yield raw({ type: "response.output_text.delta", item_id: item["id"], delta: part["text"] });
        else yield raw({ type: "response.output_item.added", item: { type: "function_call", id: item["id"], call_id: item["callId"], name: item["name"], arguments: "" } });
      }
      yield raw({ type: "response.completed", response: { id, status: "completed", output: output.filter((item) => item["type"] === "message"), usage } });
      yield { type: "response_done", response: { id, output, usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11, inputTokensDetails: {}, outputTokensDetails: {} } } };
    },
  };
  return made as unknown as Model;
}

type Ending = (n: ReturnType<typeof createOpenaiNormalizer>, stream: { finalOutput?: unknown }, error: unknown) => AgEvent[];
/** What the README says an app does at the end. */
const reports: Ending = (n, stream, error) =>
  error === undefined ? n.push({ type: OPENAI_HOST_COMPLETE, result: stream.finalOutput as never }) : n.push({ type: "__host_error__", code: "run_failed", message: "The run failed." });
async function fold(agent: Agent<never, never>, ending: Ending = reports, hostCompletion = true) {
  const n = createOpenaiNormalizer({ invokeId: "i", ...(hostCompletion ? { hostCompletion } : {}) });
  const events: AgEvent[] = [];
  const stream = await run(agent as never as Agent, "x", { stream: true });
  let error: unknown;
  try {
    for await (const e of stream) events.push(...n.push(e as never));
    await stream.completed;
  } catch (e) {
    error = e;
  }
  const before = events.length;
  events.push(...ending(n, stream, error), ...n.flush());
  const reducer = new Reducer();
  for (const e of events) reducer.push(e);
  expect(reducer.needsResync).toBe(false);
  return { events, before, turns: reducer.result().turns as AgTurnRecord[], messages: reducer.result().messages };
}
const answer = (text: string, more: object = {}) => new Agent({ name: "A", model: model(says(text)), outputType: z.object({ n: z.number(), unit: z.string().default("kg") }), ...more }) as never;
const SUCCESS = { type: "success", result: { n: 3, unit: "kg" } };

describe("the checked answer of a run", () => {
  it("is on the turn, as the SDK checked it, and not as the model wrote it", async () => {
    const { turns, messages } = await fold(answer('{"n":3}'));
    expect(turns).toMatchObject([{ outcome: SUCCESS, usage: { inputTokens: 10 } }]);
    expect(messages.at(-1)?.content).toMatchObject([{ type: "text", text: '{"n":3}' }]);
  });

  it("goes on the one turn of the run, which stays open after a tool's reply", async () => {
    const look = tool({ name: "look", description: "d", parameters: z.object({}), execute: () => Promise.resolve("R") });
    const { turns, events, before } = await fold(answer("", { model: model(call("look"), says('{"n":3}')), tools: [look] }));
    expect(turns.map(({ outcome }) => outcome)).toEqual([SUCCESS]);
    expect(events.slice(0, before).filter((e) => e.type === "turn.done")).toEqual([]);
  });

  it("after a handoff it goes on the turn of the run, not the nested one", async () => {
    const second = new Agent({ name: "B", model: model(says("yes")) });
    const { turns } = await fold(new Agent({ name: "A", model: model(call("transfer_to_B")), handoffs: [handoff(second)] }) as never);
    expect(turns.filter(({ outcome }) => outcome?.type === "success" && outcome.result !== undefined)).toMatchObject([{ outcome: { result: "yes" } }]);
    expect(turns.filter((t) => t.parentTurnId === undefined)).toHaveLength(1);
  });

  it("can be a tool's result, where the agent stops at its first tool", async () => {
    const look = tool({ name: "look", description: "d", parameters: z.object({}), execute: () => Promise.resolve("R") });
    const { turns } = await fold(new Agent({ name: "A", model: model(call("look")), tools: [look], toolUseBehavior: "stop_on_first_tool" }) as never);
    expect(turns).toMatchObject([{ outcome: { type: "success", result: "R" } }]);
  });

  it("goes on the turn, also when the result of an earlier reply comes after the last one began", () => {
    const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
    const raw = (event: Item) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
    const done = (id: string) => raw({ type: "response.completed", response: { id, status: "completed", output: [] } });
    const late = { type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "function_call_result", callId: "c", name: "look", status: "completed", output: "R" } } };
    const events = [raw({ type: "response.created", response: { id: "a" } }), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "look", arguments: "" } }), done("a"), raw({ type: "response.created", response: { id: "b" } }), done("b"), late, { type: OPENAI_HOST_COMPLETE, result: 1 }].flatMap((e) => n.push(e as never));
    expect(events.flatMap((e) => (e.type === "turn.done" ? [[e.turnId, e.outcome]] : []))).toEqual([["turn_a", { type: "success", result: 1 }]]);
  });

  it("one that doesn't fit the schema: the same turn has failed, and the text stays", async () => {
    const { turns, messages } = await fold(answer('{"n":"three"}'));
    expect(turns).toMatchObject([{ outcome: { type: "error", code: "run_failed" }, usage: { inputTokens: 10 } }]);
    expect(messages.at(-1)?.content).toMatchObject([{ type: "text", text: '{"n":"three"}' }]);
  });
});

describe("the end of a run without a report of success", () => {
  it("stopped, and never told: the turn is cut off, not a success", async () => {
    expect((await fold(answer('{"n":3}'), (n) => n.push({ type: "__host_cancelled__" }))).turns).toMatchObject([{ outcome: { type: "aborted", reason: "cancelled" } }]);
    expect((await fold(answer('{"n":3}'), () => [])).turns).toMatchObject([{ outcome: { type: "aborted", reason: "stream-truncated" } }]);
  });

  it("a report after a stop, a second one, and one of another shape change nothing", async () => {
    const done = { type: OPENAI_HOST_COMPLETE, result: 1 };
    expect((await fold(answer('{"n":3}'), (n) => [...n.push({ type: "__host_cancelled__" }), ...n.push(done)])).turns).toMatchObject([{ outcome: { type: "aborted" } }]);
    expect((await fold(answer('{"n":3}'), (n) => [...n.push(done), ...n.push({ ...done, result: 2 })])).turns).toMatchObject([{ outcome: { type: "success", result: 1 } }]);
    expect((await fold(answer('{"n":3}'), (n) => { const wrong = n.push({ type: "__host_denied__" }); expect(wrong.filter((e) => e.type === "error")).toMatchObject([{ code: "malformed_host_report" }]); return [...wrong, ...n.push(done)]; })).turns).toMatchObject([{ outcome: { type: "success", result: 1 } }]);
  });

  it("a question reported after a stop is not asked any more", async () => {
    const { events, turns } = await fold(answer('{"n":3}'), (n) => [...n.push({ type: "__host_cancelled__" }), ...n.push({ type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval" } })]);
    expect(events.filter((e) => e.type === "hitl.ask" || e.type === "ext.openai.unparsed")).toMatchObject([{ type: "ext.openai.unparsed", unit: "event", reason: "unplaced", name: OPENAI_HOST_ASK }]);
    expect(turns).toMatchObject([{ outcome: { type: "aborted", reason: "cancelled" } }]);
  });

  it("a pause stays a pause", async () => {
    const look = tool({ name: "look", description: "d", parameters: z.object({}), needsApproval: true, execute: () => Promise.resolve("R") });
    const { turns } = await fold(new Agent({ name: "A", model: model(call("look")), tools: [look] }) as never, (n) => n.push({ type: OPENAI_HOST_COMPLETE }));
    expect(turns).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: askOf("look") }] } }]);
  });

  it("without the option nothing changes: the turn closes with the reply, and the report adds nothing", async () => {
    const { turns, events, before } = await fold(answer('{"n":3}'), reports, false);
    expect(turns.map(({ outcome }) => outcome)).toEqual([{ type: "success" }]);
    expect(events).toHaveLength(before);
  });
});

describe("an error after an error", () => {
  const raw = (event: Item) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
  const mine = (code: string) => ({ type: "__host_error__", code, message: "The run failed." });
  const end = (...natives: unknown[]) => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const reducer = new Reducer();
    for (const e of [...natives.flatMap((x) => n.push(x as never)), ...n.flush()]) reducer.push(e);
    expect(reducer.needsResync).toBe(false);
    return reducer.result().turns.map(({ outcome }) => (outcome?.type === "error" ? outcome.code : outcome?.type));
  };
  const created = (id: string) => raw({ type: "response.created", response: { id } });

  const ends = (...natives: unknown[]) => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    return [...natives.flatMap((x) => n.push(x as never)), ...n.flush()].filter((e) => /^(turn\.(done|error|abort)|ext\.openai\.unparsed|error)$/.test(e.type));
  };
  const cutBy = (reason: string) => raw({ type: "response.incomplete", response: { id: "a", incomplete_details: { reason }, output: [] } });

  it("a turn that the API's own end has closed keeps it, and the app's error gets a turn of its own", () => {
    expect(end(created("a"), raw({ type: "response.failed", response: { id: "a", error: { code: "rate_limit_exceeded", message: "x" } } }), mine("mine"))).toEqual(["rate_limit_exceeded", "mine"]);
    const error = { type: "turn.error", code: "mine", message: "The run failed." };
    expect(ends(created("a"), cutBy("max_output_tokens"), mine("mine"))).toMatchObject([{ type: "turn.done", outcome: { type: "error", code: "max_output_tokens" }, finishReason: "token_limit" }, error]);
    expect(ends(created("a"), cutBy("content_filter"), mine("mine"))).toMatchObject([{ type: "turn.done", outcome: { type: "error" }, finishReason: "safety_blocked" }, error]);
    // It need not be reported: the cut has said it all.
    expect(ends(created("a"), cutBy("max_output_tokens"))).toHaveLength(1);
    expect(end(created("a"), cutBy("content_filter"), created("b"), mine("mine"))).toEqual(["content_filter", "mine"]);
  });

  it("no turn closes as a success over a question that the server has reported", () => {
    const search = { type: "web_search_call", id: "ws", status: "completed", action: { type: "search", query: "q" } };
    const text = { type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Hi" }] };
    const whole = raw({ type: "response.completed", response: { id: "a", status: "completed", output: [search, text] } });
    const ran = { type: "run_item_stream_event", name: "tool_called", item: { rawItem: { type: "hosted_tool_call", id: "ws", name: "web_search_call", status: "completed", providerData: search } } };
    const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval" } };
    const said = { type: "run_item_stream_event", name: "message_output_created", item: { rawItem: { ...text, status: "completed" } } };
    expect(ends(created("a"), whole, ran, said)).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(ends(created("a"), whole, ask, ran, said)).toMatchObject([{ type: "turn.done", outcome: { type: "paused", asks: [{ askId: "q" }] }, finishReason: "paused" }]);
  });

  it("a question that the app reports as answered is over, and another one stays", () => {
    const ask = (askId: string) => ({ type: OPENAI_HOST_ASK, ask: { askId, kind: "approval" } });
    const answered = (askId: string) => ({ type: "__host_ask_end__", askId });
    const whole = raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } });
    const end = { type: OPENAI_HOST_COMPLETE };
    expect(ends(created("a"), whole, ask("q"), answered("q"), end)).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    // Said after the end of the run: the word on the end counts then.
    expect(ends(created("a"), whole, ask("q"), end, answered("q"))).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    expect(ends(created("a"), whole, ask("q"), ask("p"), answered("q"), end)).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "p" }] } }]);
    expect(ends(created("a"), whole, ask("q"), answered("other"), end)).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "q" }] } }]);
  });

  it("a question of the app's ends with the run that is stopped or fails, whoever says that it failed", () => {
    const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval" } };
    const whole = raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } });
    expect(ends(created("a"), whole, ask, { type: "__host_cancelled__" })).toMatchObject([{ type: "turn.abort", reason: "cancelled" }]);
    const during = { type: OPENAI_HOST_ASK, ask: { askId: "p", kind: "approval", duringRun: true } };
    expect(ends(created("a"), whole, during, mine("mine"))).toMatchObject([{ type: "turn.error", code: "mine" }]);
    for (const [end, code] of [[mine("mine"), "mine"], [raw({ type: "response.failed", response: { id: "a", error: { code: "server_error", message: "x" } } }), "server_error"]] as const) {
      for (const asks of [[ask], [during], [ask, during]]) {
        const failed = ends(created("a"), ...asks, end);
        expect(failed).toMatchObject([{ type: "turn.error", code }]);
        expect(failed).toHaveLength(1);
      }
    }
    // Control: an approval that the SDK's saved run holds can be answered later, so that turn waits.
    const call = raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } });
    const asked = { type: "run_item_stream_event", name: "tool_approval_requested", item: { rawItem: { type: "function_call", callId: "c", name: "pay", arguments: "{}" } } };
    expect(ends(created("a"), call, whole, asked, ask, { type: "__host_cancelled__" })).toMatchObject([{ type: "turn.done", outcome: { type: "paused", asks: [{ askId: askOf("c") }] } }]);
  });

  it("a question after a run that failed or was stopped is not asked, and the app is told", () => {
    const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval", message: "a secret question" } };
    const failed = raw({ type: "response.failed", response: { id: "a", error: { code: "server_error", message: "x" } } });
    const told = { type: "ext.openai.unparsed", unit: "event", reason: "unplaced", name: OPENAI_HOST_ASK };
    for (const [end, close] of [[failed, "turn.error"], [mine("mine"), "turn.error"], [{ type: "__host_cancelled__" }, "turn.abort"]] as const) {
      const events = ends(created("a"), end, ask);
      expect(events).toMatchObject([{ type: close }, told]);
      expect(events).toHaveLength(2);
      expect(JSON.stringify(events)).not.toContain("secret");
      // The same one can come again under its id, when a new reply has begun.
      if (end === failed) expect(ends(created("a"), end, ask, created("b"), ask).at(-1)).toMatchObject({ outcome: { type: "paused", asks: [{ askId: "q" }] } });
    }
    // The same after a stream that was cut off and closed as such.
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const reducer = new Reducer();
    const events = [...n.push(created("a")), ...n.flush(), ...n.push(ask), ...n.flush()];
    for (const e of events) reducer.push(e);
    expect(events.filter((e) => /^(turn\.(done|error|abort)|error|ext\.openai\.unparsed)$/.test(e.type))).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }, told]);
    expect(reducer.needsResync).toBe(false);
  });

  it("a report under an ask id that has been asked leaves one sign, also when the stream has shown it", () => {
    const report = { type: OPENAI_HOST_ASK, ask: { askId: "approval_c", kind: "approval", toolCallId: "c" } };
    const call = raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } });
    const asked = { type: "run_item_stream_event", name: "tool_approval_requested", item: { rawItem: { type: "function_call", callId: "c", name: "pay", arguments: "{}" } } };
    const whole = raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } });
    const paused = { type: "turn.done", outcome: { type: "paused", asks: [{ askId: askOf("c") }] } };
    const sign = { type: "ext.openai.unparsed", unit: "event", reason: "unplaced", name: OPENAI_HOST_ASK };
    expect(ends(created("a"), call, whole, asked, report)).toMatchObject([sign, paused]);
    expect(ends(created("a"), call, whole, asked, report, report)).toMatchObject([sign, sign, paused]);
    // Reported only after the end of the stream: the closed turn has named it, and no second one waits for it.
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const events = [...[created("a"), call, whole, asked].flatMap((e) => n.push(e as never)), ...n.flush(), ...n.push(report as never), ...n.flush()];
    expect(events.filter((e) => e.type === "turn.start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
    expect(events.filter((e) => e.type === "turn.done")).toMatchObject([paused]);
    expect(ends(created("a"), report, report)).toMatchObject([sign, paused]);
  });

  it("a tool of the app's MCP server failed if the app says so, and only then", () => {
    const step = [created("a"), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } })];
    const closed = (customData: unknown, output: unknown = "no: Bearer Fake7739abcdef0123") =>
      (step as unknown[]).concat([{ type: "run_item_stream_event", name: "tool_output", item: { output, executionStatus: "executed", customData, rawItem: { type: "function_call_result", callId: "c", name: "pay", status: "completed", output } } }]);
    const done = (natives: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      return natives.flatMap((e) => n.push(e as never)).find((e) => e.type === "tool.done");
    };
    expect(done(closed({ isError: true, structuredContent: { a: 1 } }))).toMatchObject({ outcome: "error", isError: true, structuredContent: { a: 1 }, content: [{ type: "text", text: "no: Bearer [removed]" }] });
    for (const other of [undefined, {}, { isError: false }, { isError: "true" }, { isError: 1 }, { _meta: { isError: true } }, { structuredContent: { isError: true } }]) {
      expect(done(closed(other))).toMatchObject({ outcome: "ok", isError: false, content: [{ text: "no: Bearer Fake7739abcdef0123" }] });
    }
    // The data beside its text loses known forms of keys as well; what a provider sealed stays, and so does all of a success.
    const KEY = "Bearer Fake7739abcdef0123";
    const SEAL = `gAAA/sk-${"abcdefghijklmnopqrstuvwxyz0123"}`;
    const beside = { structuredContent: { why: [KEY, SEAL], n: 1, signature: SEAL, encryptedContent: SEAL, encrypted_note: KEY }, _meta: { ui: { note: KEY, signature: `sk-proj-${"Fake7739abcdef0123456789"}` }, encrypted_index: SEAL } };
    const kept = { why: ["Bearer [removed]", "gAAA/[removed]"], n: 1, signature: SEAL, encryptedContent: SEAL, encrypted_note: "Bearer [removed]" };
    expect(done(closed({ isError: true, ...beside }))).toMatchObject({ structuredContent: kept, uiData: kept, _meta: { ui: { note: "Bearer [removed]", signature: "[removed]" }, encrypted_index: SEAL } });
    expect(done(closed(beside))).toMatchObject({ outcome: "ok", structuredContent: beside.structuredContent, uiData: beside.structuredContent, _meta: beside._meta });
    // What the tool itself returned says nothing.
    expect(done(closed(undefined, '{"isError":true}'))).toMatchObject({ outcome: "ok" });
  });

  it("an error of the app's that can't be read leaves a notice, and the run goes on", () => {
    const delta = raw({ type: "response.output_text.delta", item_id: "m", delta: "Hi" });
    const end = raw({ type: "response.completed", response: { id: "a", status: "completed", output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }] } });
    const after = (report: unknown) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      return [...[created("a"), report, delta, end].flatMap((e) => n.push(e as never)), ...n.flush()].filter((e) => /^(text\.delta|turn\.(done|error|abort)|ext\.openai\.unparsed)$/.test(e.type));
    };
    for (const report of [{ type: "__host_error__", message: "no code" }, { type: "__host_error__", code: "c" }, { type: "__host_error__", code: { a: 1 }, message: "x" }]) {
      expect(after(report)).toMatchObject([{ type: "ext.openai.unparsed", reason: "malformed" }, { type: "text.delta" }, { type: "turn.done", outcome: { type: "success" } }]);
    }
    expect(after({ type: "__host_error__", code: "c", message: "x" })).toMatchObject([{ type: "turn.error" }, { type: "ext.openai.unparsed", reason: "unplaced" }, { type: "ext.openai.unparsed", reason: "unplaced" }]);
  });

  it("a question with no turn open has a turn of its own; one that a run waits in is that run's", () => {
    const ask = (own: object = {}) => ({ type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval", ...own } });
    const reply = raw({ type: "response.completed", response: { id: "a", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }] } });
    const run = [created("a"), raw({ type: "response.output_text.delta", item_id: "m", delta: "Hi" }), reply, { type: OPENAI_HOST_COMPLETE, result: "Hi" }];
    const paused = { type: "turn.done", outcome: { type: "paused", asks: [{ askId: "q" }] } };
    const own = ends(ask(), ...run);
    expect(own).toMatchObject([paused, { type: "turn.done", outcome: { type: "success" }, usage: { totalTokens: 2 } }]);
    expect(own[0]).not.toHaveProperty("usage");
    const during = ask({ duringRun: true });
    const over = { type: "__host_ask_end__", askId: "q" };
    for (const order of [[during, ...run.slice(0, 3), over, run[3]], [run[0], during, ...run.slice(1, 3), over, run[3]]]) expect(ends(...order)).toMatchObject([{ type: "turn.done", outcome: { type: "success" }, usage: { totalTokens: 2 } }]);
    expect(ends(during, ...run)).toMatchObject([{ ...paused, usage: { totalTokens: 2 } }]);
    expect(ends(during)).toMatchObject([paused]);
    // After a run that has closed, it is no part of the next one.
    const again = [created("b"), raw({ type: "response.output_text.delta", item_id: "m2", delta: "Yo" }), raw({ type: "response.completed", response: { id: "b", status: "completed", output: [{ type: "message", id: "m2", role: "assistant", content: [{ type: "output_text", text: "Yo" }] }] } }), { type: OPENAI_HOST_COMPLETE, result: "Yo" }];
    expect(ends(...run, during, ...again)).toMatchObject([{ outcome: { type: "success" } }, paused, { outcome: { type: "success" } }]);
    // A question that has ended before a run: only the app's word makes its turn a success.
    for (const own of [ask(), during]) {
      expect(ends(own, over)).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }]);
      expect(ends(own, over, { type: OPENAI_HOST_COMPLETE })).toMatchObject([{ type: "turn.done", outcome: { type: "success" } }]);
    }
    const ended = ends(ask(), over, ...run);
    expect(ended[0]).not.toHaveProperty("usage");
    expect(ended).toMatchObject([{ outcome: { type: "success" }, finishReason: "unknown" }, { outcome: { type: "success" }, usage: { totalTokens: 2 } }]);
    expect(ends(ask(), over, { type: OPENAI_HOST_COMPLETE }, ...run)).toMatchObject([{ outcome: { type: "success" } }, { outcome: { type: "success" }, usage: { totalTokens: 2 } }]);
    // Beside a plain question: that one's turn is no run's, and closes first.
    const plain = { type: OPENAI_HOST_ASK, ask: { askId: "p", kind: "approval" } };
    expect(ends(plain, during, ...run)).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "p" }] } }, { outcome: { type: "paused", asks: [{ askId: "q" }] }, usage: { totalTokens: 2 } }]);
    // A run that fails at once ends the question that it waited in. One with a turn of its own still waits.
    const failed = { type: "turn.error", code: "c" };
    const fails = { type: "__host_error__", code: "c", message: "m" };
    expect(ends(during, fails)).toMatchObject([failed]);
    expect(ends(plain, fails)).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "p" }] } }, failed]);
    // An error that can't be read says nothing, and closes nothing.
    expect(ends(plain, { type: "__host_error__" }, { type: "__host_ask_end__", askId: "p" }, { type: OPENAI_HOST_COMPLETE })).toMatchObject([{ type: "ext.openai.unparsed" }, { outcome: { type: "success" } }]);
    // The question changes nothing of the run after it, also where this package makes the ids.
    const result = { type: "run_item_stream_event", name: "tool_output", item: { executionStatus: "executed", rawItem: { type: "function_call_result", callId: "old", name: "pay", status: "completed", output: "ok" } } };
    const other = { type: "raw_model_stream_event", data: { type: "response_done", response: { id: "x", output: [{ type: "message", id: "x", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }] } } };
    for (const stream of [run, [result, ...run], [other, run[3]]]) {
      const all = (natives: unknown[]) => {
        const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
        return [...natives.flatMap((e) => n.push(e as never)), ...n.flush()].map(({ seq: _, ...e }) => e);
      };
      expect(all([plain, ...stream]).slice(3)).toEqual(all(stream));
    }
  });

  it("an end of a question that can't be read leaves one sign, and the question stays open", () => {
    const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval" } };
    const throws = Object.defineProperty({ type: "__host_ask_end__" }, "askId", { enumerable: true, get: () => { throw new Error("a secret"); } });
    for (const end of [{ type: "__host_ask_end__" }, { type: "__host_ask_end__", askId: 5, note: "a secret" }, { type: "__host_ask_end__", askId: null }, throws]) {
      const n = createOpenaiNormalizer({ invokeId: "i", carryOriginal: true, carryErrorText: true });
      const events = [...[created("a"), ask, end].flatMap((e) => n.push(e as never)), ...n.flush()];
      expect(events.filter((e) => e.type === "error" || e.type === "ext.openai.unparsed")).toMatchObject([{ type: "ext.openai.unparsed", unit: "event", reason: "malformed", name: "__host_ask_end__" }]);
      expect(JSON.stringify(events)).not.toContain("secret");
      expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [{ askId: "q" }] } });
    }
    // One that names no open question gives nothing.
    expect(ends(created("a"), ask, { type: "__host_ask_end__", askId: "other" })).toMatchObject([{ outcome: { type: "paused" } }]);
  });

  it("a question about a call that has its result is not asked", () => {
    const step = [created("a"), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [{ type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "{}" }] } })];
    const result = { type: "run_item_stream_event", name: "tool_output", item: { executionStatus: "executed", rawItem: { type: "function_call_result", callId: "c", name: "pay", status: "completed", output: "ok" } } };
    const late = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval", toolCallId: "c" } };
    expect(ends(...step, result, late)).toMatchObject([{ type: "ext.openai.unparsed", reason: "unplaced" }, { type: "turn.abort" }]);
    expect(ends(...step, late)).toMatchObject([{ outcome: { type: "paused" } }]);
  });

  it("a request that the stream shows twice is asked once, and another one under its id leaves a sign", () => {
    const step = [created("a"), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } })];
    const asks = (args: string) => ({ type: "run_item_stream_event", name: "tool_approval_requested", item: { rawItem: { type: "function_call", callId: "c", name: "pay", arguments: args } } });
    const seen = (...natives: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      return [...[...step, ...natives].flatMap((e) => n.push(e as never)), ...n.flush()].filter((e) => /^(hitl\.ask|turn\.done|ext\.openai\.unparsed)$/.test(e.type));
    };
    const [ask, paused] = [{ type: "hitl.ask", askId: askOf("c") }, { type: "turn.done", outcome: { type: "paused", asks: [{ askId: askOf("c") }] } }];
    expect(seen(asks("{}"), asks("{}"))).toMatchObject([ask, paused]);
    expect(seen(asks("{}"), asks('{"n":2}'))).toMatchObject([ask, { type: "ext.openai.unparsed", reason: "unplaced", name: "tool_approval_requested" }, paused]);
    // The app reported it first, or after it, under an id that it made by hand as earlier versions said: asked once, too.
    const byHand = { type: OPENAI_HOST_ASK, ask: { askId: "approval_c", kind: "approval", toolCallId: "c" } };
    expect(seen(asks("{}"), byHand)).toMatchObject([ask, { type: "ext.openai.unparsed", reason: "unplaced", name: OPENAI_HOST_ASK }, paused]);
    expect(seen({ type: OPENAI_HOST_ASK, ask: { askId: "approval_c", kind: "approval", toolCallId: "c" } }, asks("{}"))).toMatchObject([ask, paused]);
  });

  it("a second result for one call leaves a sign, and the first one stands", () => {
    const step = [created("a"), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } })];
    const result = (output: string) => ({ type: "run_item_stream_event", name: "tool_output", item: { executionStatus: "executed", rawItem: { type: "function_call_result", callId: "c", name: "pay", status: "completed", output } } });
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const reducer = new Reducer();
    const events = [...[...step, result("first"), result("second"), { type: OPENAI_HOST_COMPLETE }].flatMap((e) => n.push(e as never)), ...n.flush()];
    for (const e of events) reducer.push(e);
    expect(reducer.needsResync).toBe(false);
    expect(events.filter((e) => e.type === "tool.done")).toMatchObject([{ content: [{ text: "first" }] }]);
    expect(events.filter((e) => e.type.startsWith("ext."))).toMatchObject([{ type: "ext.openai.unparsed", reason: "unplaced", name: "function_call_result" }]);
    expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "success" } });
  });

  it("the result of its call ends a question that the app has reported", () => {
    const step = [created("a"), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } })];
    const output = "R";
    const result = { type: "run_item_stream_event", name: "tool_output", item: { executionStatus: "executed", rawItem: { type: "function_call_result", callId: "c", name: "pay", status: "completed", output } } };
    const ask = (toolCallId: string) => ({ type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "form", toolCallId } });
    const close = (asked: unknown) => {
      const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
      return [...[...step, asked, result, { type: OPENAI_HOST_COMPLETE }].flatMap((e) => n.push(e as never)), ...n.flush()].filter((e) => e.type === "turn.done");
    };
    expect(close(ask("c"))).toMatchObject([{ outcome: { type: "success" } }]);
    expect(close(ask("another"))).toMatchObject([{ outcome: { type: "paused", asks: [{ askId: "q" }] } }]); // the control
  });

  it("a reply that ended for a reason nobody knows, or for none, closes as done and says so", () => {
    const text = raw({ type: "response.output_text.delta", item_id: "m", delta: "Hi" });
    expect(ends(created("a"), text, cutBy("zz_reason"))).toMatchObject([{ type: "turn.done", outcome: { type: "error", code: "zz_reason" }, finishReason: "unknown", finishReasonRaw: "zz_reason" }]);
    expect(ends(created("a"), text, raw({ type: "response.incomplete", response: { id: "a", status: "incomplete", output: [] } }))).toMatchObject([{ type: "turn.done", outcome: { type: "error", message: "incomplete" }, finishReason: "unknown" }]);
    // The control: a run that failed, whatever else the reply says.
    for (const status of ["failed", "cancelled"]) expect(ends(created("a"), text, raw({ type: "response.completed", response: { id: "a", status, incomplete_details: { reason: "zz_reason" }, output: [] } }))).toMatchObject([{ type: "turn.error", code: status }]);
  });

  it("a reply that a filter ended says so by its code, as one that the length limit cut", () => {
    for (const reason of ["content_filter", "max_output_tokens"]) expect(ends(created("a"), cutBy(reason))).toMatchObject([{ type: "turn.done", outcome: { type: "error", message: reason, code: reason } }]);
  });

  it("what the stream still brings after the app has reported a failure opens nothing", () => {
    const step = [created("a"), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } })];
    const output = "R";
    const rest = [{ type: "run_item_stream_event", name: "tool_output", item: { executionStatus: "executed", rawItem: { type: "function_call_result", callId: "c", name: "pay", status: "completed", output } } }, created("b"), raw({ type: "response.output_text.delta", item_id: "m", delta: "Hi" }), raw({ type: "response.completed", response: { id: "b", status: "completed", output: [] } })];
    for (let i = 0; i <= step.length; i++) {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const reducer = new Reducer();
      const events = [...[...step.slice(0, i), mine("mine"), ...step.slice(i), ...rest].flatMap((e) => n.push(e as never)), ...n.flush()];
      for (const e of events) reducer.push(e);
      expect(reducer.needsResync).toBe(false);
      expect(reducer.result().turns).toMatchObject([{ outcome: { type: "error", code: "mine" } }]);
      const at = events.findIndex((e) => e.type === "turn.error");
      expect(events.slice(at + 1).every((e) => e.type === "ext.openai.unparsed" && e.reason === "unplaced")).toBe(true);
      expect(events.slice(at + 1)).toHaveLength(step.length - i + rest.length);
    }
  });

  it("a call names the approval that released it, and a handoff's nested turn its call", () => {
    const released = (approval_request_id: unknown) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const call = { type: "hosted_tool_call", id: "mc", name: "mcp_call", status: "completed", output: "o", providerData: { type: "mcp_call", name: "find", server_label: "crm", arguments: "{}", status: "completed", approval_request_id } };
      const events = [created("a"), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [{ type: "mcp_call", id: "mc" }] } }), { type: "run_item_stream_event", name: "tool_called", item: { rawItem: call } }].flatMap((e) => n.push(e as never));
      return events.find((e) => e.type === "tool.start");
    };
    expect(released("mcpr_1")).toMatchObject({ toolCallId: "mc", approvalCallId: "mcpr_1" });
    for (const none of [undefined, null, "", 5]) expect(released(none)).not.toHaveProperty("approvalCallId");
    const step = [created("a"), raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } })];
    const handoff = { type: "run_item_stream_event", name: "handoff_requested", item: { rawItem: { type: "function_call", callId: "c", name: "pay", arguments: "{}" } } };
    const nested = (natives: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      return natives.flatMap((e) => n.push(e as never)).find((e) => e.type === "subagent.start");
    };
    expect(nested([...step, handoff])).toMatchObject({ parentTurnId: "turn_a", toolCallId: "c" });
    expect(nested([handoff])).not.toHaveProperty("toolCallId"); // its call was in an earlier run
  });

  it("a reply that a filter ended while an approval waits closes as paused, with the filter's reason", () => {
    const call = raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } });
    const asked = { type: "run_item_stream_event", name: "tool_approval_requested", item: { rawItem: { type: "function_call", callId: "c", name: "pay", arguments: "{}" } } };
    expect(ends(created("a"), call, cutBy("content_filter"), asked)).toMatchObject([{ type: "turn.done", outcome: { type: "paused", asks: [{ askId: askOf("c") }] }, finishReason: "safety_blocked", safety: [{ blocked: true }] }]);
  });

  it("the app can name the agent that begins, until another one takes over", () => {
    const text = (id: string) => [created(id), raw({ type: "response.output_text.delta", item_id: `m${id}`, delta: "Hi" }), raw({ type: "response.completed", response: { id, status: "completed", output: [] } })];
    const names = (agentName?: string) => {
      const n = createOpenaiNormalizer({ invokeId: "i", ...(agentName !== undefined ? { agentName } : {}) });
      const events = [...text("a"), { type: "agent_updated_stream_event", agent: { name: "Second" } }, ...text("b")].flatMap((e) => n.push(e as never));
      return events.flatMap((e) => (e.type === "message.start" ? [e.agentName] : []));
    };
    expect(names("First")).toEqual(["First", "Second"]);
    expect(names()).toEqual([undefined, "Second"]);
  });

  it("what a web search found leaves a notice, as only its sources have a place", () => {
    const search = (results?: unknown) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const item = { type: "hosted_tool_call", id: "w", name: "web_search_call", status: "completed", providerData: { type: "web_search_call", action: { type: "search", query: "q" }, ...(results !== undefined ? { results } : {}) } };
      return [created("a"), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [{ type: "web_search_call", id: "w" }] } }), { type: "run_item_stream_event", name: "tool_called", item: { rawItem: item } }].flatMap((e) => n.push(e as never)).filter((e) => e.type.startsWith("ext."));
    };
    expect(search([{ type: "image_result", image_url: "https://x.example/PRIVATE.png" }])).toMatchObject([{ type: "ext.openai.unparsed", unit: "member", reason: "unknown", name: "results" }]);
    expect(JSON.stringify(search([{ image_url: "PRIVATE" }]))).not.toContain("PRIVATE");
    for (const none of [undefined, null]) expect(search(none)).toEqual([]);
  });

  it("a file that an answer cites is a source of the stored turn, once, also when the item comes after the reply", () => {
    const cite = (own: Record<string, unknown>) => ({ type: "file_citation", file_id: "f1", filename: "notes.md", index: 3, ...own });
    const cited = (annotations: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const reducer = new Reducer();
      const item = { type: "message", id: "m", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hi", providerData: { annotations } }] };
      const natives = [created("a"), raw({ type: "response.output_text.delta", item_id: "m", delta: "Hi" }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Hi", annotations }] }] } }), { type: "run_item_stream_event", name: "message_output_created", item: { rawItem: item } }];
      for (const e of [...natives.flatMap((x) => n.push(x as never)), ...n.flush()]) reducer.push(e);
      expect(reducer.needsResync).toBe(false);
      expect(reducer.result().turns).toHaveLength(1);
      return reducer.result().turns[0]?.sources;
    };
    expect(cited([cite({}), cite({ index: 9 }), cite({ file_id: "f2", filename: "b.md" })])).toEqual([
      { sourceId: "f1", source: { type: "document", filename: "notes.md" } },
      { sourceId: "f2", source: { type: "document", filename: "b.md" } },
    ]);
    expect(cited([{ type: "file_path", file_id: "f3", index: 1 }])).toEqual([{ sourceId: "f3", source: { type: "document" } }]);
    for (const none of [cite({ file_id: "" }), cite({ file_id: 5 }), { type: "url_citation", url: "https://x.example", title: "T", start_index: 0, end_index: 1 }]) expect(cited([none])).toBeUndefined();
  });

  it("a draft of a picture leaves a notice", () => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    const events = [created("a"), raw({ type: "response.image_generation_call.partial_image", item_id: "ig", partial_image_index: 0, partial_image_b64: "PRIVATE" })].flatMap((e) => n.push(e as never));
    expect(events.filter((e) => e.type.startsWith("ext."))).toMatchObject([{ type: "ext.openai.unparsed", unit: "event", name: "response.image_generation_call.partial_image" }]);
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
  });

  describe("thinking of a model that is not on the Responses API", () => {
    const part = (event: Record<string, unknown>) => raw(event);
    const thinks = (id: string, delta: string) => part({ type: "reasoning-delta", id, delta });
    const chunk = (delta: Record<string, unknown>) => raw({ object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] });
    const text = (delta: string) => ({ type: "raw_model_stream_event", data: { type: "output_text_delta", delta } });
    const item = (thought: string, own: Record<string, unknown> = {}) => ({ type: "reasoning", content: [{ type: "input_text", text: thought }], rawContent: [{ type: "reasoning_text", text: thought }], ...own });
    const done = (...thoughts: unknown[]) => ({ type: "raw_model_stream_event", data: { type: "response_done", response: { id: "x", output: [...thoughts, { type: "message", id: "x", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }] } } });
    const stored = (natives: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const reducer = new Reducer();
      const events = [...natives.flatMap((e) => n.push(e as never)), ...n.flush()];
      for (const e of events) reducer.push(e);
      expect(reducer.needsResync).toBe(false);
      const blocks = reducer.result().messages.flatMap((message) => message.content.map((b) => (b.type === "reasoning" || b.type === "text" ? `${b.type}:${b.text}` : b.type)));
      return { events, blocks, signs: events.filter((e) => e.type === "ext.openai.unparsed") };
    };
    const start = part({ type: "stream-start" });

    it("streams before the text, from the AI SDK adapter and from Chat Completions", () => {
      for (const natives of [[start, thinks("0", "I "), thinks("0", "think"), text("Hi"), done(item("I think"))], [chunk({ reasoning: "I " }), chunk({ reasoning: "think" }), text("Hi"), done(item("I think", { content: [] }))]]) {
        const { events, blocks, signs } = stored(natives);
        expect(blocks).toEqual(["reasoning:I think", "text:Hi"]);
        expect(events.flatMap((e) => (e.type === "reasoning.delta" ? [e.delta] : []))).toEqual(["I ", "think"]);
        expect(signs).toEqual([]);
      }
    });

    it("each piece has one block, also when two are the same or one has no text", () => {
      expect(stored([start, thinks("0", "same"), thinks("1", "same"), text("Hi"), done(item("same"), item("same"))]).blocks).toEqual(["reasoning:same", "reasoning:same", "text:Hi"]);
      const { blocks, signs } = stored([start, thinks("1", "seen"), text("Hi"), done(item(""), item("seen"))]);
      expect(blocks.filter((b) => b === "reasoning:seen")).toHaveLength(1);
      expect(signs).toEqual([]);
    });

    describe("whose words the provider keeps back", () => {
      const sealed = { providerMetadata: { p: { signature: "S" } } };
      const begins = (id: string, more: Record<string, unknown> = {}) => part({ type: "reasoning-start", id, ...more });
      const ends = (id: string, more: Record<string, unknown> = {}) => part({ type: "reasoning-end", id, ...more });
      const hidden = item("", { providerData: { p: { signature: "S" } } });

      it.each([
        ["at its start", [begins("0", sealed), ends("0")]],
        ["with an empty piece", [begins("0"), part({ type: "reasoning-delta", id: "0", delta: "", ...sealed }), ends("0")]],
        ["at its end", [begins("0"), ends("0", sealed)]],
      ])("stands before the text that follows it, if the provider tells of it %s", (_, thinking) => {
        const { events, blocks, signs } = stored([start, ...thinking, text("Hi"), done(hidden)]);
        expect(blocks.map((b) => b.split(":")[0])).toEqual(["reasoning", "text"]);
        expect(events.findIndex((e) => e.type === "reasoning.start")).toBeLessThan(events.findIndex((e) => e.type === "text.start"));
        for (const type of ["reasoning.start", "reasoning.end"]) expect(events.filter((e) => e.type === type)).toHaveLength(1);
        expect(events.filter((e) => e.type === "reasoning.delta")).toEqual([]);
        expect(signs).toEqual([]);
      });

      it("stands there also if the provider tells of it only after the text", () => {
        expect(stored([start, begins("0"), text("Hi"), ends("0", sealed), done(hidden)]).blocks.map((b) => b.split(":")[0])).toEqual(["reasoning", "text"]);
      });

      it("keeps its place beside thinking with words", () => {
        const seen = [begins("1"), thinks("1", "seen"), ends("1")];
        const kinds = (...natives: unknown[]) => stored([start, ...natives]).blocks.map((b) => (b.startsWith("reasoning:seen") ? "seen" : b.startsWith("reasoning") ? "hidden" : "text"));
        expect(kinds(begins("0", sealed), ends("0"), ...seen, text("Hi"), done(hidden, item("seen")))).toEqual(["hidden", "seen", "text"]);
        expect(kinds(...seen, begins("0", sealed), ends("0"), text("Hi"), done(item("seen"), hidden))).toEqual(["seen", "hidden", "text"]);
        expect(kinds(begins("0"), ...seen, ends("0", sealed), text("Hi"), done(hidden, item("seen")))).toEqual(["hidden", "seen", "text"]);
      });

      it("control: thinking of which nothing is ever told has no block", () => {
        const { events, blocks } = stored([start, begins("0"), part({ type: "reasoning-delta", id: "0", delta: "" }), ends("0"), text("Hi"), done()]);
        expect(blocks).toEqual(["text:Hi"]);
        expect(events.filter((e) => e.type.startsWith("reasoning"))).toEqual([]);
      });

      it("a reply that breaks off after it ends like one that breaks off after thinking with words", () => {
        const kinds = (...natives: unknown[]) => stored([start, ...natives]).events.map((e) => e.type).filter((type) => type !== "reasoning.delta");
        expect(kinds(begins("0", sealed))).toEqual(kinds(thinks("0", "seen")));
        expect(stored([start, begins("0", sealed)]).blocks.map((b) => b.split(":")[0])).toEqual(["reasoning"]);
      });
    });

    it("what the end has more is added; another text than the one that streamed leaves a notice, and nothing is lost", () => {
      expect(stored([start, thinks("0", "I "), text("Hi"), done(item("I think"))]).blocks).toEqual(["reasoning:I think", "text:Hi"]);
      const other = stored([start, thinks("0", "one"), text("Hi"), done(item("two"))]);
      expect(other.blocks).toEqual(["reasoning:one", "text:Hi", "reasoning:two"]);
      expect(other.signs).toMatchObject([{ unit: "part", reason: "unplaced", name: "reasoning_text" }]);
    });

    it("a reply that breaks off keeps what it thought", () => {
      expect(stored([start, thinks("0", "I ")]).blocks).toEqual(["reasoning:I "]);
    });
  });

  it("a report on inputs goes out between turns, and is refused while a run has its turn", () => {
    const report = { type: "__host_input_report__", inputs: [{ inputId: "in1", reportNumber: 1 }] };
    const whole = [created("a"), raw({ type: "response.output_text.delta", item_id: "m", delta: "Hi" }), raw({ type: "response.completed", response: { id: "a", status: "completed", output: [{ type: "message", id: "m", role: "assistant", content: [{ type: "output_text", text: "Hi" }] }] } }), { type: OPENAI_HOST_COMPLETE, result: "Hi" }];
    const said = (...natives: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i", threadId: "T", hostCompletion: true });
      return [...natives.flatMap((e) => n.push(e as never)), ...n.flush()].filter((e) => /^(input\.update|turn\.(done|abort)|ext\.openai\.unparsed)$/.test(e.type));
    };
    const update = { type: "input.update", threadId: "T", inputs: report.inputs };
    expect(said(...whole, report)).toMatchObject([{ type: "turn.done" }, update]);
    expect(said(...whole.slice(0, 2), { type: "__host_cancelled__" }, report)).toMatchObject([{ type: "turn.abort", reason: "cancelled" }, update]);
    expect(said(...whole.slice(0, 2), report, ...whole.slice(2))).toMatchObject([{ type: "ext.openai.unparsed", reason: "unplaced" }, { type: "turn.done", outcome: { type: "success" } }]);
    // After a question in a turn of its own: that turn closes first.
    expect(said({ type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval" } }, report)).toMatchObject([{ type: "turn.done", outcome: { type: "paused" } }, update]);
  });

  describe("a refusal that ends the run", () => {
    const no = { type: "message", id: "m", role: "assistant", content: [{ type: "refusal", refusal: "No." }] };
    const says = { type: "message", id: "t", role: "assistant", content: [{ type: "output_text", text: "Hi" }] };
    const call = { type: "function_call", id: "f", call_id: "c", name: "t", arguments: "{}" };
    const reply = (id: string, tokens: number, ...output: unknown[]) => [created(id), raw({ type: "response.completed", response: { id, status: "completed", output, usage: { input_tokens: tokens, output_tokens: 1, total_tokens: tokens + 1 } } })];
    const failed = { type: "__host_error__", code: "run_failed", message: "The model refused." };
    const closes = (...natives: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
      return [...natives.flatMap((e) => n.push(e as never)), ...n.flush()].filter((e) => /^turn\.(done|error|abort)$/.test(e.type));
    };

    it("stays the reason of the close when the app reports the error, with the tokens of every reply", () => {
      const outcome = { type: "error", code: "run_failed", message: "The model refused." };
      expect(closes(...reply("a", 3, no), failed)).toMatchObject([{ type: "turn.done", finishReason: "refusal", outcome, usage: { inputTokens: 3, outputTokens: 1 } }]);
      expect(closes(...reply("a", 3, says), ...reply("b", 5, no), failed)).toMatchObject([{ type: "turn.done", finishReason: "refusal", outcome, usage: { inputTokens: 8, outputTokens: 2 } }]);
      expect(closes(...reply("a", 3, says, no), failed)).toMatchObject([{ type: "turn.done", finishReason: "refusal" }]);
    });

    it("also while a question of the app's own waits, whichever came first", () => {
      const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval", message: "May I?" } };
      const [first, ...rest] = reply("a", 3, no);
      for (const natives of [[first, ask, ...rest, failed], [first, ...rest, ask, failed]]) expect(closes(...natives)).toMatchObject([{ type: "turn.done", finishReason: "refusal", outcome: { type: "error", code: "run_failed" } }]);
    });

    it("without the app's word nothing changes", () => {
      expect(closes(...reply("a", 3, no))).toMatchObject([{ type: "turn.abort", reason: "stream-truncated" }]);
      expect(closes(...reply("a", 3, no), { type: "__host_cancelled__" })).toMatchObject([{ type: "turn.abort", reason: "cancelled" }]);
      expect(closes(...reply("a", 3, no), { type: OPENAI_HOST_COMPLETE, result: "" })).toMatchObject([{ type: "turn.done", finishReason: "refusal", outcome: { type: "success" } }]);
    });

    it("is not the reason where the run went on, or where a text or a call stands beside it", () => {
      const both = { ...no, content: [...no.content, ...says.content] };
      for (const natives of [[...reply("a", 3, no), ...reply("b", 5, says)], [...reply("a", 3, no), created("b")], reply("a", 3, both), reply("a", 3, no, call), reply("a", 3, says)]) {
        const ends = closes(...natives, failed);
        expect(ends).toHaveLength(1);
        expect(ends[0]).toMatchObject({ type: "turn.error", code: "run_failed" });
      }
    });
  });

  it("a question that names its tool in a way nobody can read is asked all the same", () => {
    const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval", message: "May I?" } };
    const events = (more: Record<string, unknown>) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      return [...n.push({ ...ask, ...more } as never), ...n.flush()];
    };
    expect(events({}).filter((e) => e.type === "hitl.ask")).toHaveLength(1);
    for (const member of ["toolName", "serverName"]) for (const odd of [5, null, true, [], { a: 1 }, ""]) expect(events({ [member]: odd })).toEqual(events({}));
  });

  describe("one normalizer for two runs", () => {
    const call = raw({ type: "response.output_item.added", item: { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" } });
    const whole = (id: string) => raw({ type: "response.completed", response: { id, status: "completed", output: [] } });
    const result = { type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "function_call_result", callId: "c", name: "pay", status: "completed", output: "R" } } };
    const two = (first: unknown[], second: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
      const push = (natives: unknown[]) => natives.flatMap((e) => n.push(e as never)).concat(n.flush());
      const events = [...push(first), ...push(second)];
      const reducer = new Reducer();
      for (const e of events) reducer.push(e);
      expect(reducer.needsResync).toBe(false);
      return { events, turns: reducer.result().turns.map(({ outcome }) => outcome) };
    };

    it("a word on the end that came too early ends with its run", () => {
      expect(two([created("a"), call, whole("a"), { type: OPENAI_HOST_COMPLETE, result: "old" }], [created("b"), whole("b")]).turns).toMatchObject([{ type: "aborted" }, { type: "aborted" }]);
    });

    it("a question that still waits is not asked again by the same normalizer: a run has one of its own", () => {
      const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval" } };
      const { events, turns } = two([created("a"), whole("a"), ask], [created("b"), whole("b"), ask]);
      expect(turns).toMatchObject([{ type: "paused", asks: [{ askId: "q" }] }, {}]);
      expect(events.filter((e) => e.type === "ext.openai.unparsed" && e["name"] === OPENAI_HOST_ASK)).toHaveLength(1);
      expect(events.filter((e) => e.type === "hitl.ask")).toHaveLength(1);
    });

    it("a result that comes after its turn has closed opens none; after a pause it has a turn of its own", () => {
      const shell = { type: "run_item_stream_event", name: "tool_output", item: { rawItem: { type: "shell_call_output", callId: "c", output: [] } } };
      const refused = raw({ type: "response.failed", response: { id: "a", error: { code: "x", message: "m" } } });
      const n = () => createOpenaiNormalizer({ invokeId: "i" });
      for (const [late, sign] of [[result, { type: "ext.openai.dropped-call", toolCallId: "c", reason: "result-after-turn", result: { output: "R" } }], [shell, { type: "ext.openai.unparsed", reason: "unplaced", name: "shell_call_output" }]] as const) {
        const { events } = two([created("a"), call, whole("a")], [late]);
        const one = n();
        const failed = [...[created("a"), call, refused, late].flatMap((e) => one.push(e as never)), ...one.flush()];
        for (const all of [events, failed]) {
          expect(all.filter((e) => e.type === "turn.start")).toHaveLength(1);
          expect(all.filter((e) => e.type === "tool.done")).toHaveLength(0);
          expect(all.at(-1)).toMatchObject(sign);
        }
      }
      const asked = { type: "run_item_stream_event", name: "tool_approval_requested", item: { rawItem: { type: "function_call", callId: "c", name: "pay", arguments: "{}" } } };
      const { events } = two([created("a"), call, whole("a"), asked], [result]);
      expect(events.filter((e) => e.type === "turn.start")).toHaveLength(2);
      expect(events.find((e) => e.type === "tool.done")).toMatchObject({ toolCallId: "c", outcome: "ok" });
    });
  });

  it("a paused turn keeps a reason that this package doesn't know, with its own word", () => {
    const odd = raw({ type: "response.completed", response: { id: "a", status: "completed", incomplete_details: { reason: "tired" }, output: [] } });
    const ask = { type: OPENAI_HOST_ASK, ask: { askId: "q", kind: "approval" } };
    expect(ends(created("a"), odd, ask)).toMatchObject([{ outcome: { type: "paused" }, finishReason: "unknown", finishReasonRaw: "tired" }]);
  });

  it("of the app's own two words on one end, the first decides", () => {
    expect(end(created("a"), mine("first"), mine("second"))).toEqual(["first"]);
    expect(end(mine("first"), mine("second"))).toEqual(["first"]);
    expect(end(created("a"), cutBy("max_output_tokens"), mine("first"), mine("second"))).toEqual(["max_output_tokens", "first"]);
  });

  describe("a reply that the token limit cut after a whole call", () => {
    const call = { type: "function_call", id: "f", call_id: "c", name: "pay", arguments: "" };
    const cut = [created("a"), raw({ type: "response.output_item.added", item: call }), raw({ type: "response.incomplete", response: { id: "a", incomplete_details: { reason: "max_output_tokens" }, output: [] } })];
    const item = (name: string, rawItem: Item) => ({ type: "run_item_stream_event", name, item: { rawItem } });
    const events = (...natives: unknown[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i" });
      const out = [...natives.flatMap((x) => n.push(x as never)), ...n.flush()];
      const reducer = new Reducer();
      for (const e of out) reducer.push(e);
      expect(reducer.needsResync).toBe(false);
      return out.filter((e) => /^(turn\.(done|error|abort)|tool\.done|hitl\.ask)$/.test(e.type));
    };
    const CUT = { type: "turn.done", turnId: "turn_a", outcome: { type: "error", code: "max_output_tokens" }, finishReason: "token_limit" };

    it("an older SDK asks for it: the question comes first, and the turn waits", () => {
      const asked = item("tool_approval_requested", { type: "function_call", callId: "c", name: "pay", arguments: "{}" });
      expect(events(...cut, asked)).toMatchObject([{ type: "hitl.ask" }, { type: "turn.done", outcome: { type: "paused", asks: [{ askId: askOf("c") }] }, finishReason: "token_limit" }]);
      // A turn that only waits has no other reason.
      const whole = [cut[0], cut[1], raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } })];
      expect(events(...whole, asked).at(-1)).toMatchObject({ outcome: { type: "paused" }, finishReason: "paused" });
    });

    it("an older SDK runs it: its result comes first, then the close, and the client goes on", () => {
      const result = item("tool_output", { type: "function_call_result", callId: "c", name: "pay", status: "completed", output: "R" });
      expect(events(...cut, result, created("b"))).toMatchObject([{ type: "tool.done", outcome: "ok" }, CUT, { type: "turn.abort", turnId: "turn_b" }]);
    });

    it("a newer SDK throws: one close, which says how the reply ended and, if the app reports one, its error", () => {
      expect(events(...cut)).toMatchObject([CUT]);
      expect(events(...cut, { type: OPENAI_HOST_COMPLETE })).toMatchObject([CUT]);
      for (const reports of [[mine("mine")], [mine("mine"), mine("second")]]) {
        expect(events(...cut, ...reports)).toMatchObject([{ ...CUT, outcome: { type: "error", code: "mine", message: "The run failed." } }]);
      }
      // A filter's block keeps its sign, and the app's tokens are added.
      const blocked = [created("a"), cut[1], raw({ type: "response.incomplete", response: { id: "a", incomplete_details: { reason: "content_filter" }, output: [], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } })];
      expect(events(...blocked, { ...mine("mine"), usage: { cumulative: false, inputTokens: 10 } })).toMatchObject([
        { type: "turn.done", outcome: { type: "error", code: "mine" }, finishReason: "safety_blocked", safety: [{ category: "content_filter", blocked: true }], usage: { inputTokens: 13, outputTokens: 1 } },
      ]);
    });

    it("control: a whole reply that waits for its call ends as the app's error, without a finish reason", () => {
      const [last, ...more] = events(cut[0], cut[1], raw({ type: "response.completed", response: { id: "a", status: "completed", output: [] } }), mine("mine"));
      expect(more).toEqual([]);
      expect(last).toMatchObject({ type: "turn.error", code: "mine" });
    });

    it("while a person is asked, the turn waits, and the app's error gets a turn of its own", () => {
      const asked = item("tool_approval_requested", { type: "function_call", callId: "c", name: "pay", arguments: "{}" });
      expect(events(...cut, asked, mine("mine"))).toMatchObject([{ type: "hitl.ask" }, { type: "turn.done", outcome: { type: "paused" }, finishReason: "token_limit" }, { type: "turn.error", code: "mine" }]);
    });
  });

  it("control: when another round has followed, for example after a retry, the error is a new one", () => {
    const failed = raw({ type: "response.failed", response: { id: "a", error: { code: "server_error", message: "x" } } });
    expect(end(created("a"), failed, created("b"), mine("mine"))).toEqual(["server_error", "mine"]);
  });
});
