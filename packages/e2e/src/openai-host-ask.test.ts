/**
 * Questions that the SDK's stream doesn't show, reported by the host as the README says. With the
 * real Agents SDK and a scripted model.
 */
import { describe, expect, it } from "vitest";
import { Agent, applyPatchTool, computerTool, hostedMcpTool, run, RunState, setTracingDisabled, shellTool, tool, Usage, type RunToolApprovalItem } from "@openai/agents";
import { AgEvent, Reducer } from "@silverprotocol/core";
import { createOpenaiInput, createOpenaiNormalizer, OPENAI_HOST_ASK } from "@silverprotocol/openai-agents";
import { askOf } from "./openai-ask-ids.js";
import { z } from "zod";

setTracingDisabled(true);

type Item = { [k: string]: unknown };
type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;
const usage = { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokensDetails: {}, outputTokensDetails: {} };
const calls = (...ids: string[]): Item[] => ids.map((id) => ({ type: "function_call", id: `fc_${id}`, callId: id, name: id, arguments: id === "sub" ? '{"input":"x"}' : "{}", status: "completed" }));
const says = (text: string): Item[] => [{ type: "message", id: `m_${text}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }];
function model(stem: string, ...replies: Item[][]): Model {
  let count = 0;
  const next = () => ({ id: `${stem}${++count}`, output: replies.shift() ?? [], usage });
  return {
    getResponse: () => {
      const { id, output } = next();
      return Promise.resolve({ responseId: id, output, usage: new Usage(usage) });
    },
    async *getStreamedResponse() {
      yield { type: "response_started" };
      yield { type: "response_done", response: next() };
    },
  } as unknown as Model;
}
const gated = (name: string) => tool({ name, description: "d", parameters: z.object({}), needsApproval: true, execute: () => Promise.resolve(`did ${name}`) });
const nested = (...own: string[]) => {
  const inner = new Agent({ name: "Inner", model: model("in", calls("a", "b"), says("inner")), tools: [gated("a"), gated("b")] });
  return new Agent({ name: "A", model: model("r", calls(...own, "sub"), says("done")), tools: [...own.map(gated), inner.asTool({ toolName: "sub", toolDescription: "d" })] });
};
const idOf = ({ rawItem }: RunToolApprovalItem): string => {
  const id: unknown = "callId" in rawItem ? rawItem.callId : rawItem.id;
  return typeof id === "string" ? id : "";
};
/** A question of the app's own, with an id of its own. */
const ownAsk = (id: string) => ({ askId: `approval_${id}`, kind: "approval" as const, toolCallId: id });
/** One that the converter lists. */
const listed = (id: string) => ({ askId: askOf(id), kind: "approval" as const, toolCallId: id });

/** One run: its events, with every listed question reported, or none. */
async function drive(agent: Agent, input: unknown, invokeId: string, report = true) {
  const stream = await run(agent, input as string, { stream: true });
  const n = createOpenaiNormalizer({ invokeId });
  const events: AgEvent[] = [];
  for await (const e of stream) events.push(...n.push(e as never));
  await stream.completed;
  const open = stream.interruptions.map(idOf);
  if (report) for (const { ask } of createOpenaiInput().openAsks(stream.state)) events.push(...n.push({ type: OPENAI_HOST_ASK, ask }));
  events.push(...n.flush());
  events.forEach((e, i) => {
    expect(AgEvent.safeParse(e).success).toBe(true);
    expect(e.seq).toBe(i);
  });
  return { stream, events, open };
}
function fold(...runs: AgEvent[][]) {
  const r = new Reducer();
  for (const e of runs.flat()) r.push(e);
  expect(r.needsResync).toBe(false);
  return r.result();
}
const last = (events: AgEvent[]) => fold(events).turns.at(-1)?.outcome;
const asked = (events: AgEvent[]): string[] => events.flatMap((e) => (e.type === "hitl.ask" ? [String(e.askId)] : []));

describe("the call that a listed question is about", () => {
  const calling = (item: Item, tools: unknown[]) => new Agent({ name: "A", model: model("r", [item], says("done")), tools: tools as never });
  const named = async (agent: Agent) => createOpenaiInput().openAsks((await drive(agent, "x", "i")).stream.state).map(({ toolCall }) => toolCall);
  const pay = tool({ name: "pay", description: "d", parameters: z.object({ n: z.number() }), needsApproval: true, execute: () => Promise.resolve("R") });
  const call = (args: string): Item => ({ type: "function_call", id: "fc", callId: "c", name: "pay", arguments: args, status: "completed" });

  it("inside an agent used as a tool, whose call no event shows; and no event gets it from the package", async () => {
    const inner = new Agent({ name: "Inner", model: model("in", [call('{"n":3}')], says("inner")), tools: [pay] });
    const agent = new Agent({ name: "A", model: model("r", calls("sub"), says("done")), tools: [inner.asTool({ toolName: "sub", toolDescription: "d" })] });
    const { stream, events } = await drive(agent, "x", "i");
    const open = createOpenaiInput().openAsks(stream.state);
    expect(open.map(({ toolCall }) => toolCall)).toEqual([{ name: "pay", input: { n: 3 } }]);
    expect(open[0]?.ask).not.toHaveProperty("toolCall");
    expect(JSON.stringify(events)).not.toContain('"pay"');
  });

  it("a hosted server's tool with its server, a shell, a patch and a computer call as their cards have them", async () => {
    const done = () => Promise.resolve({});
    const nothing = () => Promise.resolve();
    const computer = { environment: "browser", dimensions: [1, 1], screenshot: () => Promise.resolve("AAAA"), click: nothing, doubleClick: nothing, scroll: nothing, type: nothing, wait: nothing, move: nothing, keypress: nothing, drag: nothing };
    const kinds: [Item, unknown][] = [
      [{ type: "hosted_tool_call", id: "q1", name: "mcp_approval_request", status: "completed", providerData: { type: "mcp_approval_request", id: "q1", server_label: "bank", name: "send", arguments: '{"to":"Ann"}' } }, hostedMcpTool({ serverLabel: "bank", serverUrl: "https://x.example", requireApproval: "always" })],
      [{ type: "shell_call", id: "sh", callId: "c", status: "completed", action: { commands: ["ls"] } }, shellTool({ needsApproval: true, shell: { run: () => Promise.resolve({ output: [] }) } })],
      [{ type: "apply_patch_call", id: "ap", callId: "c", status: "completed", operation: { type: "delete_file", path: "a" } }, applyPatchTool({ needsApproval: true, editor: { createFile: done, updateFile: done, deleteFile: done } })],
      [{ type: "computer_call", id: "cu", callId: "c", status: "completed", action: { type: "click", x: 1, y: 2, button: "left" } }, computerTool({ needsApproval: true, computer: computer as never })],
    ];
    for (const [item, one] of kinds) {
      const { stream, events } = await drive(calling(item, [one]), "x", "i");
      const card = events.flatMap((e) => (e.type === "tool.start" ? [{ name: e.name, ...(e.serverName !== undefined ? { serverName: e.serverName } : {}) }] : []))[0];
      const input = events.flatMap((e) => (e.type === "tool.args.assembled" ? [e.input] : []))[0];
      expect([item.type, input]).toEqual([item.type, expect.anything()]);
      const saved = await RunState.fromString(calling(item, [one]), stream.state.toString());
      for (const state of [stream.state, saved]) expect([item.type, createOpenaiInput().openAsks(state).map(({ toolCall }) => toolCall)]).toEqual([item.type, [{ ...card, input }]]);
    }
  });

  it("is not in the list of what is missing, which an app may hand to a client", async () => {
    const { stream } = await drive(calling(call('{"n":1}'), [pay]), "x", "i");
    const input = createOpenaiInput();
    const [open] = input.openAsks(stream.state);
    const host = { started: [], inputIds: ["in1"] };
    const bare = { ask: open?.ask, key: open?.key };
    expect(open).toEqual({ ...bare, toolCall: { name: "pay", input: { n: 1 } } });
    expect(input.check(stream.state, [], host).missing).toEqual([bare]);
    let thrown: unknown;
    try {
      input.answers(stream.state, [], host);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toMatchObject({ name: "AgInputRefusedError", missing: [bare] });
    expect(JSON.stringify(Reflect.get(Object(thrown), "missing"))).not.toContain('"n"');
    // A yes whose input nobody can name is missing too.
    const yes = [{ forInputId: "in1", answers: [{ askId: open?.ask.askId ?? "", status: "resolved" as const }] }];
    expect(input.check(stream.state, yes, { started: [] }).missing).toEqual([bare]);
  });

  it("what the model wrote; no `input` where it is no JSON", async () => {
    expect(await named(calling(call('{"n":1}'), [pay]))).toEqual([{ name: "pay", input: { n: 1 } }]);
    const raw = (args: string | undefined) => createOpenaiInput().openAsks({ getInterruptions: () => [{ rawItem: { type: "function_call", callId: "c", name: "pay", arguments: args } }], approve: () => undefined, reject: () => undefined, addInput: () => undefined })[0]?.toolCall;
    expect(raw('{"n":')).toEqual({ name: "pay" });
    expect(raw(undefined)).toEqual({ name: "pay" });
    expect(raw("")).toEqual({ name: "pay", input: {} });
    expect(JSON.stringify(raw('{"__proto__":{"a":1},"n":1}'))).toBe('{"name":"pay","input":{"n":1}}');
  });
});

describe("a question that the host reports", () => {
  it("inside an agent used as a tool: the turn is paused and names both; control: without the report it looks cut off", async () => {
    const { events, open } = await drive(nested(), "x", "i");
    expect(open).toEqual(["a", "b"]);
    expect(last(events)).toEqual({ type: "paused", asks: [listed("a"), listed("b")] });
    expect(events.some((e) => e.type === "turn.abort")).toBe(false);
    expect(last((await drive(nested(), "x", "i", false)).events)).toEqual({ type: "aborted", reason: "stream-truncated" });
  });

  it("beside one that the stream shows: one turn names all, and none is asked twice", async () => {
    const { events, open } = await drive(nested("c"), "x", "i");
    expect(open).toHaveLength(3);
    const outcome = last(events);
    expect(outcome).toMatchObject({ type: "paused" });
    expect((outcome as { asks: { askId: string }[] }).asks.map((ask) => ask.askId).sort()).toEqual([...open].sort().map(askOf));
    expect(asked(events).sort()).toEqual([...open].sort().map(askOf));
    expect(last((await drive(nested("c"), "x", "i", false)).events)).toEqual({ type: "paused", asks: [listed("c")] });
  });

  it("a resumed run that answered only one of two", async () => {
    const agent = new Agent({ name: "A", model: model("r", calls("a", "b"), says("done")), tools: [gated("a"), gated("b")] });
    const first = await drive(agent, "x", "i1");
    expect(last(first.events)).toMatchObject({ type: "paused", asks: [{ askId: askOf("a") }, { askId: askOf("b") }] });
    const [a] = first.stream.interruptions;
    first.stream.state.approve(a!);
    const second = await drive(agent, first.stream.state, "i2");
    expect(second.open).toEqual(["b"]);
    const { turns } = fold(first.events, second.events);
    expect(turns.at(-1)?.outcome).toEqual({ type: "paused", asks: [listed("b")] });
    // Then the other one, and the run ends as usual.
    second.stream.state.approve(second.stream.interruptions[0]!);
    const third = await drive(agent, second.stream.state, "i3");
    expect(third.open).toEqual([]);
    expect(fold(first.events, second.events, third.events).turns.at(-1)?.outcome).toEqual({ type: "success" });
  });

  it("nested, where the resumed run has no event at all: a turn of its own", async () => {
    const agent = nested();
    const first = await drive(agent, "x", "i1");
    first.stream.state.approve(first.stream.interruptions[0]!);
    const second = await drive(agent, first.stream.state, "i2");
    expect(second.open).toEqual(["b"]);
    expect(second.events.map((e) => e.type)).toEqual(["turn.start", "hitl.ask", "turn.done"]);
    expect(fold(first.events, second.events).turns.at(-1)?.outcome).toEqual({ type: "paused", asks: [listed("b")] });
  });

  it("gives the same questions as a paused turn that the host appends after flush()", async () => {
    const { events, stream } = await drive(nested(), "x", "i", false);
    let seq = events.length - 1;
    const asks = createOpenaiInput().openAsks(stream.state).map(({ ask }) => ask);
    const appended: AgEvent[] = [
      { type: "turn.start", seq: ++seq, turnId: "turn_own", threadId: "openai" },
      ...asks.map((ask): AgEvent => ({ type: "hitl.ask", seq: ++seq, turnId: "turn_own", ...ask })),
      { type: "turn.done", seq: ++seq, turnId: "turn_own", outcome: { type: "paused", asks }, finishReason: "paused" },
    ];
    expect(last([...events, ...appended])).toEqual(last((await drive(nested(), "x", "i")).events));
  });
});

describe("what the host pushes", () => {
  const created = { type: "raw_model_stream_event", data: { type: "model", event: { type: "response.created", response: { id: "r1" } } } };
  const push = (...natives: unknown[]): AgEvent[] => {
    const n = createOpenaiNormalizer({ invokeId: "i" });
    return [...natives.flatMap((e) => n.push(e as never)), ...n.flush()];
  };

  it("on a turn that is still open: its message ends, then the turn is paused", () => {
    expect(push(created, { type: OPENAI_HOST_ASK, ask: ownAsk("a") }).map((e) => e.type)).toEqual(["turn.start", "message.start", "hitl.ask", "message.end", "turn.done"]);
  });

  it("the same question twice is one", () => {
    const ask = { type: OPENAI_HOST_ASK, ask: ownAsk("a") };
    expect(asked(push(created, ask, ask))).toEqual(["approval_a"]);
  });

  it("a request that the stream repeats and no round waits for: asked once, and the paused turn names it", () => {
    const repeated = { type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem: { type: "hosted_tool_call", id: "q1", name: "send", providerData: { type: "mcp_approval_request", id: "q1" } } } };
    // The stream alone is enough, also when the app says that the run has returned: an open question is no success.
    for (const end of [[], [{ type: "__host_complete__", result: "" }]]) expect(last(push(created, repeated, ...end))).toEqual({ type: "paused", asks: [ownAsk("q1")] });
    expect(last(push(created))).toMatchObject({ type: "aborted" }); // the control
    const events = push(created, repeated, { type: OPENAI_HOST_ASK, ask: ownAsk("q1") });
    expect(asked(events)).toEqual(["approval_q1"]);
    expect(last(events)).toEqual({ type: "paused", asks: [ownAsk("q1")] });
  });

  describe("one that the app asked first and the stream then asks as an approval", () => {
    const call = { type: "function_call", id: "fc_a", call_id: "a", name: "a", arguments: "{}", status: "completed" };
    const raw = (event: Item) => ({ type: "raw_model_stream_event", data: { type: "model", event } });
    const rawItem = { type: "function_call", id: "fc_a", callId: "a", name: "a", arguments: "{}", status: "completed" };
    const waits = [created, raw({ type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } }), raw({ type: "response.function_call_arguments.done", output_index: 0, item_id: "fc_a", arguments: "{}" }), raw({ type: "response.completed", response: { id: "r1", status: "completed", output: [call] } }), { type: "run_item_stream_event", name: "tool_called", item: { type: "tool_call_item", rawItem } }];
    const shows = { type: "run_item_stream_event", name: "tool_approval_requested", item: { type: "tool_approval_item", rawItem } };
    const live = (events: AgEvent[]) => events.flatMap((e) => (e.type === "hitl.ask" ? [Object.fromEntries(Object.entries(e).filter(([k]) => !["type", "seq", "turnId"].includes(k)))] : []));
    it.each([
      ["a text", { ...ownAsk("a"), kind: "text", message: "Which city?" }],
      ["a form", { ...ownAsk("a"), kind: "form", message: "Where to?", schema: { type: "object", properties: { city: { type: "string" } } } }],
      ["an approval with words of the app's", { ...ownAsk("a"), message: "Pay 3 EUR to Ann?" }],
    ])("%s: the paused turn has it as it was asked", (_, ask) => {
      const events = push(...waits, { type: OPENAI_HOST_ASK, ask }, shows);
      expect(live(events)).toEqual([ask]);
      expect(last(events)).toEqual({ type: "paused", asks: [ask] });
    });
    it("after the stream's own: the question is the approval that was asked, live and on the turn", () => {
      const events = push(...waits, shows, { type: OPENAI_HOST_ASK, ask: { ...ownAsk("a"), kind: "text", message: "Which city?" } });
      const [ask] = live(events);
      expect(ask).toMatchObject({ kind: "approval", toolCallId: "a" });
      expect(last(events)).toEqual({ type: "paused", asks: [ask] });
    });
  });

  it("an ask that is none leaves a notice, and the turn closes as before", () => {
    for (const wrong of [{}, { ask: {} }, { ask: { askId: 1, kind: "approval" } }, { ask: { askId: "a", kind: "odd" } }]) {
      const events = push(created, { type: OPENAI_HOST_ASK, ...wrong });
      expect(events.find((e) => e.type === "ext.openai.unparsed")).toMatchObject({ unit: "event", reason: "malformed", name: OPENAI_HOST_ASK });
      expect(events.filter((e) => e.type === "error")).toHaveLength(0);
      expect(last(events)).toMatchObject({ type: "aborted" });
    }
  });

  it("a stop after it ends it", () => {
    expect(last(push(created, { type: OPENAI_HOST_ASK, ask: ownAsk("a") }, { type: "__host_cancelled__" }))).toMatchObject({ type: "aborted", reason: "cancelled" });
  });
});

describe("the address of a question that the app reports", () => {
  const push = (ask: Item) => {
    const n = createOpenaiNormalizer({ invokeId: "i", hostCompletion: true });
    const events = [...n.push({ type: OPENAI_HOST_ASK, ask } as never), ...n.flush()];
    for (const e of events) AgEvent.parse(e);
    const reducer = new Reducer();
    for (const e of events) reducer.push(e);
    const [turn] = reducer.result().turns;
    return { all: JSON.stringify(events), ask: events.find((e) => e.type === "hitl.ask"), stored: turn?.outcome?.type === "paused" ? turn.outcome.asks : undefined };
  };

  it("goes out as a web address, with all that is beside it as it is", () => {
    for (const url of ["https://x.example/form?id=1#a", "http://localhost:3000/", "HTTPS://x.example/@me", "https://x.example/?next=a:b@c"]) {
      const ask = { askId: "q", kind: "url", url, message: `Open ${url}`, metadata: { url, n: 1 } };
      expect(push(ask)).toMatchObject({ ask, stored: [ask] });
    }
  });

  it("any other address stands nowhere, live or stored, and the question is asked", () => {
    for (const url of ["https://user:pw@x.example/a", "HTTPS://user:pw@X.example/a", "https://user@x.example/a", "https://:pw@x.example/", "javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "file:///etc/hosts", "myapp://open"]) {
      const { all, ask, stored } = push({ askId: "q", kind: "url", url, toolCallId: "c", message: `Open ${url} now`, metadata: { as: new URL(url).href, deep: [{ text: `see ${url}` }], n: 1 }, authConfig: { scheme: "oauth2", authorizationUrl: url }, choices: [{ id: "a", label: url }] });
      for (const form of [url, new URL(url).href]) expect(all).not.toContain(JSON.stringify(form).slice(1, -1));
      const left = { askId: "q", kind: "url", toolCallId: "c", message: "Open [removed] now", metadata: { as: "[removed]", deep: [{ text: "see [removed]" }], n: 1 }, authConfig: { scheme: "oauth2", authorizationUrl: "[removed]" }, choices: [{ id: "a", label: "[removed]" }] };
      expect(stored).toEqual([left]);
      expect(ask).toMatchObject(left);
      expect(ask).not.toHaveProperty("url");
    }
  });

  it("one that is no address is left out, and cuts no word up", () => {
    for (const url of ["", "a", "/", "/login", "//x.example/a"]) {
      expect(push({ askId: "q", kind: "url", url, message: "See a map and/or /login/help" }).stored).toEqual([{ askId: "q", kind: "url", message: "See a map and/or /login/help" }]);
    }
  });

  it("the ids stay as they are: an answer is found by them", () => {
    const url = "https://user:pw@x.example/a";
    expect(push({ askId: url, kind: "url", url, toolCallId: url }).stored).toEqual([{ askId: url, kind: "url", toolCallId: url }]);
  });
});
