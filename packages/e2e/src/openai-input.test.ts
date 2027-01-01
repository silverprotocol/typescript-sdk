/**
 * From an input to the SDK's own calls, on the real Agents SDK with a scripted model: what the model
 * reads, which tools run, and what a client then sees.
 */
import { describe, expect, it } from "vitest";
import { Agent, applyPatchTool, computerTool, hostedMcpTool, run, Runner, RunState, shellTool, setTracingDisabled, tool, Usage, type AgentInputItem } from "@openai/agents";
import { type AgEvent, type AgInputPath, type AgInputRefusal, AgInputRefusedError, type AgMessage, type AgRunConfig, Reducer, RESULT_UNKNOWN } from "@silverprotocol/core";
import { clientTool, createOpenaiInput, createOpenaiNormalizer, editable, OPENAI_HOST_ASK, type OpenaiPause, type OpenaiGiven, type OpenaiHostWord } from "@silverprotocol/openai-agents";
import { z } from "zod";
import { askOf, shortIds } from "./openai-ask-ids.js";

setTracingDisabled(true);

const input = shortIds();
/** Everything that an app can let a sender set. */
const OPEN = { models: ["m2"], efforts: ["low"], temperature: true, topP: true, maxTokens: 50, toolChoice: true, toolChoiceNames: ["a"] } as const;
const asksOf = (pause: OpenaiPause) => input.openAsks(pause).map(({ ask }) => ask);

type Item = { [k: string]: unknown };
type Model = Exclude<ConstructorParameters<typeof Agent>[0]["model"], string | undefined>;
const usage = { requests: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2, inputTokensDetails: {}, outputTokensDetails: {} };
const calls = (...ids: string[]): Item[] => ids.map((id) => ({ type: "function_call", id: `fc_${id}`, callId: id, name: id, arguments: id === "sub" ? '{"input":"x"}' : "{}", status: "completed" }));
const says = (text: string): Item[] => [{ type: "message", id: `m_${text}`, role: "assistant", status: "completed", content: [{ type: "output_text", text }] }];
/** A scripted model, and what it was given each time. */
function model(...replies: Item[][]): { model: Model; read: unknown[] } {
  const read: unknown[] = [];
  let count = 0;
  const next = (request: { input: unknown }) => {
    read.push(structuredClone(request.input));
    return { id: `r${++count}`, output: replies.shift() ?? [], usage };
  };
  const made = {
    getResponse: (request: { input: unknown }) => {
      const { id, output } = next(request);
      return Promise.resolve({ responseId: id, output, usage: new Usage(usage) });
    },
    async *getStreamedResponse(request: { input: unknown }) {
      yield { type: "response_started" };
      yield { type: "response_done", response: next(request) };
    },
  };
  return { model: made as unknown as Model, read };
}
const user = (...content: AgMessage["content"]): AgMessage => ({ id: "m1", role: "user", content });

async function drive(agent: Agent, input: unknown, invokeId: string, report: readonly unknown[] = []) {
  const stream = await run(agent, input as string, { stream: true });
  const n = createOpenaiNormalizer({ invokeId });
  const events: AgEvent[] = [...report.flatMap((e) => n.push(e as never))];
  for await (const e of stream) events.push(...n.push(e as never));
  await stream.completed;
  for (const ask of asksOf(stream.state)) events.push(...n.push({ type: OPENAI_HOST_ASK, ask }));
  events.push(...n.flush());
  return { stream, events };
}
function view(...runs: AgEvent[][]) {
  const r = new Reducer();
  for (const e of runs.flat()) r.push(e);
  expect(r.needsResync).toBe(false);
  return r.result();
}
/** An agent with approvals for `names`; `ran` says which tools ran. */
function gated(names: string[], ...replies: Item[][]) {
  const ran: string[] = [];
  const m = model(...replies);
  const tools = names.map((name) => tool({ name, description: "d", parameters: z.object({}), needsApproval: true, execute: () => (ran.push(name), Promise.resolve(`did ${name}`)) }));
  return { agent: new Agent({ name: "A", model: m.model, tools }), ran, read: m.read, tools };
}
const yes = (id: string) => ({ askId: `approval_${id}`, status: "resolved" });
const no = (id: string, reason?: string) => ({ askId: `approval_${id}`, status: "declined", ...(reason !== undefined ? { reason } : {}) });
/** What was refused. Everything else that is thrown fails the test. */
const refusal = (act: () => unknown): readonly { path: AgInputPath; code: AgInputRefusal }[] => {
  try {
    act();
  } catch (e) {
    if (e instanceof AgInputRefusedError) return e.refused;
    throw e;
  }
  throw new Error("nothing was thrown");
};
const given = (...answers: unknown[]): OpenaiGiven[] => [{ forInputId: "in1", answers }];
/** The app says that no call of the pause had started. */
const fresh: OpenaiHostWord = { inputIds: ["in1"], started: [] };
const INCOMPLETE = { path: [], code: "incomplete" };

describe("a user's message", () => {
  const PNG = "iVBORw0KGgo=";
  it("sound is named for what it is, as an audio block and as a file", () => {
    const source = { type: "base64" as const, mediaType: "audio/wav", data: "AAAA" };
    const { native, notApplied } = input.messages([user({ type: "text", text: "Hear" }, { type: "audio", source }, { type: "file", source }, { type: "code", language: "a", code: "b" })]);
    expect(native).toMatchObject([{ content: [{ type: "input_text", text: "Hear" }] }]);
    expect(notApplied.map(({ path, reason }) => [path.at(-1), reason])).toEqual([[1, "Sound and film are not handed on."], [2, "Sound and film are not handed on."], [3, "A user's message can't have this kind of block."]]);
  });
  it("reaches the model as its text and its files", async () => {
    const { model: m, read } = model(says("ok"));
    const { native, notApplied } = input.messages([user({ type: "text", text: "Look" }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PNG } }, { type: "file", filename: "a.pdf", source: { type: "base64", mediaType: "application/pdf", data: "JVBERi0=" } })]);
    expect(notApplied).toEqual([]);
    await drive(new Agent({ name: "A", model: m }), [...native] satisfies AgentInputItem[], "i");
    expect(read).toEqual([[{ role: "user", content: [{ type: "input_text", text: "Look" }, { type: "input_image", image: `data:image/png;base64,${PNG}` }, { type: "input_file", file: "data:application/pdf;base64,JVBERi0=", filename: "a.pdf" }] }]]);
  });

  it("a link and a file id go in only if the app allows them for this sender", () => {
    const link = { type: "url" as const, url: "https://a.example/i.png", mediaType: "image/png" };
    const id = { type: "file" as const, fileId: "file-1" };
    const message = [user({ type: "text", text: "x" }, { type: "image", source: link }, { type: "file", source: id })];
    const paths = [{ path: ["messages", 0, "content", 1] }, { path: ["messages", 0, "content", 2] }];
    for (const setup of [undefined, {}, { allowSource: () => false }]) expect(shortIds(setup).messages(message)).toMatchObject({ native: [{ content: [{ type: "input_text", text: "x" }] }], notApplied: paths });
    expect(shortIds({ allowSource: () => true }).messages(message)).toEqual({
      native: [{ role: "user", content: [{ type: "input_text", text: "x" }, { type: "input_image", image: link.url }, { type: "input_file", file: { id: "file-1" } }] }],
      notApplied: [],
      report: [],
      ids: [{ id: "m1" }],
    });
    expect(shortIds({ allowSource: (source) => source.type === "url" }).messages(message).notApplied.map(({ path }) => ({ path }))).toEqual([paths[1]]);
  });

  it("nothing but text and files goes in, whatever else a part or the message holds", () => {
    const extra = { providerMetadata: { a: "PLANTED" }, _meta: { b: "PLANTED" }, annotations: { audience: ["user" as const] }, providerData: { c: "PLANTED" } };
    const content = [{ type: "text", text: "x", ...extra }, { type: "image", source: { type: "base64", mediaType: "image/png", data: PNG }, ...extra }];
    const message = { id: "m1", role: "user", content, metadata: { d: "PLANTED" }, agentName: "PLANTED", providerData: { e: "PLANTED" } } as unknown as AgMessage;
    expect(input.messages([message]).native).toEqual([{ role: "user", content: [{ type: "input_text", text: "x" }, { type: "input_image", image: `data:image/png;base64,${PNG}` }] }]);
  });

  it("a block of another kind, sound and film are named, and a message with nothing left is no message", () => {
    const blocks = [{ type: "tool-result", toolCallId: "c", content: [], outcome: "ok" }, { type: "reasoning", text: "t" }, { type: "file", source: { type: "base64", mediaType: "audio/wav", data: "AA==" } }, { type: "file", source: { type: "base64", mediaType: "video/mp4", data: "AA==" } }] as unknown as AgMessage["content"];
    const { native, notApplied } = input.messages([user(...blocks)]);
    expect(native).toEqual([]);
    expect(notApplied.map(({ path }) => path)).toEqual(blocks.map((_, i) => ["messages", 0, "content", i]));
  });

  it("a message of another role throws", () => {
    for (const role of ["assistant", "system", "tool"] as const) expect(refusal(() => input.messages([user({ type: "text", text: "a" }), { ...user({ type: "text", text: "x" }), role }]))).toEqual([{ code: "role", path: ["messages", 1, "role"] }]);
  });
});

