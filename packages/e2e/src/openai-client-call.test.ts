// A call that the client runs, on the OpenAI Agents SDK's own runs: the app names it by its id, and the turn waits for the client's result without a question.
import { describe, expect, it } from "vitest";
import { Agent, run, RunState, tool, Usage } from "@openai/agents";
import { z } from "zod";
import { type AgEvent, AgEvent as Event, NOT_ALL_SHOWN_TO_CLIENT, openCalls, Reducer } from "@silverprotocol/core";
import { clientTool, createOpenaiInput, createOpenaiNormalizer, OPENAI_HOST_ASK, OPENAI_HOST_CLIENT_CALL, OPENAI_HOST_COMPLETE, type OpenaiGiven } from "@silverprotocol/openai-agents";

type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;
type NativeEvent = ReturnType<Model["getStreamedResponse"]> extends AsyncIterable<infer E> ? E : never;
type Output = Extract<NativeEvent, { type: "response_done" }>["response"]["output"];
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const call = (callId: string, name = "pick", args = '{"n":1}'): Output[number] => ({ type: "function_call", callId, name, arguments: args, status: "completed" });
const SAYS: Output = [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Done" }] }];
const SECOND = NOT_ALL_SHOWN_TO_CLIENT;
const HIDDEN = `{"n":1,"x":${"[".repeat(1000)}1${"]".repeat(1000)}}`;

function agentOf(...replies: Output[]) {
  let n = 0;
  const ran: string[] = [];
  const seen: unknown[] = [];
  const model: Model = {
    getResponse: async () => ({ usage: new Usage(usage), output: replies.shift() ?? SAYS }),
    async *getStreamedResponse(request) {
      seen.push(request.input);
      yield { type: "response_started" };
      yield { type: "response_done", response: { id: `r${++n}`, usage, output: replies.shift() ?? SAYS } };
    },
  };
  const make = (name: string, needsApproval: boolean) =>
    tool({ name, description: "d", strict: false, parameters: { type: "object", properties: {}, required: [], additionalProperties: true }, needsApproval, execute: async () => (ran.push(name), "R") });
  return { agent: new Agent({ name: "A", model, tools: [clientTool(make("pick", true)), make("pay", true), make("free", false)] }), ran, seen };
}
type Said = { names?: readonly string[]; late?: boolean; ends?: boolean; asksAfter?: boolean; cancels?: boolean; own?: object; report?: readonly unknown[]; id?: string };
const convert = createOpenaiInput();

async function drive(agent: Agent, input: unknown, { names = [], late = false, ends = true, asksAfter = true, cancels = false, own, report = [], id = "i1" }: Said = {}) {
  const stream = await run(agent, input as string, { stream: true });
  const n = createOpenaiNormalizer({ invokeId: id, hostCompletion: true });
  const named = () => names.flatMap((toolCallId) => n.push({ type: OPENAI_HOST_CLIENT_CALL, toolCallId }));
  const events: AgEvent[] = [...report.flatMap((e) => n.push(e as never))];
  if (!late) events.push(...named());
  for await (const e of stream) events.push(...n.push(e as never));
  await stream.completed;
  if (late) events.push(...named());
  if (own !== undefined) events.push(...n.push({ type: OPENAI_HOST_ASK, ask: own as never }));
  if (asksAfter) for (const { ask } of convert.openAsks(stream.state)) if (!events.some((e) => e.type === "hitl.ask" && e.askId === ask.askId)) events.push(...n.push({ type: OPENAI_HOST_ASK, ask }));
  if (cancels) events.push(...n.push({ type: "__host_cancelled__" }));
  else if (ends) events.push(...n.push({ type: OPENAI_HOST_COMPLETE }));
  const pushed = events.length;
  events.push(...n.flush());
  return { stream, events, pushed };
}
function read(...runs: AgEvent[][]) {
  const fold = new Reducer();
  for (const e of runs.flat()) {
    expect(Event.safeParse(e).success, JSON.stringify(e)).toBe(true);
    fold.push(e);
  }
  expect(fold.needsResync).toBe(false);
  const asks = runs.flat().flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
  const close = runs.flat().flatMap((e) => (e.type === "turn.done" || e.type === "turn.abort" || e.type === "turn.error" ? [e] : [])).at(-1);
  return { asks, close, open: openCalls(fold.result()).map((one) => one.toolCallId) };
}

describe("a call that the app names as its client's", () => {
  it("is left to the client: the turn closes as paused on the app's word, lists it, and nobody is asked", async () => {
    const { agent, ran } = agentOf([call("c1")]);
    const { events, pushed } = await drive(agent, "x", { names: ["c1"] });
    const { asks, close, open } = read(events);
    expect([asks, open, ran]).toEqual([[], ["c1"], []]);
    expect(close).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [], openCalls: [{ toolCallId: "c1" }] }, finishReason: "paused" });
    expect(events).toHaveLength(pushed); // before `flush()`
  });

  it("CONTROL: with no report, or one for another call or for the tool's name, a person is asked as before", async () => {
    for (const names of [[], ["c2"], ["pick"]]) {
      const { agent } = agentOf([call("c1")]);
      const { asks, close } = read((await drive(agent, "x", { names })).events);
      expect(asks).toMatchObject([{ kind: "approval", toolCallId: "c1" }]);
      expect(close).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [{ toolCallId: "c1" }] } });
      expect(close).not.toHaveProperty("outcome.openCalls");
    }
  });

  it("its result goes to the model and closes it, also after a restart", async () => {
    const { agent, ran, seen } = agentOf([call("c1")]);
    const first = await drive(agent, "x", { names: ["c1"] });
    const state = await RunState.fromString(agent, first.stream.state.toString());
    const given = [{ forInputId: "in1", results: [{ toolCallId: "c1", outcome: "ok", content: [{ type: "text", text: "Monday" }] }] }] as OpenaiGiven[];
    const { native, report } = convert.answers(state, given, { inputIds: ["in1"], started: [] });
    const second = await drive(agent, native, { report, id: "i2" });
    expect(JSON.stringify(seen.at(-1))).toContain("Monday");
    expect(read(first.events, second.events)).toMatchObject({ asks: [], open: [], close: { outcome: { type: "success" } } });
    expect(ran).toEqual([]);
  });

  it("not all of it can be shown: a person is asked with a sentence that invites no yes, and the client gets no call to run", async () => {
    const { agent } = agentOf([call("c1", "pick", HIDDEN)]);
    const { stream, events } = await drive(agent, "x", { names: ["c1"] });
    const { asks, close } = read(events);
    expect(asks).toMatchObject([{ kind: "approval", toolCallId: "c1", message: SECOND }]);
    expect(close).toMatchObject({ outcome: { type: "paused", asks: [{ message: SECOND }] } });
    expect(close).not.toHaveProperty("outcome.openCalls");
    expect(convert.openAsks(stream.state)).toMatchObject([{ runBy: "client", ask: { askId: asks[0]?.askId, message: SECOND } }]);
    // An ordinary tool has the sentence that it had.
    const { agent: other } = agentOf([call("c1", "pay", HIDDEN)]);
    const pay = await drive(other, "x");
    expect(read(pay.events).asks).toMatchObject([{ message: expect.stringContaining("If you say yes, it runs with those too.") }]);
    expect(convert.openAsks(pay.stream.state)[0]?.ask.message).toBe(read(pay.events).asks[0]?.message);
  });

  it("beside a question for another call, the turn names both, each in its place", async () => {
    const { agent } = agentOf([call("c1"), call("c2", "pay"), call("c3", "free"), call("c4")]);
    const { asks, close } = read((await drive(agent, "x", { names: ["c1", "c4"] })).events);
    expect(asks).toMatchObject([{ toolCallId: "c2" }]);
    expect(close).toMatchObject({ outcome: { type: "paused", asks: [{ toolCallId: "c2" }], openCalls: [{ toolCallId: "c1" }, { toolCallId: "c4" }] } });
  });

  it("the app's own question about it is asked, and the call then stands in that question", async () => {
    const { agent } = agentOf([call("c1")]);
    const { asks, close } = read((await drive(agent, "x", { names: ["c1"], own: { askId: "q", kind: "text", toolCallId: "c1", message: "Which day?" } })).events);
    expect(asks).toMatchObject([{ askId: "q" }]);
    expect(close).toMatchObject({ outcome: { type: "paused", asks: [{ askId: "q", kind: "text" }] } });
    expect(close).not.toHaveProperty("outcome.openCalls");
  });

  it("without the app's word that the run has returned, and after a stop, the turn is cut and no client runs anything", async () => {
    for (const how of [{ ends: false }, { cancels: true }]) {
      const { agent } = agentOf([call("c1")]);
      const { asks, close } = read((await drive(agent, "x", { names: ["c1"], ...how })).events);
      expect(asks).toEqual([]);
      expect(close).toMatchObject({ type: "turn.abort", reason: "cancels" in how ? "cancelled" : "stream-truncated" });
    }
  });

  it("a report that comes too late leaves a notice, and the question stands", async () => {
    const { agent } = agentOf([call("c1")]);
    const { events } = await drive(agent, "x", { names: ["c1"], late: true });
    expect(read(events)).toMatchObject({ asks: [{ toolCallId: "c1" }], close: { outcome: { asks: [{ toolCallId: "c1" }] } } });
    expect(events.filter((e) => e.type === "ext.openai.unparsed")).toMatchObject([{ reason: "unplaced", name: OPENAI_HOST_CLIENT_CALL }]);
  });

  it("nothing changes for a call that the server runs", async () => {
    const shape = (events: AgEvent[]) => events.map((e) => ({ ...e }));
    const [named, plain] = [agentOf([call("c1", "free")]), agentOf([call("c1", "free")])];
    expect(shape((await drive(named.agent, "x", { names: ["c1"] })).events)).toEqual(shape((await drive(plain.agent, "x")).events));
    expect(named.ran).toEqual(["free"]);
  });

  it("what isn't a function call, a call that this run hasn't shown, and a second call with the same id are asked about", () => {
    const item = (name: string, rawItem: object) => ({ type: "run_item_stream_event", name, item: { type: "x", rawItem } });
    const f = { ...call("c1") };
    const shell = { type: "shell_call", callId: "c1", status: "completed", action: { commands: ["ls"] } };
    const go = (...natives: object[]) => {
      const n = createOpenaiNormalizer({ invokeId: "i1", hostCompletion: true });
      return read([{ type: OPENAI_HOST_CLIENT_CALL, toolCallId: "c1" }, ...natives, { type: OPENAI_HOST_COMPLETE }].flatMap((e) => n.push(e as never)).concat(n.flush()));
    };
    const reply = (id: string, output: object) => [{ type: "raw_model_stream_event", data: { type: "response_started" } }, { type: "raw_model_stream_event", data: { type: "response_done", response: { id, usage, output: [output] } } }];
    expect(go(...reply("r1", f), item("tool_called", f), item("tool_approval_requested", f))).toMatchObject({ asks: [], open: ["c1"] }); // control
    expect(go(...reply("r1", shell), item("tool_called", shell), item("tool_approval_requested", shell))).toMatchObject({ asks: [{ toolCallId: "c1" }], open: [] });
    expect(go(item("tool_approval_requested", f))).toMatchObject({ asks: [{ toolCallId: "c1" }], open: [] });
    const done = item("tool_output", { type: "function_call_result", callId: "c1", name: "pick", status: "completed", output: { type: "text", text: "R" } });
    const twice = go(...reply("r1", f), item("tool_called", f), done, ...reply("r2", f), item("tool_called", f), item("tool_approval_requested", f));
    expect(twice.asks).toHaveLength(1);
    expect(twice.open).toEqual([]);
  });

  it("a report in a wrong form says so", () => {
    for (const toolCallId of [undefined, 7, null, ""]) expect(createOpenaiNormalizer().push({ type: OPENAI_HOST_CLIENT_CALL, toolCallId } as never)).toMatchObject([{ type: "error", code: "malformed_host_report" }]);
  });

  it("the approval of a call inside an agent that is used as a tool goes to a person: a client can't see that call", async () => {
    const { agent: inner } = agentOf([call("c1")]);
    const { agent: model } = agentOf([call("o", "sub", '{"input":"x"}')]);
    const outer = new Agent({ name: "O", model: model.model, tools: [inner.asTool({ toolName: "sub", toolDescription: "d" })] });
    const { asks, close } = read((await drive(outer, "x", { names: ["c1"] })).events);
    expect(asks).toMatchObject([{ toolCallId: "c1" }]);
    expect(close).toMatchObject({ outcome: { type: "paused", asks: [{ toolCallId: "c1" }] } });
  });
});