describe("the answers to a pause", () => {
  it("yes to one and no to the other: one resume, one tool runs, and the model reads why", async () => {
    const { agent, ran, read } = gated(["a", "b"], calls("a", "b"), says("done"));
    const first = await drive(agent, "x", "i1");
    const state = await RunState.fromString(agent, first.stream.state.toString());
    expect(asksOf(state)).toEqual([{ askId: askOf("a"), kind: "approval", toolCallId: "a" }, { askId: askOf("b"), kind: "approval", toolCallId: "b" }]);
    // From two people, in two inputs.
    const { native, notApplied, report } = input.answers(state, [...given(no("b", "Too expensive")), ...given(yes("a"))], fresh);
    expect([notApplied, report]).toEqual([[], [{ type: "__host_denied__", toolCallId: "b" }]]);
    const second = await drive(agent, native, "i2", report);
    expect(ran).toEqual(["a"]);
    expect(JSON.stringify(read.at(-1))).toContain("Too expensive");
    const { messages, turns } = view(first.events, second.events);
    expect(turns.at(-1)?.outcome).toEqual({ type: "success" });
    const results = messages.flatMap((m) => m.content.flatMap((c) => (c.type === "tool-result" ? [[c.toolCallId, c.outcome]] : [])));
    expect(results).toEqual([["a", "ok"], ["b", "denied"]]);
  });

  it("without the report, a refusal in the app's own words can't be told from another result", async () => {
    const { agent } = gated(["a"], calls("a"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const { native } = input.answers(stream.state, given(no("a", "Too expensive")), fresh);
    expect((await drive(agent, native, "i2")).events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "ok" });
  });

  it("an incomplete set throws, `check` names what is open, and nothing has changed: a complete one still works", async () => {
    const { agent, ran } = gated(["a", "b"], calls("a", "b"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const before = stream.state.toString();
    for (const some of [[], given(), given(yes("a"))]) {
      expect(refusal(() => input.answers(stream.state, some, fresh))).toEqual([INCOMPLETE]);
      expect(input.check(stream.state, some, fresh)).toMatchObject({ missing: some[0]?.answers?.length === 1 ? [{ ask: { askId: askOf("b") } }] : [{ ask: { askId: askOf("a") } }, { ask: { askId: askOf("b") } }], refused: [] });
    }
    expect(stream.state.toString()).toBe(before);
    await drive(agent, input.answers(stream.state, given(yes("a"), yes("b")), fresh).native, "i2");
    expect(ran.sort()).toEqual(["a", "b"]);
  });

  it("a wrong answer throws before anything has changed, also beside right ones; `check` says the same and never throws", async () => {
    const { agent } = gated(["a", "b"], calls("a", "b"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const before = stream.state.toString();
    const cases: [OpenaiGiven, AgInputRefusal, AgInputPath][] = [
      [{ forInputId: "in1", answers: [yes("zz")] }, "not-open", [1, "answers", 0, "askId"]],
      [{ forInputId: "in1", answers: [yes("a")] }, "twice", [1, "answers", 0, "askId"]],
      [{ forInputId: "in1", answers: [{ ...yes("b"), reply: { city: "Rome" } }] }, "edit-not-applicable", [1, "answers", 0, "reply"]],
      [{ forInputId: "in1", answers: [{ ...yes("b"), grantModeId: "always" }] }, "malformed", [1, "answers", 0, "grantModeId"]],
      [{ forInputId: "in1", answers: [{ askId: "approval_b", status: "approved" }] }, "malformed", [1, "answers", 0]],
      [{ forInputId: "in1", answers: [{ askId: "approval_b" }] }, "malformed", [1, "answers", 0]],
      [{ forInputId: "in1", answers: [null] }, "malformed", [1, "answers", 0]],
      [{ forInputId: "in1", results: [{ toolCallId: "b", content: [] }] }, "not-open", [1, "results", 0, "toolCallId"]],
      [{ messages: [{ ...user({ type: "text", text: "x" }), role: "assistant" }] }, "role", [1, "messages", 0, "role"]],
    ];
    for (const [wrong, code, path] of cases) {
      const all = [...given(yes("a")), wrong];
      expect(refusal(() => input.answers(stream.state, all, fresh))).toEqual(expect.arrayContaining([{ code, path }]));
      expect(input.check(stream.state, all, fresh).refused).toEqual([{ code, path }]);
      // Also when the set is complete without it.
      const complete = [...given(yes("a")), wrong, ...given(no("b"))];
      if (code !== "twice") expect(refusal(() => input.answers(stream.state, complete, fresh))).toContainEqual({ code, path });
    }
    expect(stream.state.toString()).toBe(before);
  });

  it("a dismissed question is a no, and so is the app's own; what can't be passed on is named", async () => {
    const { agent, ran } = gated(["a", "b", "c"], calls("a", "b", "c"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const key = input.openAsks(stream.state)[2]?.key ?? "";
    const { native, notApplied, report } = input.answers(stream.state, [...given({ askId: "approval_a", status: "cancelled", reason: "x" }, { ...yes("b"), reason: "fine" })], { inputIds: ["in1"], started: [], deny: [key] });
    expect(notApplied.map(({ path }) => path)).toEqual([[0, "answers", 0, "reason"], [0, "answers", 1, "reason"]]);
    expect(report).toEqual([{ type: "__host_denied__", toolCallId: "a" }, { type: "__host_denied__", toolCallId: "c" }]);
    await drive(agent, native, "i2", report);
    expect(ran).toEqual(["b"]);
  });

  it("questions of an agent used as a tool count too, though the stream shows none", async () => {
    const inner = gated(["a", "b"], calls("a", "b"), says("inner"));
    const { model: m } = model(calls("sub"), says("done"));
    const outer = new Agent({ name: "O", model: m, tools: [inner.agent.asTool({ toolName: "sub", toolDescription: "d" })] });
    const first = await drive(outer, "x", "i1");
    const state = await RunState.fromString(outer, first.stream.state.toString());
    expect(view(first.events).turns.at(-1)?.outcome).toEqual({ type: "paused", asks: asksOf(state) });
    expect(refusal(() => input.answers(state, given(yes("a")), fresh))).toEqual([INCOMPLETE]);
    const { native, report } = input.answers(state, given(yes("a"), no("b")), fresh);
    const second = await drive(outer, native, "i2", report);
    expect(inner.ran).toEqual(["a"]);
    expect(view(first.events, second.events).turns.at(-1)?.outcome).toEqual({ type: "success" });
  });

  it("a new message beside the answers: the model reads the results first", async () => {
    const { agent, read } = gated(["a"], calls("a"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const { native } = input.answers(stream.state, [{ forInputId: "in1", answers: [yes("a")], messages: [user({ type: "text", text: "And be quick" })] }], fresh);
    await drive(agent, native, "i2");
    const last = JSON.stringify(read.at(-1));
    expect(last.indexOf("did a")).toBeGreaterThan(-1);
    expect(last.indexOf("And be quick")).toBeGreaterThan(last.indexOf("did a"));
  });
});

describe("requests that no answer can name", () => {
  /** The SDK's saved run, as far as it is used. Made up: each SDK from 0.15.0 to 0.25.0 stops an agent that
   *  repeats a call id before it asks. It does ask when an agent used as a tool has the same id (below). */
  const pauseOf = (...ids: (string | undefined)[]) => {
    const done: string[] = [];
    const items = ids.map((callId) => ({ rawItem: { ...(callId !== undefined ? { callId } : {}), name: "t" } }));
    const pause: OpenaiPause = { getInterruptions: () => items, approve: (i) => void done.push(`yes ${items.indexOf(i)}`), reject: (i) => void done.push(`no ${items.indexOf(i)}`), addInput: () => undefined };
    return { pause, done };
  };

  it("two with one id: both get a no, whatever was answered; a third is answered as usual", () => {
    const { pause, done } = pauseOf("a", "b", "a");
    const open = input.openAsks(pause);
    // Built from the id, not from the place in the list: the app uses a key again after a restart.
    expect(open.map(({ key }) => key)).toEqual(["a", "b", "a#2"]);
    expect(input.openAsks(pauseOf("b").pause)[0]?.key).toBe("b");
    expect(new Set(input.openAsks(pauseOf("a", "a", "a#2", "", undefined).pause).map(({ key }) => key)).size).toBe(5);
    expect(input.check(pause, [], fresh).missing).toEqual([{ ask: open[1]?.ask, key: "b" }]);
    const { notApplied, report } = input.answers(pause, given(yes("a"), yes("b")), fresh);
    expect(notApplied.map(({ path }) => path)).toEqual([[0, "answers", 0]]);
    expect(done.sort()).toEqual(["no 0", "no 2", "yes 1"]);
    // The result of either can only be a refusal.
    expect(report).toEqual([{ type: "__host_denied__", toolCallId: "a" }, { type: "__host_denied__", toolCallId: "a" }]);
  });

  it("one id in the agent and in an agent used as a tool: the SDK asks for both, both get a no, and nothing runs", async () => {
    const inner = gated(["a"], calls("a"), says("inner"));
    const ran: string[] = [];
    const own = tool({ name: "own", description: "d", parameters: z.object({}), needsApproval: true, execute: () => (ran.push("own"), Promise.resolve("R")) });
    const outer = new Agent({ name: "O", model: model([{ ...calls("a")[0]!, name: "own" }, ...calls("sub")], says("done")).model, tools: [own, inner.agent.asTool({ toolName: "sub", toolDescription: "d" })] });
    const { stream } = await drive(outer, "x", "i1");
    expect(input.openAsks(stream.state).map(({ key }) => key)).toEqual(["a", "a#2"]);
    const { native, notApplied, report } = input.answers(stream.state, given(yes("a")), fresh);
    expect(notApplied.map(({ path }) => path)).toEqual([[0, "answers", 0]]);
    await drive(outer, native, "i2", report);
    expect([...ran, ...inner.ran]).toEqual([]);
  });

  it("two runs of one agent side by side that ask for the same call: whatever is answered, each gets a no, and nothing runs", async () => {
    const answers = [yes("a"), no("a")];
    for (const given_ of [[], [answers[0]!], [answers[1]!], [answers[0]!, answers[0]!], [answers[0]!, answers[1]!]]) {
      const inner = gated(["a"], calls("a"), calls("a"), says("inner"), says("inner"));
      const twice = ["s1", "s2"].map((callId) => ({ ...calls("sub")[0]!, id: `fc_${callId}`, callId }));
      const outer = new Agent({ name: "O", model: model(twice, says("done")).model, tools: [inner.agent.asTool({ toolName: "sub", toolDescription: "d" })] });
      const { stream } = await drive(outer, "x", "i1");
      expect(input.openAsks(stream.state).map(({ key }) => key)).toEqual(["a", "a#2"]);
      const { native, report } = input.answers(stream.state, given(...given_), fresh);
      const { stream: end } = await drive(outer, native, "i2", report);
      expect([end.finalOutput, inner.ran]).toEqual(["done", []]);
    }
  });

  it("one without an id gets a no; the others are answered as usual", () => {
    const { pause, done } = pauseOf("a", undefined, "");
    expect(input.answers(pause, given(yes("a")), fresh).report).toEqual([]);
    expect(done.sort()).toEqual(["no 1", "no 2", "yes 0"]);
  });
});

describe("a message into a running run", () => {
  const late = () => [...input.messages([user({ type: "text", text: "Also this" })]).native];
  it("is read by the next model call; nothing is left over", async () => {
    const m = model(calls("a"), says("done"));
    let live: Awaited<ReturnType<typeof drive>>["stream"] | undefined;
    const agent = new Agent({ name: "A", model: m.model, tools: [tool({ name: "a", description: "d", parameters: z.object({}), execute: () => (live?.state.addInput(late()), Promise.resolve("R")) })] });
    live = await run(agent, "x", { stream: true });
    for await (const _ of live);
    await live.completed;
    expect(JSON.stringify(m.read.at(-1))).toContain("Also this");
    expect(live.state.pendingInput).toEqual([]);
  });

  it("during the last answer: no model reads it, and it waits in `pendingInput` for the next run", async () => {
    const m = model(says("done"), says("ok"));
    const agent = new Agent({ name: "A", model: m.model });
    const stream = await run(agent, "x", { stream: true });
    let put = false;
    for await (const _ of stream) if (!put) stream.state.addInput(late()), (put = true);
    await stream.completed;
    expect(JSON.stringify(m.read)).not.toContain("Also this");
    expect(stream.state.pendingInput).toMatchObject(late());
    await drive(agent, [...stream.history, ...stream.state.pendingInput], "i2");
    expect(JSON.stringify(m.read.at(-1))).toContain("Also this");
  });

  it("in a run that is stopped: it waits, and the saved state hands it over by itself, once", async () => {
    const m = model(calls("a"), says("done"));
    const stop = new AbortController();
    let live: Awaited<ReturnType<typeof drive>>["stream"] | undefined;
    const agent = new Agent({ name: "A", model: m.model, tools: [tool({ name: "a", description: "d", parameters: z.object({}), execute: () => (live?.state.addInput(late()), stop.abort(), Promise.resolve("R")) })] });
    live = await run(agent, "x", { stream: true, signal: stop.signal });
    for await (const _ of live);
    await live.completed;
    expect(JSON.stringify(m.read)).not.toContain("Also this");
    expect(live.state.pendingInput).toMatchObject(late());
    await drive(agent, await RunState.fromString(agent, live.state.toString()), "i2");
    expect(JSON.stringify(m.read.at(-1)).split("Also this")).toHaveLength(2);
  });
});

describe("what the converter says it can apply", () => {
  it("is what it has a function for", () => {
    expect(input.support.kinds).toEqual(["start", "send", "interject", "stop"]);
    expect(input.support.members).toEqual(["messages", "answers", "results", "run"]);
    expect(input.stop().native).toEqual({ abort: true, push: { type: "__host_cancelled__" } });
    const all = createOpenaiInput(OPEN);
    const { native, notApplied } = all.settings({ model: "m2", temperature: 1, topP: 1, maxTokens: 1, toolChoice: "auto", reasoning: { mode: "enabled", effort: "low" } });
    expect([...Object.keys(native.modelSettings ?? {}), "model"].sort()).toEqual([...all.support.settings].sort());
    expect(notApplied).toEqual([]);
    expect(input.support.settings).toEqual([]);
  });
});

describe("a call that may have run before the server stopped", () => {
  it("never runs again; the model reads that nobody knows, and the record says error, not denied", async () => {
    const { agent, ran, read } = gated(["a", "b"], calls("a", "b"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const [a] = input.openAsks(stream.state);
    // Also when somebody says yes to it a second time.
    const { native, notApplied, report } = input.answers(stream.state, given(yes("a"), yes("b")), { inputIds: ["in1"], started: [a?.key ?? ""] });
    expect(notApplied.map(({ path }) => path)).toEqual([[0, "answers", 0]]);
    const second = await drive(agent, native, "i2", report);
    expect(ran).toEqual(["b"]);
    expect(JSON.stringify(read.at(-1))).toContain("It is not known whether this call ran");
    expect(second.events.find((e) => e.type === "tool.done" && e.toolCallId === "a")).toMatchObject({ outcome: "error", isError: true, content: [{ type: "text", text: RESULT_UNKNOWN }] });
  });

  it("a shell, a patch, a computer and a hosted call say the same to a client, and a report of the app changes nothing", async () => {
    const never = () => Promise.reject(new Error("must not run"));
    const cases: [Item, Agent["tools"][number]][] = [
      [{ type: "shell_call", id: "sh", callId: "c", status: "completed", action: { commands: ["ls"] } }, shellTool({ shell: { run: never }, needsApproval: true })],
      [{ type: "apply_patch_call", id: "ap", callId: "c", status: "completed", operation: { type: "delete_file", path: "a" } }, applyPatchTool({ editor: { createFile: never, updateFile: never, deleteFile: never }, needsApproval: true })],
      [{ type: "computer_call", id: "co", callId: "c", status: "completed", action: { type: "wait" } }, computerTool({ computer: { environment: "browser", dimensions: [1, 1], ...Object.fromEntries(["screenshot", "click", "doubleClick", "scroll", "type", "wait", "move", "keypress", "drag"].map((name) => [name, never])) } as never, needsApproval: true })],
      [{ type: "hosted_tool_call", id: "c", name: "pay", arguments: "{}", status: "completed", providerData: { type: "mcp_approval_request", id: "c", server_label: "s", name: "pay", arguments: "{}" } }, hostedMcpTool({ serverLabel: "s", serverUrl: "https://s.example", requireApproval: "always" })],
    ];
    for (const [call, theTool] of cases) {
      const m = model([call], says("done"));
      const agent = new Agent({ name: "A", model: m.model, tools: [theTool] });
      const { stream } = await drive(agent, "x", "i1");
      const { native, report } = input.answers(stream.state, [], { inputIds: ["in1"], started: ["c"] });
      expect(report).toEqual([]);
      const { events } = await drive(agent, native, "i2", [{ type: "__host_started__", toolCallId: "c" }]);
      expect(events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "error", content: [{ type: "text", text: RESULT_UNKNOWN }] });
      expect(JSON.stringify(events)).not.toContain("Check before you call");
      expect(events.some((e) => e.type === "ext.openai.unparsed" || e.type === "error")).toBe(false);
      expect(JSON.stringify(m.read.at(-1))).toContain("Check before you call");
    }
  });

  // The server stops while the second of two calls runs: that run is left alone in the middle, and
  // everything after it knows only what was saved before.
  it.each([
    ["with the calls written down before they start: no action runs twice", true, ["a", "b"], ["error", "error"]],
    ["control: with an empty list, both run a second time", false, ["a", "b", "a", "b"], ["ok", "ok"]],
  ] as [string, boolean, string[], string[]][])("%s", async (_, said, effects, outcomes) => {
    const done: string[] = [];
    const appWith = (stops: boolean, ...replies: Item[][]) => {
      let dead: () => void = () => undefined;
      const died = new Promise<void>((resolve) => (dead = resolve));
      const gate = (name: string) => tool({ name, description: name, parameters: z.object({}), needsApproval: true, execute: () => (done.push(name), stops && name === "b" ? (dead(), new Promise<string>(() => undefined)) : Promise.resolve(name)) });
      return { died, agent: new Agent({ name: "A", model: model(...replies).model, tools: [gate("a"), gate("b")] }) };
    };
    const before = await drive(appWith(false, calls("a", "b")).agent, "x", "i1");
    const saved = before.stream.state.toString();
    const answers = given(yes("a"), yes("b"));

    const first = appWith(true, says("never"));
    const state = await RunState.fromString(first.agent, saved);
    const writtenDown = JSON.stringify(input.openAsks(state).map(({ key }) => key));
    void drive(first.agent, input.answers(state, answers, fresh).native, "i2");
    await first.died;

    const next = appWith(false, says("done"));
    const again = await RunState.fromString(next.agent, saved);
    const { native, report } = input.answers(again, answers, { inputIds: ["in1"], started: said ? (JSON.parse(writtenDown) as string[]) : [] });
    const after = await drive(next.agent, native, "i3", report);
    expect(done).toEqual(effects);
    expect(after.events.flatMap((e) => (e.type === "tool.done" ? [e.outcome] : []))).toEqual(outcomes);
  });

  // The saved run knows the yes. So a forgotten word of the app is a refusal, never a second run.
  it.each([
    ["the app says that it had started", (key: string) => [[], { inputIds: ["in1"], started: [key] }]],
    ["the app says no", (key: string) => [[], { inputIds: ["in1"], started: [], deny: [key] }]],
    ["a person says no", () => [given(no("a")), fresh]],
    ["a person says yes again", () => [given(yes("a")), fresh]],
    ["nobody says anything", () => [[], fresh]],
  ] as [string, (key: string) => [OpenaiGiven[], OpenaiHostWord]][])("saved after the yes, and then %s: the tool never runs", async (_, second) => {
    const { agent, ran } = gated(["a"], calls("a"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const { native } = input.answers(stream.state, given(yes("a")), fresh);
    const state = await RunState.fromString(agent, native.toString());
    const before = state.toString();
    const key = input.openAsks(state)[0]?.key ?? "";
    try {
      const { native: again } = input.answers(state, ...second(key));
      await drive(agent, again, "i2");
    } catch (e) {
      if (!(e instanceof AgInputRefusedError)) throw e;
      expect(e.missing).toMatchObject([{ key, mayHaveRun: true }]);
      expect(state.toString()).toBe(before);
    }
    expect(ran).toEqual([]);
  });

  it("where the SDK lets the yes win, or can't be asked, the whole set is refused and nothing changes", () => {
    /** A run's context as SDK 0.15.0 has it: a yes for a call stays, whatever comes after it. */
    class Old {
      yes = new Set<unknown>();
      no = new Set<unknown>();
      approveTool(item: { rawItem: { callId: string } }) { this.yes.add(item.rawItem.callId); }
      rejectTool(item: { rawItem: { callId: string } }) { this.no.add(item.rawItem.callId); }
      isToolApproved({ callId }: { callId: string }) { return this.yes.has(callId) ? true : this.no.has(callId) ? false : undefined; }
    }
    class Newer extends Old {
      override rejectTool(item: { rawItem: { callId: string } }) { super.rejectTool(item); this.yes.delete(item.rawItem.callId); }
    }
    class Closed extends Old {
      constructor(only?: string) { super(); if (only === undefined) throw new Error("not for you"); }
    }
    const items = ["a", "b"].map((callId) => ({ rawItem: { type: "function_call", callId, name: "t", arguments: "{}" } }));
    for (const [context, refusedSet] of [[new Old(), true], [new Closed("x"), true], [new Newer(), false]] as [Old, boolean][]) {
      const done: string[] = [];
      const pause = { _context: context, getInterruptions: () => items, approve: (i: never) => (done.push("yes"), context.approveTool(i)), reject: (i: never) => (done.push("no"), context.rejectTool(i)), addInput: () => undefined };
      context.approveTool(items[0]!);
      const set = given(yes("b")), word = { inputIds: ["in1"], started: ["a"] };
      expect(input.check(pause, set, word).refused).toEqual(refusedSet ? [{ path: ["host", "started", 0], code: "not-offered" }] : []);
      if (refusedSet) expect(() => input.answers(pause, set, word)).toThrow(AgInputRefusedError);
      else input.answers(pause, set, word);
      expect(done).toEqual(refusedSet ? [] : ["no", "yes"]);
    }
  });

  it("the app has to say it; a result that it saved can go in for a function call, and for no other kind", async () => {
    const { agent } = gated(["a"], calls("a"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const key = input.openAsks(stream.state)[0]?.key ?? "";
    expect(refusal(() => input.answers(stream.state, given(yes("a")), { inputIds: ["in1"] } as unknown as OpenaiHostWord))).toEqual([{ path: ["host", "started"], code: "started-missing" }]);
    expect(input.check(stream.state, [], { inputIds: ["in1"], started: [], finished: [{ key, outcome: "R" }] })).toMatchObject({ missing: [], refused: [] });
    const patch = { getInterruptions: () => [{ rawItem: { type: "apply_patch_call", callId: "p" } }], approve: () => undefined, reject: () => undefined, addInput: () => undefined };
    expect(input.check(patch, [], { inputIds: ["in1"], started: [], finished: [{ key: "p", outcome: "R" }] }).refused).toEqual([{ path: ["host", "finished", 0], code: "not-offered" }]);
  });
});

describe("a tool whose arguments a person may change", () => {
  /** What an app saved of a run right after the answer. */
  const texts = new Map<object, string>();
  const saved = (state: object): string => texts.get(state) ?? "";
  const args = z.object({ to: z.string() });
  const send = (to: string, id = "c1"): Item => ({ type: "function_call", id: `fc_${id}`, callId: id, name: "send", arguments: JSON.stringify({ to }), status: "completed" });
  const edited = (to: unknown, id = "c1") => ({ ...yes(id), reply: { to } });
  function mail(...replies: Item[][]) {
    const ran: string[] = [];
    const m = model(...replies);
    const plain = tool({ name: "send", description: "d", parameters: args, needsApproval: true, execute: ({ to }) => (ran.push(to), Promise.resolve(`sent to ${to}`)) });
    const send = editable(plain, (reply) => args.strict().safeParse(reply).success);
    return { ran, plain, send, read: m.read, agent: new Agent({ name: "A", model: m.model, tools: [send] }) };
  }

  it.each([false, true])("runs with the changed ones, once; saved and restored: %s", async (saved) => {
    const { agent, ran, read } = mail([send("alice")], says("done"));
    const first = await drive(agent, "x", "i1");
    const state = saved ? await RunState.fromString(agent, first.stream.state.toString()) : first.stream.state;
    await drive(agent, input.answers(state, given(edited("bob")), fresh).native, "i2");
    expect(ran).toEqual(["bob"]);
    expect(JSON.stringify(read.at(-1))).toContain("sent to bob");
  });

  it("only the call that was meant gets them; a plain yes runs the model's", async () => {
    const { agent, ran } = mail([send("alice", "c1"), send("carol", "c2")], says("done"));
    const { stream } = await drive(agent, "x", "i1");
    await drive(agent, input.answers(stream.state, given(edited("bob"), yes("c2")), fresh).native, "i2");
    expect(ran.sort()).toEqual(["bob", "carol"]);
  });

  it("two conversations with one call id, resumed the other way round: each gets its own", async () => {
    const { agent, ran } = mail([send("alice")], [send("alice")], says("done"), says("done"));
    const states = [(await drive(agent, "x", "i1")).stream.state.toString(), (await drive(agent, "x", "i2")).stream.state.toString()];
    const [one, two] = await Promise.all(states.map((state) => RunState.fromString(agent, state)));
    const first = input.answers(one!, given(edited("bob")), fresh).native;
    const second = input.answers(two!, given(yes("c1")), fresh).native;
    await drive(agent, second, "i3");
    expect(ran).toEqual(["alice"]);
    await drive(agent, first, "i4");
    expect(ran).toEqual(["alice", "bob"]);
  });

  it("two conversations that share one context object: a yes to the one is no yes to the other's change", async () => {
    const { agent, ran } = mail([send("alice")], [send("alice")], says("done"), says("done"));
    const context = {};
    const pause = async () => {
      const stream = await run(agent, "x", { stream: true, context });
      for await (const _ of stream);
      await stream.completed;
      return stream.state;
    };
    const [one, two] = [await pause(), await pause()];
    // The change waits while the other conversation goes on.
    input.answers(one, given(edited("bob")), fresh);
    await drive(agent, input.answers(two, given(yes("c1")), fresh).native, "i2");
    expect(ran).toEqual(["alice"]);
    await drive(agent, one, "i3");
    expect(ran).toEqual(["alice", "bob"]);
  });

  it("two pauses that share the SDK's own RunContext: while a change waits, any yes to the other is refused", async () => {
    const { agent } = mail([send("alice")]);
    const { stream } = await drive(agent, "x", "i1");
    const other: OpenaiPause & { _context: unknown } = { _context: stream.state._context, getInterruptions: () => stream.state.getInterruptions(), approve: () => undefined, reject: () => undefined, addInput: () => undefined };
    input.answers(stream.state, given(edited("bob")), fresh);
    // The context has the yes already. So the call may have run, and no answer to the other pause settles it.
    for (const answer of [yes("c1"), edited("eve")]) expect(refusal(() => input.answers(other, given(answer), fresh))).toContainEqual({ path: [0, "answers", 0, "askId"], code: "not-open" });
  });

  it("the same pause answered again: the last answer counts, not a change from before", async () => {
    const { agent, ran } = mail([send("alice")], says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const twice = () => ({ ...stream.state, _context: stream.state._context, getInterruptions: () => items, approve: () => undefined, reject: () => undefined, addInput: () => undefined });
    const items = stream.state.getInterruptions();
    const pause = twice() as unknown as OpenaiPause;
    input.answers(pause, given(edited("bob")), fresh);
    input.answers(pause, given(yes("c1")), fresh);
    stream.state.approve(items[0]!);
    await drive(agent, stream.state, "i2");
    expect(ran).toEqual(["alice"]);
  });

  it.each([
    ["saved after the answer, and restored", (state: { toString(): string }, agent: Agent) => RunState.fromString(agent, state.toString())],
    ["resumed a second time", async (state: { toString(): string }, agent: Agent) => (await drive(agent, state, "i2"), RunState.fromString(agent, saved(state)))],
  ] as [string, (state: never, agent: Agent) => Promise<unknown>][])("%s: the original never runs with the yes to a change", async (name, go) => {
    const { agent, ran } = mail([send("alice")], says("done"), says("done"));
    const { stream } = await drive(agent, "x", "i1");
    const { native } = input.answers(stream.state, given(edited("bob")), fresh);
    texts.set(native, native.toString());
    const again = await go(native as never, agent);
    await expect(drive(agent, again, "i3")).rejects.toThrow("Answer the saved pause again");
    expect(ran).toEqual(name.startsWith("saved") ? [] : ["bob"]);
  });

  it("the SDK's paused run still has the member that a change is kept by, and its tools get that very object", async () => {
    // Runs with each version of the SDK that is checked. Without the member every change is refused.
    let got: unknown;
    const look = tool({ name: "send", description: "d", parameters: args, needsApproval: true, execute: (_, context) => ((got = context), Promise.resolve("R")) });
    const agent = new Agent({ name: "A", model: model([send("alice")], says("done")).model, tools: [look] });
    const { stream } = await drive(agent, "x", "i1");
    const state = await RunState.fromString(agent, stream.state.toString());
    const kept: unknown = Reflect.get(state, "_context");
    expect(typeof kept).toBe("object");
    state.approve(state.getInterruptions()[0]!);
    await drive(agent, state, "i2");
    expect(got).toBe(kept);
  });

  it("one that needs no yes runs as usual", async () => {
    const ran: string[] = [];
    const free = editable(tool({ name: "send", description: "d", parameters: args, needsApproval: () => Promise.resolve(false), execute: ({ to }) => (ran.push(to), Promise.resolve("R")) }), () => true);
    await drive(new Agent({ name: "A", model: model([send("alice")], says("done")).model, tools: [free] }), "x", "i1");
    expect(ran).toEqual(["alice"]);
  });

  it("the tool's own schema checks them too; its input guardrail sees only the model's", async () => {
    const seen: string[] = [];
    const ran: string[] = [];
    const inputGuardrails = [{ type: "tool_input" as const, name: "g", run: ({ toolCall }: { toolCall: { arguments: string } }) => (seen.push(toolCall.arguments), Promise.resolve({ behavior: { type: "allow" as const } })) }];
    const loose = editable(tool({ name: "send", description: "d", parameters: args, needsApproval: true, inputGuardrails, execute: ({ to }) => (ran.push(to), Promise.resolve("R")) }), () => true);
    for (const to of [5, "bob"]) {
      const agent = new Agent({ name: "A", model: model([send("alice")], says("done")).model, tools: [loose] });
      const { stream } = await drive(agent, "x", "i1");
      await drive(agent, input.answers(stream.state, given(edited(to)), fresh).native, "i2");
    }
    expect(ran).toEqual(["bob"]);
    expect(seen).toEqual(['{"to":"alice"}', '{"to":"alice"}']);
  });

  it("changed ones that don't fit are refused, and so are any for a plain tool: nothing runs", async () => {
    const { agent, ran, plain } = mail([send("alice")]);
    const { stream } = await drive(agent, "x", "i1");
    for (const wrong of [edited(5), { ...yes("c1"), reply: { to: "bob", extra: 1 } }, { ...yes("c1"), reply: "bob" }, { ...yes("c1"), reply: ["bob"] }, { ...yes("c1"), reply: null }]) {
      expect(refusal(() => input.answers(stream.state, given(wrong), fresh))).toEqual([{ path: [0, "answers", 0, "reply"], code: "edit-not-applicable" }]);
    }
    for (const fits of [() => { throw new Error("E"); }, () => Promise.resolve(true) as unknown as boolean]) {
      const paused = await drive(new Agent({ name: "A", model: model([send("alice")]).model, tools: [editable(plain, fits)] }), "x", "i1");
      expect(input.check(paused.stream.state, given(edited("bob")), fresh).refused).toMatchObject([{ code: "edit-not-applicable" }]);
    }
    expect(ran).toEqual([]);
  });

  it("one that a run brings to another call with the same id: nothing runs, and the run fails", async () => {
    const { agent, ran } = mail([send("alice")], [send("mallory")], says("done"));
    const { stream } = await drive(agent, "x", "i1");
    input.answers(stream.state, given(edited("bob")), fresh);
    // The app starts another run with the same context instead, and approves the call there.
    const other = await run(agent, "x", { stream: true, context: stream.state._context.context });
    for await (const _ of other);
    await other.completed;
    other.state.approve(other.state.getInterruptions()[0]!);
    await expect(drive(agent, other.state, "i2")).rejects.toThrow("Answer the saved pause again");
    expect(ran).toEqual([]);
  });

  it("is used once: the same call, invoked again, doesn't run, and neither does one with other arguments", async () => {
    const { agent, ran, send: wrapped } = mail([send("alice")]);
    const { stream } = await drive(agent, "x", "i1");
    input.answers(stream.state, given(edited("bob")), fresh);
    const toolCall = stream.state.getInterruptions()[0]!.rawItem as never;
    const invoke = (call: unknown) => wrapped.invoke(stream.state._context as never, '{"to":"alice"}', { toolCall: call } as never);
    await invoke(toolCall);
    await expect(invoke(toolCall)).rejects.toThrow("Answer the saved pause again");
    expect(ran).toEqual(["bob"]);
    const next = mail([send("alice")]);
    const { stream: paused } = await drive(next.agent, "x", "i2");
    input.answers(paused.state, given(edited("bob")), fresh);
    await expect(next.send.invoke(paused.state._context as never, '{"to":"alice"}', { toolCall: send("mallory") } as never)).rejects.toThrow("An answer to another call");
    expect(next.ran).toEqual([]);
  });

  it("two tools of one name: nobody can say which one will run, so a change is refused", () => {
    const { send: wrapped, plain } = mail();
    const pauseWith = (tools: unknown[]) => ({ _context: { context: {} }, getInterruptions: () => [{ rawItem: send("alice"), agent: { tools } }], approve: () => undefined, reject: () => undefined, addInput: () => undefined });
    expect(input.check(pauseWith([wrapped]), given(edited("bob")), fresh).refused).toEqual([]);
    expect(input.check(pauseWith([wrapped, plain]), given(edited("bob")), fresh).refused).toMatchObject([{ code: "edit-not-applicable" }]);
  });

  it("in an agent used as a tool, saved and restored", async () => {
    const { agent: inner, ran } = mail([send("alice")], says("inner"));
    const outer = new Agent({ name: "O", model: model(calls("sub"), says("done")).model, tools: [inner.asTool({ toolName: "sub", toolDescription: "d" })] });
    const { stream } = await drive(outer, "x", "i1");
    const state = await RunState.fromString(outer, stream.state.toString());
    await drive(outer, input.answers(state, given(edited("bob")), fresh).native, "i2");
    expect(ran).toEqual(["bob"]);
  });
});

describe("a tool that the client runs", () => {
  function picker(needsApproval = true, options?: { asksPerson: boolean }) {
    let ran = 0;
    const m = model([{ ...calls("p")[0]!, name: "pick" }], says("done"));
    const pick = clientTool(tool({ name: "pick", description: "d", parameters: z.object({}), needsApproval, execute: () => ((ran += 1), Promise.resolve("never")) }), options);
    return { agent: new Agent({ name: "A", model: m.model, tools: [pick] }), read: m.read, ran: () => ran };
  }
  const result = (more: object) => [{ forInputId: "in1", results: [{ toolCallId: "p", content: [], ...more }] }];
  const TEXT = [{ type: "text", text: "Monday" }];

  it("one that holds nothing that the model can read is refused, and nothing runs; an empty one, or a no, is not", async () => {
    const picture = { type: "image", source: { type: "base64", mediaType: "image/png", data: "AAAA" } };
    const { agent, read } = picker();
    const { stream } = await drive(agent, "x", "i1");
    const host = { started: [], inputIds: ["in1"] };
    for (const content of [[picture], [{ type: "text", text: "" }, picture], [picture, { type: "file", source: { type: "base64", mediaType: "text/plain", data: "AAAA" } }]]) {
      expect(input.check(stream.state, result({ content }) as never, host).refused).toEqual([{ path: [0, "results", 0, "content"], code: "not-offered", reason: "Only a text of a client's result goes to the model." }]);
      expect(() => input.answers(stream.state, result({ content }) as never, host)).toThrow(AgInputRefusedError);
    }
    expect(read).toHaveLength(1);
    for (const fine of [{ content: [] }, { content: [{ type: "text", text: "" }] }, { content: [picture], structuredContent: {} }, { content: [picture], errorText: "No" }, { content: [picture], outcome: "denied" }]) {
      expect([fine, input.check(stream.state, result(fine) as never, host).refused]).toEqual([fine, []]);
    }
  });

  it.each([
    ["a text", { content: TEXT }, "Monday", []],
    ["structured content alone", { structuredContent: { day: 1 } }, '{\\"day\\":1}', []],
    ["a failure", { content: [], errorText: "No calendar", outcome: "error" }, "No calendar", [["outcome"]]],
    ["more than the model can read", { content: [...TEXT, { type: "image", source: { type: "url", url: "https://x.example/i" } }], structuredContent: {}, uiData: 1 }, "Monday", [["content", 1], ["uiData"], ["structuredContent"]]],
  ] as [string, object, string, unknown[][]][])("%s goes to the model, and what doesn't is named", async (_, more, text, left) => {
    const { agent, read, ran } = picker();
    const { stream } = await drive(agent, "x", "i1");
    const state = await RunState.fromString(agent, stream.state.toString());
    const { native, notApplied } = input.answers(state, result(more), fresh);
    expect(notApplied.map(({ path }) => path)).toEqual(left.map((at) => [0, "results", 0, ...at]));
    const after = await drive(agent, native, "i2");
    // It stands on the call's card too, once.
    const [card, ...others] = after.events.filter((e) => e.type === "tool.done");
    expect(others).toEqual([]);
    expect(JSON.stringify(card)).toContain(text);
    expect(JSON.stringify(read.at(-1))).toContain(text);
    expect(ran()).toBe(0);
  });

  it("a yes is no result; a no closes the call; a result that isn't the last is refused", async () => {
    const { agent, read } = picker();
    const { stream } = await drive(agent, "x", "i1");
    expect(refusal(() => input.answers(stream.state, given(yes("p")), fresh))).toContainEqual({ path: [0, "answers", 0, "status"], code: "reply-not-applicable" });
    for (const more of [{ outcome: "input_required" }, { willContinue: true }]) expect(refusal(() => input.answers(stream.state, result(more), fresh))).toEqual([{ path: [0, "results", 0], code: "not-offered" }]);
    const { native, report } = input.answers(stream.state, result({ outcome: "denied", content: TEXT }), fresh);
    const second = await drive(agent, native, "i2", report);
    expect(second.events.find((e) => e.type === "tool.done")).toMatchObject({ outcome: "denied" });
    expect(JSON.stringify(read.at(-1))).toContain("Monday");
  });

  describe("a reply to one that asks the person is its result", () => {
    const asker = () => picker(true, { asksPerson: true });
    const answer = (more: object = {}) => ({ askId: "approval_p", status: "resolved", reply: "Turin", ...more });
    const open = { inputIds: ["in1"], started: [] };

    it.each([["a text", "Turin", "Turin"], ["an object", { city: "Turin" }, '{\\"city\\":\\"Turin\\"}'], ["an empty text", "", '"text":""']] as const)("%s: the model reads it, also after a restart, and the tool's own code never runs", async (_, reply, seen) => {
      const { agent, read, ran } = asker();
      const { stream } = await drive(agent, "x", "i1");
      const state = await RunState.fromString(agent, stream.state.toString());
      const { native, notApplied, report } = input.answers(state, [{ forInputId: "in1", answers: [answer({ reply })] }], open);
      expect([notApplied, report]).toEqual([[], []]);
      const { events } = await drive(agent, native, "i2");
      expect(events.filter((e) => e.type === "tool.done")).toMatchObject([{ toolCallId: "p", outcome: "ok" }]);
      expect(JSON.stringify(read.at(-1))).toContain(seen);
      expect(ran()).toBe(0);
    });

    it("the app's own question goes out alone if it comes before the SDK's request and has its id", async () => {
      const { agent } = asker();
      const stream = await run(agent, "x", { stream: true });
      const n = createOpenaiNormalizer({ invokeId: "i1", hostCompletion: true });
      const events: AgEvent[] = [];
      for await (const native of stream) {
        if (native.type === "run_item_stream_event" && native.name === "tool_approval_requested")
          for (const { ask, runBy } of input.openAsks(stream.state)) if (runBy === "client") events.push(...n.push({ type: OPENAI_HOST_ASK, ask: { ...ask, kind: "text", message: "Which city?" } }));
        events.push(...n.push(native));
      }
      events.push(...n.flush());
      const asks = events.flatMap((e) => (e.type === "hitl.ask" ? [e] : []));
      expect(asks).toMatchObject([{ kind: "text", message: "Which city?", toolCallId: "p" }]);
      expect(events.at(-1)).toMatchObject({ type: "turn.done", outcome: { type: "paused", asks: [{ kind: "text", message: "Which city?" }] } });
      expect(input.check(stream.state, [{ forInputId: "in1", answers: [answer({ askId: asks[0]?.askId })] }], open)).toMatchObject({ refused: [], missing: [] });
    });

    it("of any other tool that the client runs it is refused: the client can have meant changed arguments", async () => {
      for (const options of [undefined, { asksPerson: false }]) {
        const { agent, read } = picker(true, options);
        const { stream } = await drive(agent, "x", "i1");
        for (const reply of [{ day: "Friday" }, "Turin"]) expect(refusal(() => input.answers(stream.state, [{ forInputId: "in1", answers: [answer({ reply })] }], open))).toContainEqual({ path: [0, "answers", 0, "status"], code: "reply-not-applicable" });
        expect(read).toHaveLength(1);
      }
    });

    it("what can't be taken is named at its place in what was given", async () => {
      const { agent } = asker();
      const { stream } = await drive(agent, "x", "i1");
      const check = (...inputs: object[]) => input.check(stream.state, inputs.map((one) => ({ forInputId: "in1", ...one })) as never, open);
      const other = { askId: "nobody", status: "resolved" };
      expect(check({ answers: [other, answer({ reason: "why" }), other] })).toMatchObject({ refused: [{ path: [0, "answers", 0, "askId"] }, { path: [0, "answers", 2, "askId"] }], notApplied: [{ path: [0, "answers", 1, "reason"] }], missing: [] });
      expect(check({ answers: [answer(), answer()] }).refused).toEqual([{ path: [0, "answers", 1, "askId"], code: "twice" }]);
      expect(check({ results: [{ toolCallId: "p", content: TEXT }] }, { answers: [other, answer()] }).refused).toMatchObject([{ path: [1, "answers", 0, "askId"] }, { path: [1, "answers", 1, "askId"], code: "twice" }]);
      // As the client guide builds an answer: with members that hold nothing, or what the question had given.
      for (const more of [{ token: undefined, requestState: undefined, reason: undefined, grantModeId: undefined }, { token: "t" }, { requestState: "s" }]) expect(check({ answers: [answer(more)] })).toMatchObject({ refused: [], notApplied: [], missing: [] });
      expect(check({ answers: [answer({ later: 1 })] })).toMatchObject({ refused: [], notApplied: [{ path: [0, "answers", 0, "later"] }], missing: [] });
      // A yes without one is no result, and a chosen rule for later calls has no place here.
      for (const more of [{ reply: undefined }, { grantModeId: "always" }]) expect(check({ answers: [answer(more)] }).refused).not.toEqual([]);
    });

    it("the same with modes for a yes, and on a call that the client doesn't run a reply is refused as before", async () => {
      const { agent } = asker();
      const { stream } = await drive(agent, "x", "i1");
      expect(shortIds({ grantModes: true }).check(stream.state, [{ forInputId: "in1", answers: [answer()] }], open)).toMatchObject({ refused: [], missing: [] });
      const own = new Agent({ name: "A", model: model([{ ...calls("p")[0]!, name: "pick" }]).model, tools: [tool({ name: "pick", description: "d", parameters: z.object({}), needsApproval: true, execute: () => Promise.resolve("R") })] });
      const { stream: other } = await drive(own, "x", "i1");
      expect(input.check(other.state, [{ forInputId: "in1", answers: [answer()] }], open).refused).toEqual([{ path: [0, "answers", 0, "reply"], code: "edit-not-applicable" }]);
    });

    it("without the ids of the paused inputs it counts for nothing", async () => {
      const { agent } = asker();
      const { stream } = await drive(agent, "x", "i1");
      expect(input.check(stream.state, [{ forInputId: "in1", answers: [answer()] }], { started: [] } as never)).toMatchObject({ refused: [{ code: "not-open" }], missing: [{ ask: { toolCallId: "p" } }] });
    });
  });

  it("made without `needsApproval`, it never runs, and the run fails", async () => {
    const { agent, ran } = picker(false);
    await expect(drive(agent, "x", "i1")).rejects.toThrow("No client has sent a result");
    expect(ran()).toBe(0);
  });
});

it("`check` never throws, whatever a sender wrote", async () => {
  const { agent } = gated(["a"], calls("a"));
  const { stream } = await drive(agent, "x", "i1");
  for (const wrong of [undefined, null, 7, "x", {}, [null], [7], [[]], [{ forInputId: "in1", answers: 7, results: "x", messages: {} }], [{ forInputId: "in1", answers: [[]], results: [null], messages: [null, 7, { role: "user" }, { role: 5, content: [] }, { id: "m", role: "user", content: [{ type: "file" }] }] }]]) {
    expect(input.check(stream.state, wrong as never, fresh).missing).toHaveLength(1);
    expect(() => input.answers(stream.state, wrong as never, fresh)).toThrow(AgInputRefusedError);
  }
  const link = [{ messages: [user({ type: "image", source: { type: "url", url: "https://x.example/i" } })] }];
  expect(shortIds({ allowSource: () => { throw new Error("E"); } }).check(stream.state, link, fresh).notApplied).toHaveLength(1);
});

describe("the settings of an input", () => {
  const CLOSED = "The app doesn't let a sender set this, or not so high.";
  const AGENT = "The agent sets this itself.";
  const wanted: AgRunConfig = { model: "m2", temperature: 0.2, topP: 0.9, maxTokens: 50, toolChoice: { type: "tool", name: "a" }, reasoning: { mode: "enabled", effort: "low", budgetTokens: 5 } };
  const paths = (left: readonly { path: readonly unknown[] }[]) => left.map(({ path }) => path.join("."));

  it("none is taken unless the app lets a sender set it, and each is named without its value", () => {
    const { native, notApplied } = createOpenaiInput().settings(wanted);
    expect(native).toEqual({});
    expect(notApplied).toEqual(["model", "temperature", "topP", "maxTokens", "toolChoice", "reasoning"].map((name) => ({ path: ["run", name], reason: CLOSED })));
  });

  it.each([
    ["model", { models: ["m2"] }, { model: "m2" }],
    ["temperature", { temperature: true }, { modelSettings: { temperature: 0.2 } }],
    ["topP", { topP: true }, { modelSettings: { topP: 0.9 } }],
    ["maxTokens", { maxTokens: 50 }, { modelSettings: { maxTokens: 50 } }],
    ["toolChoice", { toolChoiceNames: ["a"] }, { modelSettings: { toolChoice: "a" } }],
    ["reasoning", { efforts: ["low"] as const }, { modelSettings: { reasoning: { effort: "low" } } }],
  ])("one that is allowed opens no other: %s", (name, setup, native) => {
    const own = createOpenaiInput(setup);
    expect(own.support.settings).toEqual([name]);
    const read = own.settings(wanted);
    expect(read.native).toEqual(native);
    expect(paths(read.notApplied).filter((path) => path.split(".").length === 2)).toEqual(Object.keys(wanted).filter((other) => other !== name).map((other) => `run.${other}`));
  });

  it("go to the runner; what the app sets itself, or the SDK doesn't have, is named", () => {
    const more: AgRunConfig = { ...wanted, system: "PLANTED", stopSequences: ["x"], tools: [], pushNotification: { url: "https://x.example" } };
    const { native, notApplied } = createOpenaiInput(OPEN).settings(more);
    expect(native).toEqual({ model: "m2", modelSettings: { temperature: 0.2, topP: 0.9, maxTokens: 50, toolChoice: "a", reasoning: { effort: "low" } } });
    expect(paths(notApplied)).toEqual(["run.reasoning.budgetTokens", "run.system", "run.stopSequences", "run.tools", "run.pushNotification"]);
    expect(JSON.stringify(notApplied)).not.toContain("PLANTED");
    expect(new Runner(native).config.modelSettings).toMatchObject({ temperature: 0.2, maxTokens: 50 });
    expect(createOpenaiInput(OPEN).settings({})).toEqual({ native: {}, notApplied: [], report: [] });
  });

  it("a value that is not on the list, too high or of another kind is not taken, and not cut down", () => {
    const own = createOpenaiInput(OPEN);
    for (const run of [{ model: "m3" }, { model: 7 }, { maxTokens: 51 }, { maxTokens: 0 }, { maxTokens: -1 }, { maxTokens: 1.5 }, { maxTokens: "5" }, { temperature: "1" }, { temperature: Number.NaN }, { topP: null }, { toolChoice: "b" }, { toolChoice: { type: "tool", name: "b" } }, { toolChoice: { type: "tool" } }, { toolChoice: null }, { reasoning: { mode: "enabled", effort: "max" } }, { reasoning: { mode: "enabled", effort: "zz" } }]) {
      expect([run, own.settings(run as never)]).toEqual([run, { native: {}, notApplied: [{ path: ["run", Object.keys(run)[0]], reason: CLOSED }], report: [] }]);
    }
  });

  it("only `true` is a leave, and only a positive whole number is a limit", () => {
    for (const setup of [{ temperature: "yes", topP: 1, toolChoice: {} }, { maxTokens: Number.POSITIVE_INFINITY }, { maxTokens: "50" }, { maxTokens: 0 }, { maxTokens: 1.5 }]) {
      const own = createOpenaiInput(setup as never);
      expect(own.support.settings).toEqual([]);
      expect(own.settings({ temperature: 1, topP: 1, maxTokens: 1, toolChoice: "auto" }).native).toEqual({});
    }
  });

  it("the words of a tool choice and the names of tools are two leaves", () => {
    const set = (setup: object, toolChoice: unknown) => createOpenaiInput(setup).settings({ toolChoice } as never).native.modelSettings?.toolChoice;
    const named = (name: string) => ({ type: "tool", name });
    for (const word of ["auto", "none", "required"]) {
      expect(set({ toolChoice: true }, word)).toBe(word);
      expect(set({ toolChoiceNames: ["a", word] }, word)).toBeUndefined();
      // The SDK would take such a tool's name as the word.
      expect(set({ toolChoice: true, toolChoiceNames: [word] }, named(word))).toBeUndefined();
    }
    expect(set({ toolChoice: true }, named("a"))).toBeUndefined();
    expect(set({ toolChoice: true }, "a")).toBeUndefined();
    expect(set({ toolChoiceNames: ["a"] }, named("a"))).toBe("a");
  });

  it("what the agent sets itself wins in the SDK, so it is named and not given to the runner", async () => {
    const run = { model: "m2", temperature: 0.2, topP: 0.9, maxTokens: 50, toolChoice: "auto", reasoning: { mode: "enabled", effort: "low" } } as const;
    const own = createOpenaiInput(OPEN);
    const all = ["model", "temperature", "topP", "maxTokens", "toolChoice", "reasoning"];
    const cases: [ConstructorParameters<typeof Agent>[0], string[]][] = [
      [{ name: "A" }, []],
      [{ name: "A", model: "gpt-5.4" }, ["model"]],
      [{ name: "A", modelSettings: { temperature: 0.7 } }, ["temperature"]],
      [{ name: "A", modelSettings: { parallelToolCalls: false } }, []],
      [{ name: "A", modelSettings: { reasoning: { summary: "auto" } } }, []],
      [{ name: "A", model: "gpt-5.4", modelSettings: { temperature: 0.7, topP: 0.6, maxTokens: 9, toolChoice: "none", reasoning: { effort: "high" } } }, all],
    ];
    for (const [config, theirs] of cases) {
      const agent = new Agent(config);
      const { native, notApplied } = own.settings(run, agent);
      expect(notApplied).toEqual(theirs.map((name) => ({ path: ["run", name], reason: AGENT })));
      expect([...(native.model !== undefined ? ["model"] : []), ...Object.keys(native.modelSettings ?? {})]).toEqual(all.filter((name) => !theirs.includes(name)));
      // What the SDK does with everything the sender wanted: the same split.
      const asked: { model?: unknown; modelSettings?: Record<string, unknown> }[] = [];
      const model = { async getResponse(request: never) { asked.push(request); return { usage: new Usage(), output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "x" }] }] }; } };
      const names: unknown[] = [];
      const modelProvider = { getModel: (name: unknown) => (names.push(name), model) };
      await new Runner({ tracingDisabled: true, modelProvider: modelProvider as never, ...own.settings(run).native }).run(agent, "x");
      const sent = asked[0]?.modelSettings ?? {};
      expect(names[0] === "m2").toBe(!theirs.includes("model"));
      expect([sent["temperature"] === 0.2, sent["topP"] === 0.9, sent["maxTokens"] === 50, sent["toolChoice"] === "auto", (sent["reasoning"] as { effort?: string }).effort === "low"]).toEqual(all.slice(1).map((name) => !theirs.includes(name)));
    }
  });

  it("thinking: off is the effort `none`, on needs an effort, and what is not applied is named", () => {
    const own = createOpenaiInput({ efforts: ["none", "low", "high"] });
    const set = (reasoning: unknown) => {
      const { native, notApplied } = own.settings({ reasoning } as never);
      return [new Runner(native).config.modelSettings?.reasoning, notApplied.map(({ path, reason }) => [path.at(-1), reason])];
    };
    expect(set({ mode: "disabled" })).toEqual([{ effort: "none" }, []]);
    expect(set({ mode: "disabled", effort: "high" })).toEqual([{ effort: "none" }, [["effort", "Thinking is turned off."]]]);
    expect(set({ mode: "enabled", effort: "high" })).toEqual([{ effort: "high" }, []]);
    expect(set({ mode: "enabled" })).toEqual([undefined, [["reasoning", "The SDK turns thinking on by an effort only: name one."]]]);
    expect(set({ mode: "enabled", effort: "low", budgetTokens: 5 })).toEqual([{ effort: "low" }, [["budgetTokens", "The SDK has no such setting."]]]);
    expect(set({ mode: "enabled", effort: "low", summary: "auto" })).toEqual([{ effort: "low" }, [["summary", "AgJSON has no such setting."]]]);
    expect(createOpenaiInput({ efforts: ["low"] }).settings({ reasoning: { mode: "disabled" } })).toEqual({ native: {}, notApplied: [{ path: ["run", "reasoning"], reason: CLOSED }], report: [] });
  });

  it("a check of the app's that gives a promise is no yes, and one that fails later ends nothing", async () => {
    const failed: unknown[] = [];
    const listen = (reason: unknown): void => void failed.push(reason);
    process.on("unhandledRejection", listen);
    const later = { then: (_: unknown, no: (e: Error) => void) => no(new Error("late")) };
    for (const check of [async () => true, async () => { throw new Error("late"); }, () => later]) {
      const message = [{ id: "m", role: "user", content: [{ type: "file", source: { type: "url", url: "https://x.example/a" } }] }];
      expect(shortIds({ allowSource: check as never }).messages(message as never)).toMatchObject({ native: [], notApplied: [{ path: ["messages", 0, "content", 0] }] });
    }
    await new Promise((done) => setTimeout(done, 20));
    process.off("unhandledRejection", listen);
    expect(failed).toEqual([]);
  });

  it("a document goes to the model like the same file", () => {
    const send = (block: unknown, allow = false) => shortIds({ allowSource: () => allow }).messages([{ id: "m", role: "user", content: [block] }] as never);
    const source = { type: "base64", mediaType: "application/pdf", data: "JVBERi0=" };
    expect(send({ type: "document", source, title: "report.pdf" }).native).toEqual(send({ type: "file", source, filename: "report.pdf" }).native);
    expect(send({ type: "document", source }).native).toEqual([{ role: "user", content: [{ type: "input_file", file: "data:application/pdf;base64,JVBERi0=" }] }]);
    const link = { type: "document", source: { type: "url", url: "https://x.example/a.pdf" } };
    expect(send(link, true).native).toEqual([{ role: "user", content: [{ type: "input_file", file: { url: "https://x.example/a.pdf" } }] }]);
    expect(send(link)).toMatchObject({ native: [], notApplied: [{ path: ["messages", 0, "content", 0] }] });
  });

  it("an input without messages or settings gives none, as the README's line passes them", () => {
    const none = undefined as never;
    expect(input.messages(none)).toEqual({ native: [], notApplied: [], report: [], ids: [] });
    for (const run of [none, null as never]) expect(input.settings(run)).toEqual({ native: {}, notApplied: [], report: [] });
  });
});

describe("once and always", () => {
  const MODES = [{ id: "once", label: "This time" }, { id: "always", label: "Always for this tool" }];
  const modal = shortIds({ grantModes: true });
  const offer = (made: { agent: Agent }, invokeId: string, pause: unknown = "x", report: readonly unknown[] = []) => offered(made.agent, invokeId, pause, report);
  /** One run with the option, its events, and what the app has stored of its questions. */
  async function offered(agent: Agent, invokeId: string, pause: unknown, report: readonly unknown[]) {
    const asked: unknown[][] = [];
    const stream = await run(agent, pause as string, { stream: true });
    const n = createOpenaiNormalizer({ invokeId, grantModes: (...of) => (asked.push(of), MODES) });
    const events: AgEvent[] = report.flatMap((e) => n.push(e as never));
    for await (const e of stream) events.push(...n.push(e as never));
    await stream.completed;
    for (const { ask } of modal.openAsks(stream.state)) events.push(...n.push({ type: OPENAI_HOST_ASK, ask }));
    events.push(...n.flush());
    const asks = view(events).turns.flatMap(({ outcome }) => (outcome?.type === "paused" ? outcome.asks : []));
    return { stream, events, asks, asked };
  }

  it("each kind of request has its tool, and the choice comes back with it", async () => {
    const never = () => Promise.reject(new Error("never"));
    for (const [request, tools, tool_] of [
      [{ type: "function_call", id: "f", callId: "c", name: "a", arguments: "{}", status: "completed" }, gated(["a"]).tools, ["a", undefined]],
      [{ type: "shell_call", id: "sh", callId: "c", status: "completed", action: { commands: ["ls"] } }, [shellTool({ shell: { run: never }, needsApproval: true })], ["builtin:shell", undefined]],
      [{ type: "hosted_tool_call", id: "c", name: "mcp_approval_request", arguments: "{}", status: "completed", providerData: { type: "mcp_approval_request", id: "c", server_label: "bank", name: "pay", arguments: "{}" } }, [hostedMcpTool({ serverLabel: "bank", serverUrl: "https://x.example", requireApproval: "always" })], ["pay", "bank"]],
    ] as const) {
      const agent = new Agent({ name: "A", model: model([request]).model, tools: [...tools] as never });
      const { stream, asks, asked } = await offered(agent, "i", "x", []);
      expect(asked).toEqual([tool_]);
      expect(asks).toMatchObject([{ askId: askOf("c"), grantModes: MODES }]);
      const { granted, notApplied } = modal.answers(stream.state, given({ ...yes("c"), grantModeId: "always" }), { ...fresh, asks });
      const [toolName, serverName] = tool_;
      expect(granted).toEqual([{ key: "c", askId: askOf("c"), toolCallId: "c", toolName, ...(serverName !== undefined ? { serverName } : {}), mode: MODES[1] }]);
      expect(notApplied).toEqual([]);
    }
  });

  it("the SDK itself remembers nothing: the next call of the tool is asked again", async () => {
    const made = gated(["a"], calls("a"), [{ ...calls("a")[0], id: "fc_2", callId: "a2" }], says("done"));
    const first = await offer(made, "i1");
    const { native, report } = modal.answers(first.stream.state, given({ ...yes("a"), grantModeId: "always" }), { ...fresh, asks: first.asks });
    const second = await offer(made, "i2", native, report);
    expect(made.ran).toEqual(["a"]);
    expect(second.asks).toMatchObject([{ askId: askOf("a2"), grantModes: MODES }]);
  });

  it("a yes without its stored question runs nothing, and a no goes through", async () => {
    const made = gated(["a"], calls("a"), says("done"));
    const { stream, asks } = await offer(made, "i1");
    for (const host of [fresh, { ...fresh, asks: [] }]) expect(refusal(() => modal.answers(stream.state, given({ ...yes("a"), grantModeId: "once" }), host))).toMatchObject([{ code: "malformed" }, INCOMPLETE]);
    for (const bad of [yes("a"), { ...yes("a"), grantModeId: "all" }]) expect(refusal(() => modal.answers(stream.state, given(bad), { ...fresh, asks }))).toMatchObject([{ code: "malformed" }, INCOMPLETE]);
    expect(refusal(() => input.answers(stream.state, given({ ...yes("a"), grantModeId: "once" }), fresh))).toMatchObject([{ code: "malformed" }, INCOMPLETE]);
    expect(modal.check(stream.state, given({ ...yes("a"), grantModeId: "once" }), { ...fresh, asks })).toEqual({ missing: [], refused: [], notApplied: [] });
    expect(modal.answers(stream.state, given(no("a")), fresh).granted).toEqual([]);
    expect(made.ran).toEqual([]);
  });

  it("a request inside an agent used as a tool has no modes, but for those that the app puts on it", async () => {
    const m = model(calls("sub"), calls("a"), says("inner"), says("done"));
    const [inner] = gated(["a"]).tools;
    const agent = new Agent({ name: "A", model: m.model, tools: [new Agent({ name: "I", model: m.model, tools: [inner!] }).asTool({ toolName: "sub", toolDescription: "d" })] });
    const { stream, asks, asked } = await offered(agent, "i", "x", []);
    expect(asked).toEqual([]);
    expect(asks).toMatchObject([{ askId: askOf("a") }]);
    expect(asks[0]).not.toHaveProperty("grantModes");
    // Stored without modes: a plain yes.
    expect(modal.check(stream.state, given(yes("a")), { ...fresh, asks })).toEqual({ missing: [], refused: [], notApplied: [] });
    // The app names the tool beside the ask: then its function is asked.
    const n = createOpenaiNormalizer({ invokeId: "i", grantModes: (name) => (name === "a" ? MODES : undefined) });
    const named = [...n.push({ type: OPENAI_HOST_ASK, ask: asks[0], toolName: "a" } as never), ...n.flush()];
    expect(named.find((e) => e.type === "hitl.ask")).toMatchObject({ askId: askOf("a"), grantModes: MODES });
    const own = asks.map((ask) => ({ ...ask, grantModes: MODES }));
    expect(modal.answers(stream.state, given({ ...yes("a"), grantModeId: "always" }), { ...fresh, asks: own }).granted).toMatchObject([{ toolName: "a", mode: { id: "always" } }]);
  });

  it("a question that is asked again offers its modes again", async () => {
    const made = gated(["a"], calls("a"), says("done"));
    const { stream } = await offer(made, "i1");
    stream.state.approve(stream.interruptions[0]!); // the server stopped after it had said yes
    const again = (converter: typeof input) => converter.askAgain(stream.state, converter.openAsks(stream.state).map(({ key }) => key)).report;
    const { report } = { report: again(modal) };
    expect(report).toMatchObject([{ type: OPENAI_HOST_ASK, toolName: "a" }]);
    const n = createOpenaiNormalizer({ invokeId: "i2", grantModes: () => MODES });
    const events = [...report.flatMap((e) => n.push(e as never)), ...n.flush()];
    expect(view(events).turns.at(-1)?.outcome).toMatchObject({ type: "paused", asks: [{ grantModes: MODES }] });
  });

  it("an app that leaves the option out gives and gets what it did before", async () => {
    const made = gated(["a"], calls("a"), says("done"));
    const { stream, events } = await drive(made.agent, "x", "i1");
    expect(JSON.stringify(events)).not.toContain("grantModes");
    expect(input.answers(stream.state, given(yes("a")), fresh)).not.toHaveProperty("granted");
  });
});

/** An answer counts for the pause of the input that it names, and for no other. */
describe("the input that an answer names", () => {
  const pay = (n: number, callId = "c"): Item[] => [{ type: "function_call", id: `f${n}`, callId, name: "pay", arguments: JSON.stringify({ n }), status: "completed" }];
  const payer = (...replies: Item[][]) => {
    const ran: number[] = [];
    const tools = [tool({ name: "pay", description: "d", parameters: z.object({ n: z.number() }), needsApproval: true, execute: ({ n }) => (ran.push(n), Promise.resolve(`R${n}`)) })];
    return { agent: new Agent({ name: "A", model: model(...replies).model, tools }), ran };
  };
  const answer = (forInputId: string | undefined, ...answers: unknown[]): OpenaiGiven[] => [{ ...(forInputId !== undefined ? { forInputId } : {}), answers }];
  const of = (...inputIds: string[]): OpenaiHostWord => ({ started: [], inputIds });
  const OTHER = { path: [0, "forInputId"], code: "not-open" };

  it.each(["the next run", "the next run, after a restart", "another conversation"])("an earlier yes is refused in %s, and the person's yes for the new action counts", async (where) => {
    for (const second of [2, 1]) { // another action, and the same one again
      const { agent, ran } = payer(pay(1), says("done"), pay(second), says("done"));
      const first = await drive(agent, "x", "i1");
      const earlier = answer("in1", yes("c"));
      const { stream } = await drive(agent, input.answers(first.stream.state, earlier, of("in1")).native, "i2");
      const history = where === "another conversation" ? [] : stream.history;
      let { state } = (await drive(agent, [...history, { role: "user", content: "once more" }], "i3")).stream;
      if (where.endsWith("restart")) state = await RunState.fromString(agent, state.toString());
      const before = state.toString();
      expect(refusal(() => input.answers(state, earlier, of("in3")))).toEqual([OTHER, INCOMPLETE]);
      expect(input.check(state, earlier, of("in3"))).toMatchObject({ refused: [OTHER], missing: [{ ask: { askId: askOf("c") } }] });
      expect(state.toString()).toBe(before);
      expect(ran).toEqual([1]);
      await drive(agent, input.answers(state, answer("in3", yes("c")), of("in3")).native, "i4");
      expect(ran).toEqual([1, second]);
    }
  });

  it("three pauses in a row: each is answered for the input whose run paused last", async () => {
    const { agent, ran } = payer(pay(1, "a"), pay(2, "b"), pay(3, "c"), says("done"));
    let { state } = (await drive(agent, "x", "i1")).stream;
    for (const [k, id] of ["a", "b", "c"].entries()) {
      // The input that brings an answer starts the run that pauses next.
      for (let other = 1; other <= 3; other++) if (other !== k + 1) expect(refusal(() => input.answers(state, answer(`in${other}`, yes(id)), of(`in${k + 1}`)))).toContainEqual(OTHER);
      state = (await drive(agent, input.answers(state, answer(`in${k + 1}`, yes(id)), of(`in${k + 1}`)).native, `i${k + 2}`)).stream.state;
    }
    expect(ran).toEqual([1, 2, 3]);
  });

  it("a turn of several inputs is named by each of them", async () => {
    for (const named of ["in1", "in2"]) {
      const { agent, ran } = payer(pay(1), says("done"));
      await drive(agent, input.answers((await drive(agent, "x", "i1")).stream.state, answer(named, yes("c")), of("in1", "in2")).native, "i2");
      expect(ran).toEqual([1]);
    }
  });

  it("without a saved id a yes is refused, and says why to the app; a no counts", async () => {
    const odd = [undefined, [], [""], [7], "in1", null];
    for (const inputIds of odd) {
      const { agent, ran } = payer(pay(1), says("done"));
      const { state } = (await drive(agent, "x", "i1")).stream;
      const host = { started: [], inputIds } as unknown as OpenaiHostWord;
      expect(refusal(() => input.answers(state, answer("in1", yes("c")), host))).toEqual([{ ...OTHER, reason: expect.stringContaining("host.inputIds") as string }, INCOMPLETE]);
      expect(input.check(state, answer("in1", yes("c")), host).missing).toHaveLength(1);
      await drive(agent, input.answers(state, answer("in1", no("c")), host).native, "i2");
      expect(ran).toEqual([]);
    }
  });

  it("an input that names none is malformed, also for a no", async () => {
    const { agent } = payer(pay(1));
    const { state } = (await drive(agent, "x", "i1")).stream;
    for (const host of [of("in1"), of()]) for (const one of [yes("c"), no("c")]) expect(refusal(() => input.answers(state, answer(undefined, one), host))).toEqual([{ path: [0, "forInputId"], code: "malformed" }, INCOMPLETE]);
    for (const odd of ["", 7, null, ["in1"], {}]) expect(refusal(() => input.answers(state, [{ forInputId: odd, answers: [yes("c")] } as unknown as OpenaiGiven], of("in1")))).toContainEqual({ path: [0, "forInputId"], code: "malformed" });
  });

  it("an input with empty lists answers nothing and needs no name", async () => {
    for (const empty of [{ answers: [] }, { results: [] }, { answers: [], results: [] }]) {
      const { agent, ran } = payer(pay(1), says("done"));
      const { state } = (await drive(agent, "x", "i1")).stream;
      const message = { ...empty, messages: [user({ type: "text", text: "and this" })] };
      expect(input.check(state, [message], of("in1"))).toMatchObject({ refused: [], missing: [{ ask: { askId: askOf("c") } }] });
      await drive(agent, input.answers(state, [...answer("in1", yes("c")), message], of("in1")).native, "i2");
      expect(ran).toEqual([1]);
    }
    // One list with an entry is enough, and what is no list is no empty one.
    const { state } = (await drive(payer(pay(1)).agent, "x", "i1")).stream;
    for (const odd of [{ answers: [yes("c")], results: [] }, { answers: [], results: [{ toolCallId: "c", content: [] }] }, { answers: null }, { results: 7 }]) {
      expect(refusal(() => input.answers(state, [odd as unknown as OpenaiGiven], of("in1")))).toContainEqual({ path: [0, "forInputId"], code: "malformed" });
    }
  });

  it("the result of a client's tool counts the same way, and a message needs no name", async () => {
    const own = clientTool(tool({ name: "pick", description: "d", parameters: z.object({}), needsApproval: true, execute: () => Promise.resolve("never") }));
    const m = model(calls("pick"), says("done"));
    const agent = new Agent({ name: "A", model: m.model, tools: [own] });
    const { state } = (await drive(agent, "x", "i1")).stream;
    const picked = (forInputId: string): OpenaiGiven => ({ forInputId, results: [{ toolCallId: "pick", content: [{ type: "text", text: "from the client" }] }] });
    expect(refusal(() => input.answers(state, [picked("in9")], of("in1")))).toEqual([OTHER, INCOMPLETE]);
    expect(refusal(() => input.answers(state, [picked("in1")], of()))).toContainEqual({ ...OTHER, reason: expect.stringContaining("host.inputIds") as string });
    await drive(agent, input.answers(state, [picked("in1"), { messages: [user({ type: "text", text: "and this" })] }], of("in1")).native, "i2");
    expect(JSON.stringify(m.read[1])).toContain("from the client");
    expect(JSON.stringify(m.read[1])).toContain("and this");
  });
});
